"""The prompt-view route and renderer (agents router, agent_prompts) and the case address-consistency tool."""
from __future__ import annotations

import json
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from app import agent_versions
from app.agent_prompts import _as_sent, get_agent_prompt
from app.case_pipeline.cross_document.evidence import build_context
from app.case_pipeline.cross_document.tools.common import ToolKit
from app.case_pipeline.cross_document.tools.consistency import build_consistency_tools
from app.langgraph.detection.specialists import SPECIALISTS
from app.main import app
from app.models import DocumentRecord, DocumentStatus

client = TestClient(app)


# --- the renderer -----------------------------------------------------------------------------------------------


def test_as_sent_collapses_escaped_braces_and_keeps_runtime_placeholders() -> None:
    assert _as_sent('{{"a": 1}} for {catalogue}') == '{"a": 1} for {catalogue}'


def test_the_classifier_prompt_has_a_system_and_an_input_section_without_edge_blank_lines() -> None:
    prompt = get_agent_prompt("document_classifier")

    assert [s.title for s in prompt.sections] == ["System prompt", "Per-document input template"]
    assert all(s.text == s.text.strip("\n") for s in prompt.sections)


def test_the_extractor_defaults_to_a_bank_statement_and_carries_the_data_rule() -> None:
    prompt = get_agent_prompt("field_extractor")

    assert prompt.document_type == "bank_statement"
    assert "[DOCUMENT TEXT INSERTED AT RUNTIME]" in prompt.sections[0].text
    assert prompt.sections[1].title == "Document data handling rule"


def test_the_lead_shows_its_planning_and_review_prompts() -> None:
    prompt = get_agent_prompt("detection_lead")

    assert [s.title for s in prompt.sections] == ["Planning prompt", "Review prompt"]


@pytest.mark.parametrize("agent_id", sorted(SPECIALISTS))
def test_a_specialist_shows_the_catalogue_section_only_when_it_uses_the_field_catalogue(agent_id: str) -> None:
    prompt = get_agent_prompt(agent_id)
    titles = [s.title for s in prompt.sections]

    assert titles[:2] == ["Specialist system prompt", "Per-document context template"]
    assert ("Field and check-menu instructions" in titles) == SPECIALISTS[agent_id].uses_field_catalogue
    assert SPECIALISTS[agent_id].title in prompt.sections[0].text


@pytest.mark.parametrize("agent_id, title", [
    ("hypothesis_planner", "Planner instructions"), ("hypothesis_judge", "Judge instructions"),
])
def test_the_planner_and_judge_share_a_system_prompt_and_differ_in_instructions(agent_id: str, title: str) -> None:
    prompt = get_agent_prompt(agent_id)

    assert [s.title for s in prompt.sections] == ["Shared system prompt", title]
    assert "[AVAILABLE CROSS-DOCUMENT TOOLS INSERTED AT RUNTIME]" in prompt.sections[0].text
    marker = "CASE DOSSIER" if agent_id == "hypothesis_planner" else "HYPOTHESES AND CHECK RESULTS"
    assert marker in prompt.sections[1].text


@pytest.mark.parametrize("agent_id", ["evidence_requests", "case_summary", "adverse_media"])
def test_a_single_call_agent_has_one_prompt_section(agent_id: str) -> None:
    prompt = get_agent_prompt(agent_id)

    assert [s.title for s in prompt.sections] == ["Prompt"]
    assert prompt.note


# --- GET /agents/{id}/prompt ------------------------------------------------------------------------------------


def test_the_prompt_route_returns_the_rendered_prompt() -> None:
    response = client.get("/agents/detection_lead/prompt")

    assert response.status_code == 200
    body = response.json()
    assert body["agent_id"] == "detection_lead" and len(body["sections"]) == 2


def test_the_prompt_route_takes_a_document_type_for_the_extractor() -> None:
    response = client.get("/agents/field_extractor/prompt", params={"document_type": "payslip"})

    assert response.status_code == 200
    assert response.json()["document_type"] == "payslip"


def test_the_prompt_route_answers_404_for_an_unknown_agent_and_422_for_an_unknown_type() -> None:
    assert client.get("/agents/no_such_agent/prompt").status_code == 404
    response = client.get("/agents/field_extractor/prompt", params={"document_type": "no_such_type"})
    assert response.status_code == 422
    assert "no_such_type" in response.json()["detail"]


def test_the_directory_leaves_the_fingerprint_empty_for_an_agent_without_a_version(monkeypatch) -> None:
    monkeypatch.setattr(agent_versions, "current", lambda: {})

    body = client.get("/agents").json()

    assert body and all(agent["fingerprint"] is None for agent in body)


# --- address_consistency_tool -----------------------------------------------------------------------------------


def _doc(document_id: str, document_type: str, **fields) -> DocumentRecord:
    return DocumentRecord(
        id=document_id, case_id="case-1", filename=f"{document_id}.pdf", status=DocumentStatus.DETECTED,
        uploaded_at=datetime(2026, 11, 1, tzinfo=timezone.utc), document_type=document_type, extracted_fields=fields,
    )


def _tools(*documents: DocumentRecord) -> tuple[dict, ToolKit]:
    kit = ToolKit(context=build_context("case-1", list(documents), {}), calls=[])
    return {t.name: t for t in build_consistency_tools(kit)}, kit


async def _call(tools: dict, name: str, **args) -> dict:
    return json.loads(await tools[name].ainvoke(args))


async def test_a_different_postal_code_is_an_address_mismatch_with_refs_on_both_documents() -> None:
    proof = _doc("doc-proof", "proof_of_address", individual_name="Jia Tan", individual_address="22 Bedok North, Singapore 460022")
    pay = _doc("doc-pay", "proof_of_address", individual_name="Jia Tan", individual_address="22 Bedok North, Singapore 460023")
    tools, kit = _tools(proof, pay)

    result = await _call(tools, "address_consistency_tool", document="proof_of_address_1")

    assert result["same"] is False and result["breach_flags"] == ["ADDRESS_MISMATCH"]
    (found,) = result["mismatches"]
    assert found["documents"] == ["proof_of_address_1", "proof_of_address_2"]
    assert len(result["refs"]) == 2
    assert all(kit.context.ledger.refs[r]["breach_flag"] == "ADDRESS_MISMATCH" for r in result["refs"])


async def test_the_same_address_written_differently_is_consistent() -> None:
    proof = _doc("doc-proof", "proof_of_address", individual_name="Jia Tan", individual_address="Blk 22 Bedok Sth Ave 1, Singapore 460022")
    pay = _doc("doc-pay", "proof_of_address", individual_name="Jia Tan", individual_address="22 Bedok South Avenue 1, S460022")
    tools, _ = _tools(proof, pay)

    result = await _call(tools, "address_consistency_tool", document="proof_of_address_2")

    assert result["same"] is True and result["mismatches"] == [] and result["breach_flags"] == []


async def test_a_mismatch_between_other_documents_is_not_reported_for_this_one() -> None:
    proof = _doc("doc-proof", "proof_of_address", individual_name="Jia Tan", individual_address="22 Bedok North, Singapore 460022")
    pay = _doc("doc-pay", "proof_of_address", individual_name="Jia Tan", individual_address="22 Bedok North, Singapore 460023")
    bank = _doc("doc-bank", "bank_statement")
    tools, _ = _tools(proof, pay, bank)

    result = await _call(tools, "address_consistency_tool", document="bank_statement_1")

    assert result["same"] is True


async def test_an_unknown_document_is_refused_by_both_consistency_tools() -> None:
    tools, kit = _tools(_doc("doc-pay", "payslip"))

    for name in ("address_consistency_tool", "company_name_consistency_tool"):
        result = await _call(tools, name, document="no_such_doc")
        assert not result.get("available", False)
    assert len(kit.calls) == 2


async def test_matching_company_names_are_the_same_and_raise_no_flag() -> None:
    first = _doc("doc-a", "certificate_of_incorporation", company_name="Greenlink Trading Pte Ltd")
    second = _doc("doc-b", "payslip", company_name="GREENLINK TRADING PTE. LTD.")
    tools, _ = _tools(first, second)

    result = await _call(tools, "company_name_consistency_tool", document="certificate_of_incorporation_1")

    assert result["same"] is True and result["breach_flags"] == []
    assert result["compared_documents"] == 1


async def test_a_document_with_no_company_name_is_unavailable() -> None:
    tools, _ = _tools(_doc("doc-pay", "payslip"), _doc("doc-b", "payslip", company_name="Greenlink Pte Ltd"))

    result = await _call(tools, "company_name_consistency_tool", document="payslip_1")

    assert result["available"] is False
