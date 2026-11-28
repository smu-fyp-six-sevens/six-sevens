from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import pytest

from app import document_repository
from app.events import Event, types
from app.models import DocumentRecord, DocumentStatus
from app.workers import documents as doc_worker
from tests.support.fake_supabase import FakeSupabase


@pytest.fixture
def db(monkeypatch) -> FakeSupabase:
    """The real document_repository on an in-memory table, so a test reads back the row the worker wrote."""
    fake = FakeSupabase()
    monkeypatch.setattr(document_repository, "supabase_client", fake)
    return fake


def _seed(db: FakeSupabase, status: DocumentStatus = DocumentStatus.QUEUED, **overrides) -> dict:
    row = {
        "id": "doc-1", "case_id": "case-1", "filename": "statement.pdf", "storage_path": "case-1/doc-1_statement.pdf",
        "status": status.value, "retry_count": 0, "uploaded_at": "2026-08-26T00:00:00Z", "processing_started_at": None,
        "failure_reason": None, "document_type": None,
        "evidence": [], "fulfilled_requirements": [],
    }
    return db.add("documents", {**row, **overrides})


def _stored(db: FakeSupabase) -> dict:
    [row] = db.rows("documents", id="doc-1")
    return row


def _pipeline_ending(db: FakeSupabase, status: DocumentStatus, seen: list[dict]) -> AsyncMock:
    """A pipeline that, like the real one, leaves the row in its end status; `seen` gets the row it started from."""
    async def run(document_id: str) -> None:
        seen.append(dict(_stored(db)))
        _stored(db)["status"] = status.value
    return AsyncMock(side_effect=run)


def _make_document(
    document_id: str = "doc-1", status: DocumentStatus = DocumentStatus.QUEUED
) -> DocumentRecord:
    return DocumentRecord(
        id=document_id,
        case_id="case-1",
        filename="statement.pdf",
        storage_path=f"case-1/{document_id}_statement.pdf",
        status=status,
        uploaded_at="2026-08-26T00:00:00Z",
    )


def _uploaded(document_id: str = "doc-1") -> Event:
    return Event(type=types.DOCUMENT_UPLOADED, document_id=document_id, case_id="case-1")


async def test_missing_document_runs_nothing(db, published_events) -> None:
    with patch("app.workers.documents.langgraph_pipeline") as mock_pipeline:
        await doc_worker.on_queued(_uploaded("missing-doc"))

    assert db.rows("documents") == []
    mock_pipeline.process_document.assert_not_called()
    assert published_events == []


async def test_queued_document_is_claimed_then_run_then_announced(db, published_events) -> None:
    _seed(db)
    started: list[dict] = []
    pipeline = _pipeline_ending(db, DocumentStatus.ANALYZED, started)

    with patch("app.workers.documents.langgraph_pipeline.process_document", pipeline):
        await doc_worker.on_queued(_uploaded())

    # The pipeline found the document claimed (processing, stamped), and left it analyzed.
    assert [row["status"] for row in started] == ["processing"] and started[0]["processing_started_at"]
    assert _stored(db)["status"] == "analyzed"
    pipeline.assert_awaited_once_with("doc-1")
    assert [(e.type, e.actor, e.outcome) for e in published_events] == [
        (types.DOCUMENT_ANALYZED, "doc-worker", "success")
    ]
    assert published_events[0].duration_ms is not None


async def test_the_end_event_carries_the_versions_of_the_agents_it_used(db, published_events) -> None:
    _seed(db)
    with (
        patch("app.workers.documents.langgraph_pipeline.process_document", _pipeline_ending(db, DocumentStatus.ANALYZED, [])),
        patch("app.workers.recovery.agent_versions.for_run", return_value={"classifier": "fp-1"}) as for_run,
    ):
        await doc_worker.on_queued(_uploaded())

    for_run.assert_called_once_with("document")
    assert published_events[0].detail["agent_versions"] == {"classifier": "fp-1"}


def test_a_metered_run_records_its_agent_versions_even_when_it_raises() -> None:
    # Detection's end event reads the same meter, including after a failed run.
    from app.workers import recovery

    meter = recovery.Meter()
    with patch.object(recovery.agent_versions, "for_run", return_value={"lead": "fp-2"}) as for_run:
        try:
            with recovery.metered("detection doc=doc-1", "detection", meter):
                raise RuntimeError("boom")
        except RuntimeError:
            pass

    for_run.assert_called_once_with("detection")
    assert meter.usage["agent_versions"] == {"lead": "fp-2"}


async def test_a_repeat_delivery_of_a_started_document_is_skipped(db, published_events) -> None:
    started_at = "2026-11-01T00:00:00+00:00"
    _seed(db, DocumentStatus.PROCESSING, processing_started_at=started_at)

    with patch("app.workers.documents.langgraph_pipeline") as mock_pipeline:
        await doc_worker.on_queued(_uploaded())

    assert (_stored(db)["status"], _stored(db)["processing_started_at"]) == ("processing", started_at)
    mock_pipeline.process_document.assert_not_called()
    assert published_events == []


async def test_a_lost_claim_does_not_run_the_pipeline(db) -> None:
    _seed(db)
    real_get = document_repository.get_document

    def get_then_lose_it(*args, **kwargs):
        document = real_get(*args, **kwargs)
        _stored(db)["status"] = "cancelled"  # the officer cancelled between the read and the claim
        return document

    with (
        patch("app.workers.documents.document_repository.get_document", get_then_lose_it),
        patch("app.workers.documents.langgraph_pipeline") as mock_pipeline,
    ):
        await doc_worker.on_queued(_uploaded())

    assert _stored(db)["status"] == "cancelled"
    mock_pipeline.process_document.assert_not_called()


async def test_slow_start_still_runs(db) -> None:
    _seed(db)
    late = Event(
        type=types.DOCUMENT_UPLOADED, document_id="doc-1",
        occurred_at=datetime.now(timezone.utc) - timedelta(seconds=30),
    )
    started: list[dict] = []

    with patch("app.workers.documents.langgraph_pipeline.process_document", _pipeline_ending(db, DocumentStatus.ANALYZED, started)):
        await doc_worker.on_queued(late)

    assert [row["status"] for row in started] == ["processing"]
    assert _stored(db)["status"] == "analyzed"


async def test_an_unhandled_error_marks_the_document_failed_and_announces_it(db, published_events) -> None:
    _seed(db)

    with patch("app.workers.documents.langgraph_pipeline.process_document", AsyncMock(side_effect=RuntimeError("boom"))):
        await doc_worker.on_queued(_uploaded())

    assert (_stored(db)["status"], _stored(db)["failure_reason"]) == ("failed", "Unhandled processing error: boom")
    assert [(e.type, e.outcome) for e in published_events] == [(types.DOCUMENT_FAILED, "failed")]


async def test_retyped_reruns_extraction_only(db) -> None:
    _seed(db, DocumentStatus.EXTRACTING, processing_started_at="2026-11-16T00:00:00+00:00")

    with patch("app.workers.documents.langgraph_pipeline") as mock_pipeline:
        mock_pipeline.rerun_extraction = AsyncMock()
        await doc_worker.on_retyped(Event(
            type=types.DOCUMENT_RETYPED, document_id="doc-1", detail={"requested_at": "2026-11-16T00:00:00+00:00"},
        ))

    mock_pipeline.rerun_extraction.assert_awaited_once_with("doc-1")
    mock_pipeline.process_document.assert_not_called()
    # The claim restamped the row, so a repeat of the same event no longer matches.
    assert _stored(db)["processing_started_at"] != "2026-11-16T00:00:00+00:00"


async def test_an_officer_cancel_interrupts_the_run_here(published_events) -> None:
    started = asyncio.Event()

    async def slow(_: str) -> None:
        started.set()
        await asyncio.sleep(10)

    with (
        patch("app.workers.documents.document_repository") as mock_repo,
        patch("app.workers.documents.langgraph_pipeline") as mock_pipeline,
    ):
        mock_repo.get_document.return_value = _make_document()
        mock_repo.update_status.return_value = True
        mock_pipeline.process_document = slow

        run = asyncio.create_task(doc_worker.on_queued(_uploaded()))
        await asyncio.wait_for(started.wait(), timeout=2)
        await doc_worker.on_cancelled(Event(type=types.DOCUMENT_CANCELLED, document_id="doc-1"))
        await asyncio.wait_for(run, timeout=2)

    assert not doc_worker._runs.is_running("doc-1")
    assert published_events == []


# --- A repeated "type changed" event runs nothing -------------------------------------------
# set_type moves the document to extracting with processing_started_at = requested_at; the worker claims the rerun
# with that stamp (compare-and-swap), so only the first delivery gets it.

REQUESTED_AT = "2026-11-16T00:00:00+00:00"


class _RetypedDocument:
    """document_repository for one document set_type has just moved to extracting, as the database behaves."""

    def __init__(self, status: DocumentStatus = DocumentStatus.EXTRACTING) -> None:
        self.status = status
        self.stamp = datetime.fromisoformat(REQUESTED_AT)
        self.claims: list[datetime] = []

    def claim_extraction_rerun(self, document_id: str, requested_at: datetime) -> bool:
        self.claims.append(requested_at)
        if self.status != DocumentStatus.EXTRACTING or self.stamp != requested_at:
            return False
        self.stamp = datetime.now(timezone.utc)
        return True

    def get_document(self, document_id: str, include_fields: bool = True) -> DocumentRecord:
        return _make_document(status=self.status)

    def get_status(self, document_id: str) -> DocumentStatus:
        return self.status


def _retyped(requested_at: str | None = REQUESTED_AT) -> Event:
    detail = {"from_type": "payslip", "to_type": "nric"}
    if requested_at is not None:
        detail["requested_at"] = requested_at
    return Event(type=types.DOCUMENT_RETYPED, document_id="doc-1", case_id="case-1", detail=detail)


async def test_a_retype_delivered_twice_reruns_extraction_once(published_events) -> None:
    document = _RetypedDocument()

    async def rerun(document_id: str) -> None:
        document.status = DocumentStatus.ANALYZED

    with (
        patch("app.workers.documents.document_repository", document),
        patch("app.workers.documents.langgraph_pipeline.rerun_extraction", AsyncMock(side_effect=rerun)) as run,
    ):
        await doc_worker.on_retyped(_retyped())
        await doc_worker.on_retyped(_retyped())

    run.assert_awaited_once_with("doc-1")
    assert len(document.claims) == 2
    assert [e.type for e in published_events] == [types.DOCUMENT_ANALYZED]  # the repeat announces nothing


async def test_a_retype_arriving_after_the_document_reached_analyzed_runs_nothing(published_events) -> None:
    document = _RetypedDocument(status=DocumentStatus.ANALYZED)
    with (
        patch("app.workers.documents.document_repository", document),
        patch("app.workers.documents.langgraph_pipeline.rerun_extraction", AsyncMock()) as run,
    ):
        await doc_worker.on_retyped(_retyped())

    run.assert_not_awaited()
    assert published_events == []


async def test_a_second_retype_takes_over_from_the_first(published_events) -> None:
    # The officer retyped again: set_type wrote a newer stamp, so the first event's claim no longer matches.
    document = _RetypedDocument()
    document.stamp = datetime(2026, 11, 16, 0, 5, tzinfo=timezone.utc)
    with (
        patch("app.workers.documents.document_repository", document),
        patch("app.workers.documents.langgraph_pipeline.rerun_extraction", AsyncMock()) as run,
    ):
        await doc_worker.on_retyped(_retyped())

    run.assert_not_awaited()


async def test_a_retype_with_no_requested_at_runs_and_claims_nothing(published_events) -> None:
    document = _RetypedDocument()
    with (
        patch("app.workers.documents.document_repository", document),
        patch("app.workers.documents.langgraph_pipeline.rerun_extraction", AsyncMock()) as run,
    ):
        await doc_worker.on_retyped(_retyped(requested_at=None))

    run.assert_not_awaited()
    assert document.claims == [] and published_events == []


# --- A skipped repeat announces nothing ---------------------------------------------------
# Announcing an analyzed or failed event for a run that never happened would double the run in the audit trail, and
# re-report a failure the first delivery already reported.


async def test_an_upload_event_for_a_document_no_longer_queued_runs_and_announces_nothing(db, published_events) -> None:
    for status in (DocumentStatus.ANALYZED, DocumentStatus.FAILED, DocumentStatus.PROCESSING):
        published_events.clear()
        db.tables.clear()
        _seed(db, status)
        with patch("app.workers.documents.langgraph_pipeline") as mock_pipeline:
            await doc_worker.on_queued(_uploaded())

        assert _stored(db)["status"] == status.value and _stored(db)["processing_started_at"] is None
        mock_pipeline.process_document.assert_not_called()
        assert published_events == [], status


async def test_an_upload_event_whose_claim_is_lost_announces_nothing(db, published_events) -> None:
    # Queued when read, but another delivery claimed it and finished first.
    _seed(db)
    real_get = document_repository.get_document

    def get_then_lose_it(*args, **kwargs):
        document = real_get(*args, **kwargs)
        _stored(db)["status"] = "analyzed"
        return document

    with (
        patch("app.workers.documents.document_repository.get_document", get_then_lose_it),
        patch("app.workers.documents.langgraph_pipeline") as mock_pipeline,
    ):
        await doc_worker.on_queued(_uploaded())

    assert _stored(db)["processing_started_at"] is None
    mock_pipeline.process_document.assert_not_called()
    assert published_events == []
