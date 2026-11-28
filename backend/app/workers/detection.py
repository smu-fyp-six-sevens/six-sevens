"""detection-worker: one detection run (lead, specialists, checks, flags) per approved document."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any

from .. import audit, detection_results, document_repository, events, metrics, spend_cap
from ..case_pipeline import service as analysis_service
from ..config import settings
from ..events import Event, Stopwatch, types
from ..events.envelope import Outcome, officer_of
from ..langgraph import trace as langgraph_trace
from ..langgraph.detection.graph import DetectionSuperseded, current_run_stamp, end_unfinished_run, run_detection
from ..models import DocumentStatus
from ..snapshots import push_case_snapshot
from . import recovery

logger = logging.getLogger("classifier_pipeline.detection_worker")

_ACTOR = "detection-worker"
# A bulk approval waits here instead of starting every detection graph at once.
_slots = asyncio.Semaphore(settings.DETECTION_CONCURRENCY)
_runs = recovery.RunTracker("detection")


async def _cancel_requested_since(document_id: str, since: datetime) -> bool:
    """A cancel made through another instance: the document's flag; the audit trail only when the flag can't be read."""
    flagged = await asyncio.to_thread(document_repository.detection_cancel_requested_since, document_id, since)
    if flagged is not None:
        return flagged
    found = await asyncio.to_thread(audit.find, types.DETECTION_CANCEL_REQUESTED, document_id=document_id, since=since)
    return bool(found)


async def run(
    document_id: str, case_id: str | None, requested_by: str | None = None,
    start_from: Sequence[DocumentStatus] | None = None, trigger_event_id: str | None = None,
) -> None:
    """
    One detection run, its end event, and a live refresh. An interrupted run goes back to approved, retryable.
    `requested_by` is the officer whose approval or retry started it, for the audit trail.
    With `start_from`, the run starts only if it can move the document from one of those statuses to detecting;
    a redelivered event finds it already moved, and does nothing. `trigger_event_id` (the event that started it)
    goes on the end event, so a redelivery after the run ended is recognised too (on_requested).
    """
    if start_from is not None and _runs.is_running(document_id):
        logger.info("Detection for document %s is already running here; ignoring the repeat", document_id)
        return
    timer = Stopwatch()
    spent = await asyncio.to_thread(spend_cap.reached, case_id)
    if spent is not None:
        # Recorded like a failed run, so the panel shows why and the officer sees it can't simply be retried.
        error = spend_cap.message(spent)
        logger.warning("Case %s is past its spend cap; detection for document %s not started", case_id, document_id)
        await asyncio.to_thread(detection_results.save_error, document_id, error)
        await _record_end(document_id, case_id, requested_by, timer, "failed", {"error": error}, {}, trigger_event_id)
        if case_id:
            await push_case_snapshot(case_id, realtime_covers=False)
        return
    outcome: Outcome = "success"
    detail: dict[str, Any] = {}
    meter = recovery.Meter()
    started = False
    # The claim's stamp: the run writes its report and status only while the document still carries it.
    stamp = datetime.now(timezone.utc) if start_from is not None else None
    stamp_token = current_run_stamp.set(stamp)
    try:
        # The cancel event is the flag: the audit trail shows one made through another instance.
        async with _runs.slot(document_id, lambda: _cancel_requested_since(document_id, timer.started_at), _slots):
            if start_from is not None and not await asyncio.to_thread(
                document_repository.update_status, document_id, DocumentStatus.DETECTING,
                processing_started_at=stamp, expected_current_statuses=list(start_from),
            ):
                logger.info("Document %s is no longer waiting for detection; ignoring the repeat", document_id)
                return
            started = True
            with recovery.metered(f"detection doc={document_id[:8]}", "detection", meter):
                result = await run_detection(document_id)
        detail = {"verdict": result.get("verdict"), "findings": len(result.get("findings") or [])}
        metrics.detection_verdicts.labels(str(detail["verdict"] or "none")).inc()
    except DetectionSuperseded:
        outcome, detail = "cancelled", {"error": "Replaced by a newer run of the same document"}
    except asyncio.CancelledError:
        by_officer = _runs.cancelled_by_officer(document_id)
        # Not an Exception, so run_detection's own handler never ran; revert DETECTING -> APPROVED here.
        logger.info("Detection cancelled for document %s", document_id)
        reason = "Cancelled by loan officer" if by_officer else "Interrupted: the service was stopping"
        langgraph_trace.record(document_id, "detection_error", error=reason)
        await asyncio.to_thread(detection_results.save_error, document_id, reason)
        await asyncio.to_thread(langgraph_trace.flush, document_id)
        await asyncio.to_thread(end_unfinished_run, document_id)
        outcome, detail = "cancelled", {"error": reason}
        if not by_officer:
            # Shutting down: what the run spent still goes on the record before the cancel carries on.
            await _record_end(document_id, case_id, requested_by, timer, outcome, detail, meter.usage, trigger_event_id)
            raise
    except Exception as exc:
        logger.exception("Fraud detection failed for approved document %s", document_id)
        outcome, detail = "failed", {"error": f"{type(exc).__name__}: {exc}"[:300]}
    finally:
        current_run_stamp.reset(stamp_token)
        if case_id and started:
            # Every ending writes the document's status last, which Realtime reports.
            await push_case_snapshot(case_id, realtime_covers=True)
    await _record_end(document_id, case_id, requested_by, timer, outcome, detail, meter.usage, trigger_event_id)
    # The last approved document scanned starts the case analysis.
    await analysis_service.start_if_due(case_id)


async def _record_end(
    document_id: str, case_id: str | None, requested_by: str | None, timer: Stopwatch, outcome: Outcome,
    detail: dict[str, Any], usage: dict[str, float | int], trigger_event_id: str | None = None,
) -> None:
    if requested_by is not None:
        detail = {**detail, "requested_by": requested_by}
    if trigger_event_id is not None:
        detail = {**detail, "trigger_event_id": trigger_event_id}
    await events.record(Event(
        type=types.DOCUMENT_DETECTED if outcome == "success" else types.DETECTION_FAILED,
        actor_type="agent", actor=_ACTOR, case_id=case_id, document_id=document_id,
        outcome=outcome, detail={**detail, "run": "detection", **usage}, **timer.fields(),
    ))


async def _already_ran(event: Event, document_id: str) -> bool:
    try:
        return await asyncio.to_thread(
            audit.ran_for, event.event_id, [types.DOCUMENT_DETECTED, types.DETECTION_FAILED], document_id,
            event.occurred_at,
        )
    except Exception:
        # Unreadable trail: run it (the status claim still stops a run already under way).
        logger.warning("Could not check whether event %s already ran; running it", event.event_id, exc_info=True)
        return False


async def on_requested(event: Event) -> None:
    """An approval (unless the document has no type) or an officer's retry after a failed run."""
    if event.document_id is None or event.detail.get("skip_detection"):
        return
    # An approval starts the first run; a retry may also replace a finished report.
    start_from = [DocumentStatus.APPROVED]
    if event.type == types.DETECTION_RETRY_REQUESTED:
        start_from.append(DocumentStatus.DETECTED)
    # A redelivery after the run ended finds the document back in a start status: the end event says it ran.
    if await _already_ran(event, event.document_id):
        logger.info("Detection for event %s already ran on document %s; ignoring the repeat", event.event_id, event.document_id)
        return
    await run(event.document_id, event.case_id, officer_of(event), start_from, trigger_event_id=event.event_id)


async def on_cancel_requested(event: Event) -> None:
    """Interrupts the run if it is in this process; otherwise ends a run that was lost (_end_lost_run)."""
    if event.document_id is None:
        return
    if _runs.is_running(event.document_id):
        _runs.cancel(event.document_id)
        return
    await _end_lost_run(event.document_id, event.case_id)


async def _end_lost_run(document_id: str, case_id: str | None) -> None:
    """
    A document left detecting by a run that died (a restart mid-scan): ended as an officer's cancel would end it.
    In one process a run not here is lost; with Pub/Sub it may be live on another instance, which sees the cancel
    flag itself, so only a claim older than a live run can be is ended. The claim's stamp guards the write.
    """
    document = await asyncio.to_thread(document_repository.get_document, document_id, include_fields=False)
    if document is None or document.status != DocumentStatus.DETECTING or document.processing_started_at is None:
        return
    claimed = document.processing_started_at
    age = (datetime.now(timezone.utc) - claimed).total_seconds()
    if settings.EVENT_TRANSPORT == "pubsub" and age < settings.STUCK_RUNNING_SECONDS:
        return
    reason = "Cancelled by loan officer"
    langgraph_trace.record(document_id, "detection_error", error=reason)
    await asyncio.to_thread(detection_results.save_error, document_id, reason)
    await asyncio.to_thread(langgraph_trace.flush, document_id)
    ended = await asyncio.to_thread(
        document_repository.end_unfinished_detection, document_id,
        has_report=await asyncio.to_thread(detection_results.has_report, document_id), run_stamp=claimed,
    )
    if ended and case_id:
        await push_case_snapshot(case_id, realtime_covers=True)


async def on_recovery_requested(event: Event) -> None:
    """
    The sweeper found this document stuck detecting (its run died without reverting): back to approved and run
    again, or, past the attempt limit, back to approved with the error, as a failed run leaves it. Or stuck
    approved (its approval event was lost): see _recover_unstarted.
    """
    if not recovery.is_for(event, _ACTOR) or event.document_id is None:
        return
    document_id = event.document_id
    if event.detail.get("stage") == DocumentStatus.APPROVED.value:
        await _recover_unstarted(event, document_id)
        return
    if _runs.is_running(document_id):
        logger.info("Detection for document %s is still running here; nothing to recover", document_id)
        return
    if recovery.exhausted(event):
        # Ended while still detecting: a rerun that never finished goes back to detected if an earlier report stands.
        has_report = await asyncio.to_thread(detection_results.has_report, document_id)
        ended = await asyncio.to_thread(document_repository.end_unfinished_detection, document_id, has_report=has_report)
        if not ended:
            logger.info("Document %s is no longer detecting; nothing to recover", document_id)
            return
        error = f"Detection stopped responding; automatic recovery gave up after {settings.RECOVERY_MAX_ATTEMPTS} attempts."
        langgraph_trace.record(document_id, "detection_error", error=error)
        await asyncio.to_thread(detection_results.save_error, document_id, error)
        await asyncio.to_thread(langgraph_trace.flush, document_id)
        await recovery.report(event, _ACTOR, types.RECOVERY_EXHAUSTED, "failed")
        if event.case_id:
            await push_case_snapshot(event.case_id, realtime_covers=True)
        return
    reverted = await asyncio.to_thread(
        document_repository.update_status, document_id, DocumentStatus.APPROVED,
        expected_current_statuses=[DocumentStatus.DETECTING],
    )
    if not reverted:
        logger.info("Document %s is no longer detecting; nothing to recover", document_id)
        return
    # Claimed like any run: a redelivered recovery that reverted again finds this one's claim, and the older run,
    # if it was alive after all, finds its stamp gone and saves nothing.
    await run(document_id, event.case_id, start_from=[DocumentStatus.APPROVED])
    await _report_recovery(event, document_id)


async def _recover_unstarted(event: Event, document_id: str) -> None:
    """Approved, but its approval event was lost: start the run now (claimed, so a late original does nothing)."""
    if recovery.exhausted(event):
        if await asyncio.to_thread(detection_results.has_report, document_id):
            return
        error = f"Detection never started; automatic recovery gave up after {settings.RECOVERY_MAX_ATTEMPTS} attempts."
        # The error lets the officer's "Run detection again" through (routers/detection.py).
        await asyncio.to_thread(detection_results.save_error, document_id, error)
        await recovery.report(event, _ACTOR, types.RECOVERY_EXHAUSTED, "failed")
        if event.case_id:
            await push_case_snapshot(event.case_id, realtime_covers=False)
        return
    await run(document_id, event.case_id, start_from=[DocumentStatus.APPROVED])
    await _report_recovery(event, document_id)


async def _report_recovery(event: Event, document_id: str) -> None:
    document = await asyncio.to_thread(document_repository.get_document, document_id, include_fields=False)
    status = document.status.value if document else "deleted"
    await recovery.report(
        event, _ACTOR, types.DOCUMENT_RECOVERED,
        "success" if status == DocumentStatus.DETECTED.value else "failed", status=status,
    )


HANDLERS = {
    types.DOCUMENT_APPROVED: on_requested,
    types.DETECTION_RETRY_REQUESTED: on_requested,
    types.DETECTION_CANCEL_REQUESTED: on_cancel_requested,
    types.RECOVERY_REQUESTED: on_recovery_requested,
}
