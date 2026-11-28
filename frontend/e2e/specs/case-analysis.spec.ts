import type { Page } from '@playwright/test';
import { test, expect } from '../support/test';
import { loadFixture, readRegressionFixture } from '../support/fixtures';
import { makeAnalysis, makeCase, makeDocument, type CaseRow, type MockBackend } from '../support/mockBackend';
import type { CaseAnalysis, CaseAnalysisTraceStep, CaseRisk } from '../../src/services/uploadService/types';

/**
 * Case analysis and the case risk score (Sprint 4) — "Test Cases - Sprint 4.xlsx":
 *   Multi-Agent sheet, Trigger case analysis (SCRUM-52) MA-013 – MA-018,
 *     Auto-trigger scoring (SCRUM-53) MA-019 – MA-023, Handle invalid agent output (SCRUM-54) MA-026 / MA-027
 *   Risk Scoring sheet, SCRUM-84 RS-001 – RS-005 and SCRUM-90 RS-006 – RS-008
 *
 * The risks and scoring traces shown here are the ones the real scoring produces for each test case's
 * documents and findings (from the live run where there was one) — backend/tests/test_regression_case_risk.py
 * writes them and keeps them in sync. The run itself (scoring after the cross-document check, one run at a
 * time) is covered by backend/tests/test_regression_case_analysis.py.
 */

const CASE_RISK = readRegressionFixture<Record<string, { risk: CaseRisk; scoring: Record<string, unknown> | null }>>(
  'case-risk-sprint4.json',
);

// Raw error text goes to the console, never the page (the plain sentence is what the officer sees).
function consoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

const runButton = (page: Page) => page.getByRole('button', { name: /^(Run case analysis|Run again|Analysing…)$/ });
const analysisCard = (page: Page) =>
  page.locator('.summary-card', { has: page.getByRole('heading', { name: 'Case Risk' }) });
const tracePanel = (page: Page) => page.getByRole('dialog', { name: 'Case analysis trace' });
const showTrace = (page: Page) =>
  page.getByRole('button', { name: 'Case actions' }).click().then(() =>
    page.getByRole('menuitem', { name: 'Case analysis trace' }).click(),
  );
async function openTracePanel(page: Page) {
  await showTrace(page);
  return tracePanel(page);
}
const traceRow = (page: Page, label: string) =>
  page.getByRole('dialog', { name: 'Case analysis trace' }).locator('.trace-row-main', {
    has: page.locator('.trace-row-label', { hasText: label }),
  });
// The scored findings, in the details of the trace's Risk score step.
async function scoredFindings(page: Page) {
  const trace = await openTracePanel(page);
  await trace.getByRole('button', { name: 'Expand Risk and outlook' }).click();
  await traceRow(page, 'Risk score').click();
  return trace.locator('.trace-table tbody tr');
}
const riskCard = (page: Page) =>
  page.locator('.summary-card', { has: page.getByRole('heading', { name: 'Case Risk' }) });
const reviewCard = (page: Page) =>
  page.locator('.summary-card', { has: page.getByRole('heading', { name: 'Documents to Review' }) });
const sectionStatus = (page: Page, label: string) =>
  page.getByRole('navigation', { name: 'Case sections' }).getByRole('button', { name: new RegExp(`^${label}`, 'i') });

/** The C001 set the tester used, all approved; `scanning` are still in detection. */
function c001Case(backend: MockBackend, { scanning = 0 }: { scanning?: number } = {}): CaseRow {
  const theCase = makeCase({
    id: 'case-c001',
    greenlink_case_id: 'GLDB-1001',
    company_name: 'Golden Harvest Trading Pte Ltd',
    risk: null,
  });
  backend.cases.push(theCase);
  ['C001_CertIncorp.pdf', 'C001_NOA.pdf', 'C001_BankStatement_2026-06_to_2026-08.pdf'].forEach((filename, index) =>
    backend.documents.push(
      makeDocument({
        id: `doc-c001-${index + 1}`,
        case_id: theCase.id,
        filename,
        document_type: ['certificate_of_incorporation', 'notice_of_assessment', 'bank_statement'][index],
        status: index < scanning ? 'detecting' : 'detected',
        routing_status: 'accepted',
        classification_confidence: 0.97,
      }),
    ),
  );
  return theCase;
}

/** The case's run as the case-worker leaves it, then the snapshot that tells the open page. */
function finishRun(
  backend: MockBackend,
  theCase: CaseRow,
  { risk, ...overrides }: Omit<Partial<CaseAnalysis>, 'risk'> & { risk?: CaseRisk },
) {
  const run = makeAnalysis({
    ...backend.analyses[theCase.id], case_id: theCase.id, status: 'complete', finished_at: new Date().toISOString(),
    ...overrides, risk: risk ?? null,
  });
  backend.analyses[theCase.id] = run;
  theCase.analysis = {
    run_id: run.run_id,
    status: run.status,
    stale: false,
    finished_at: run.finished_at,
    finding_count: run.findings.length,
  };
  if (risk) theCase.risk = risk;
  backend.push(theCase.id);
}

function scoringTrace(testCase: string): CaseAnalysisTraceStep[] {
  const scoring = CASE_RISK[testCase].scoring;
  return [
    { step: 'run_start', at: 0 },
    { step: 'deterministic', at: 0.01 },
    { step: 'scoring', at: 0.02, ...scoring },
    { step: 'done', at: 0.03, status: 'complete' },
  ];
}

test.describe('Trigger case analysis @sprint4 @SCRUM-52', () => {
  test('MA-013 the Run Case Analysis button is hidden while a document is still being scanned @MA-013', async ({ page, backend }) => {
    const theCase = c001Case(backend, { scanning: 1 });

    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);

    await expect(analysisCard(page)).toContainText('Not scored yet.');
    await expect(runButton(page)).toHaveCount(0);
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('Not Scored');
  });

  test('MA-014 the Run Case Analysis button shows once every document has been scanned @MA-014', async ({ page, backend }) => {
    const theCase = c001Case(backend);

    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);

    await expect(runButton(page)).toHaveText('Run case analysis');
    await expect(runButton(page)).toBeEnabled();
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('Starting');
  });

  test('MA-015 clicking Run Case Analysis starts the analysis for this case @MA-015', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);

    await runButton(page).click();

    await expect.poll(() => backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`).length).toBe(1);
    backend.push(theCase.id);
    await expect(runButton(page)).toHaveText('Analysing…');
    await expect(runButton(page)).toBeDisabled();
    await expect(analysisCard(page).getByRole('status')).toContainText('Analysing this case…');
    await expect(page.locator('.analysis-spinner')).toBeVisible();
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('Running');
    await showTrace(page);
    await expect(tracePanel(page)).toContainText('No steps recorded yet.');
  });

  test('MA-016 the button cannot start a second run while one is going @MA-016', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);
    await runButton(page).click();
    await expect.poll(() => backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`).length).toBe(1);
    backend.push(theCase.id);

    await expect(runButton(page)).toBeDisabled();
    await runButton(page).click({ force: true });
    await runButton(page).click({ force: true });

    expect(backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`)).toHaveLength(1);
    expect(Object.keys(backend.analyses)).toEqual([theCase.id]);
  });

  test('MA-017 clicking again before the page hears the run started shows that it is already running @MA-017', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);

    // No snapshot in between: the button is clickable again as soon as the first request answers.
    await runButton(page).click();
    await expect(runButton(page)).toBeEnabled();
    const firstRun = backend.analyses[theCase.id].run_id;
    await runButton(page).click();

    await expect(analysisCard(page).getByRole('alert')).toContainText('An analysis is already running for this case.');
    expect(backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`)).toHaveLength(2);
    // Still the one run.
    expect(backend.analyses[theCase.id].run_id).toBe(firstRun);
  });

  test('MA-018 a case analysis that fails says so @MA-018', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    const errors = consoleErrors(page);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);
    await runButton(page).click();
    await expect.poll(() => backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`).length).toBe(1);

    finishRun(backend, theCase, { status: 'failed', error: 'RuntimeError: scoring unavailable' });

    await expect(analysisCard(page)).toContainText('The analysis did not finish.');
    await expect(analysisCard(page)).toContainText('Run it again.');
    await expect(analysisCard(page)).not.toContainText('RuntimeError');
    await expect.poll(() => errors.join('\n')).toContain('RuntimeError: scoring unavailable');
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('Did Not Finish');
    await expect(runButton(page)).toHaveText('Run again');
  });
  test('a run whose documents changed since it ran says it is out of date and offers to run again @SCRUM-52', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    // The backend marks a run stale when its fingerprint no longer matches the case's documents (state.py), on
    // both reads: the case summary's overview and GET .../analysis.
    const run = makeAnalysis({ case_id: theCase.id, risk: CASE_RISK['RS-005'].risk, stale: true });
    backend.analyses[theCase.id] = run;
    theCase.analysis = { run_id: run.run_id, status: 'complete', stale: true, finished_at: run.finished_at, finding_count: 0 };

    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);

    await expect(analysisCard(page)).toContainText('Out of date.');
    await expect(analysisCard(page)).toContainText('The documents changed since the last run. A new run starts on its own; if none has, run it again.');
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('Out of Date');
    await expect(runButton(page)).toHaveText('Run again');
  });
});

test.describe('Auto-trigger scoring @sprint4 @SCRUM-53', () => {
  test('MA-019 while the cross-document check runs the trace shows the run going and no scoring @MA-019', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);
    await runButton(page).click();
    await expect.poll(() => backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`).length).toBe(1);
    backend.analyses[theCase.id].trace = [{ step: 'run_start', at: 0 }, { step: 'dossier', at: 0.01 }, { step: 'deterministic', at: 0.02 }];

    const trace = await openTracePanel(page);
    await expect(trace.getByRole('treeitem')).toHaveCount(2);
    await trace.getByRole('button', { name: 'Expand Case file' }).click();
    await expect(trace.getByRole('treeitem')).toHaveCount(4);
    await expect(traceRow(page, 'Deterministic')).toBeVisible();
    await expect(traceRow(page, 'Risk score')).toHaveCount(0);
  });

  test('MA-020 / MA-021 after the check, the scoring includes the cross-document findings @MA-020 @MA-021', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);
    await runButton(page).click();
    await expect.poll(() => backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`).length).toBe(1);

    finishRun(backend, theCase, { risk: CASE_RISK['RS-003'].risk, trace: scoringTrace('RS-003') });

    // The live run's figures (RS-003): the cross-document finding is scored with the rest, marked "(case)".
    const caseRow = (await scoredFindings(page)).filter({ hasText: '(case)' });
    const trace = page.getByRole('dialog', { name: 'Case analysis trace' });
    await expect(trace).toContainText('Critical · score 89/100 · 60 points from 7 finding(s) on 5/5 documents');
    await expect(caseRow).toHaveCount(1);
    await expect(caseRow.locator('td').nth(2)).toHaveText('cross_document_variance');
    await expect(caseRow.locator('td').nth(3)).toHaveText('cross_document_analysis');
    await trace.getByRole('button', { name: 'Attributes' }).click();
    await expect(trace).toContainText('"score_without_cross_document": 87');
  });

  test('MA-023 a failed cross-document check is shown, and the case is not scored @MA-023', async ({ page, backend }) => {
    const theCase = c001Case(backend);
    const errors = consoleErrors(page);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);
    await runButton(page).click();
    await expect.poll(() => backend.requestsTo('POST', `/cases/${theCase.id}/analysis/run`).length).toBe(1);

    finishRun(backend, theCase, {
      status: 'failed',
      error: 'RuntimeError: cross-document check failed',
      trace: [{ step: 'run_start', at: 0 }, { step: 'error', at: 0.01, error: 'RuntimeError: cross-document check failed' }],
    });

    await expect(analysisCard(page)).toContainText('The analysis did not finish.');
    await expect(analysisCard(page)).not.toContainText('RuntimeError');
    await expect.poll(() => errors.join('\n')).toContain('RuntimeError: cross-document check failed');
    await openTracePanel(page);
    await expect(traceRow(page, 'Error')).toContainText('RuntimeError: cross-document check failed');
    await expect(traceRow(page, 'Risk score')).toHaveCount(0);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=risk`);
    await expect(riskCard(page)).toContainText('Not scored yet.');
    await expect(riskCard(page).getByTestId('risk-badge')).toHaveCount(0);
  });
});

test.describe('Case risk score @sprint4 @SCRUM-84 @SCRUM-90', () => {
  // section: the Risk & Analysis tab to open, Overview (the score) or Findings (the review).
  async function openRisk(page: Page, backend: MockBackend, testCase: string, section: 'risk' | 'findings' = 'risk') {
    const theCase = makeCase({ greenlink_case_id: `GLDB-4${testCase.slice(-3)}`, risk: CASE_RISK[testCase].risk });
    backend.cases.push(theCase);
    if (CASE_RISK[testCase].scoring) {
      const run = makeAnalysis({ case_id: theCase.id, risk: CASE_RISK[testCase].risk, trace: scoringTrace(testCase) });
      backend.analyses[theCase.id] = run;
      theCase.analysis = { run_id: run.run_id, status: 'complete', stale: false, finished_at: run.finished_at, finding_count: 0 };
    }
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=${section}`);
    return theCase;
  }

  const openTrace = (page: Page, theCase: CaseRow) => page.goto(`/cases/${theCase.greenlink_case_id}?section=analysis`);

  test('RS-001 a clean case is scored Low at 0 with no findings @RS-001', async ({ page, backend }) => {
    await openRisk(page, backend, 'RS-001');

    const card = riskCard(page);
    await expect(card.getByTestId('risk-badge')).toHaveText('Low Risk');
    await expect(card.locator('.severity-gauge-value')).toHaveText('0');
    await expect(card).toContainText('No contributing findings.');
    await expect(card).toContainText('Based on 3 documents');
  });

  test('RS-002 a failed detection run shows no score, says detection failed and how many were scanned @RS-002', async ({ page, backend }) => {
    await openRisk(page, backend, 'RS-002');

    const card = riskCard(page);
    await expect(card).toContainText('Detection failed on a document.');
    await expect(card).toContainText('2 of 3 documents scanned.');
    await expect(card.locator('.severity-gauge-value')).toHaveCount(0);
    await expect(card.getByTestId('risk-badge')).toHaveCount(0);
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('Detection Failed');
  });

  test('RS-003 high findings on 3 or more documents are Critical, with the reason @RS-003', async ({ page, backend }) => {
    await openRisk(page, backend, 'RS-003');

    const card = riskCard(page);
    await expect(card.getByTestId('risk-badge')).toHaveText('Critical Risk');
    await expect(card.locator('.severity-gauge-value')).toHaveText('89');
    await expect(card.locator('.risk-score-level')).toHaveText('Critical Risk · 80–100');
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('Critical · 89');
  });

  test('RS-004 a single medium finding is Medium, worth 3 points @RS-004', async ({ page, backend }) => {
    const theCase = await openRisk(page, backend, 'RS-004');

    const card = riskCard(page);
    await expect(card.getByTestId('risk-badge')).toHaveText('Medium Risk');
    await expect(card.locator('.risk-score-level')).toHaveText('Medium Risk · 25–49');
    await expect(card.locator('.risk-tally li')).toHaveText(['1 Medium']);
    await openTrace(page, theCase);
    const row = await scoredFindings(page);
    await expect(row).toHaveCount(1);
    await expect(row.locator('td')).toHaveText(['3', 'medium', 'tampering_forensic', 'layout_anomalies_tool', 'TanAhKow_NRIC.pdf']);
  });

  test('RS-005 a single high finding is High at 50 @RS-005', async ({ page, backend }) => {
    await openRisk(page, backend, 'RS-005');

    const card = riskCard(page);
    await expect(card.getByTestId('risk-badge')).toHaveText('High Risk');
    await expect(card.locator('.severity-gauge-value')).toHaveText('50');
  });

  test('RS-006 each finding shows its document, type, check, severity, summary, rationale and points @RS-006', async ({ page, backend }) => {
    const theCase = await openRisk(page, backend, 'RS-006', 'findings');

    const payslip = reviewCard(page).locator('.risk-document', { hasText: 'C011_Payslip.pdf' });
    await expect(payslip.locator('.risk-document-meta')).toContainText('Payslip');
    await payslip.getByRole('button').click();
    const row = page.getByRole('dialog', { name: 'Review findings on C011_Payslip.pdf' }).locator('.risk-findings li');
    await expect(row.locator('.risk-severity')).toHaveText('high');
    await expect(row.locator('.risk-finding-check')).toHaveText('Font Consistency');
    await expect(row.locator('.risk-finding-summary')).toHaveText('Net pay is in a different font from the rest of the payslip.');
    await expect(row.locator('.risk-finding-rationale')).toHaveText(
      'Only the figure that matters differs, which is how a pasted value looks.',
    );
    // Points are listed per finding in the case analysis trace's scoring table.
    await openTrace(page, theCase);
    await expect((await scoredFindings(page)).first().locator('td')).toHaveText([
      '8', 'high', 'tampering_forensic', 'font_consistency_tool', 'C011_Payslip.pdf',
    ]);
  });

  test('RS-007 findings are listed high first, then medium, then low @RS-007', async ({ page, backend }) => {
    const theCase = await openRisk(page, backend, 'RS-006', 'findings');

    // Every group is to review until it's saved, low-only ones and the empty cross-document group included.
    const documents = reviewCard(page).locator(':scope > .flagged-list .risk-document');
    await expect(documents).toHaveCount(4);
    await expect(documents.locator('.risk-document-heading strong')).toHaveText([
      'C011_Payslip.pdf', 'C011_BankStatement.pdf', 'C011_CertIncorp.pdf', 'Across documents',
    ]);
    await expect(documents.locator('.risk-document-meta .risk-severity')).toHaveText(['1 high', '1 medium', '1 low']);
    await openTrace(page, theCase);
    await expect((await scoredFindings(page)).locator('td:first-child')).toHaveText(['8', '3', '1']);
  });

  test('Select all ticks the scored findings, not the ones the specialists set aside', async ({ page, backend }) => {
    const base = CASE_RISK['RS-006'].risk;
    const payslip = base.contributing_findings.find((finding) => finding.filename === 'C011_Payslip.pdf')!;
    const risk: CaseRisk = {
      ...base,
      dismissed_findings: [{
        finding_id: 'spelling_tool-1', fingerprint: 'spelling_tool:1', document_id: payslip.document_id,
        document_type: payslip.document_type, filename: payslip.filename, tool: 'spelling_tool', check_code: null,
        category: null, summary: '"Pte" is not in the dictionary.', reason: 'A normal company suffix.', feedback_ids: [],
      }],
    };
    const theCase = makeCase({ greenlink_case_id: 'GLDB-4106', risk });
    backend.cases.push(theCase);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=findings`);

    await reviewCard(page).locator('.risk-document', { hasText: 'C011_Payslip.pdf' }).getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: 'Review findings on C011_Payslip.pdf' });
    await dialog.getByRole('checkbox', { name: 'Select all' }).check();

    await expect(dialog.getByRole('checkbox', { name: /^Agents got this wrong: / })).toBeChecked();
    // Set-aside findings are listed with the others, not folded away.
    await expect(dialog.getByRole('checkbox', { name: /^Agents got this wrong \(set aside, but real\): / })).not.toBeChecked();
  });

  test('a false alarm needs a reason before the review can be saved, and "Other" needs a note too', async ({ page, backend }) => {
    const base = CASE_RISK['RS-006'].risk;
    const payslip = base.contributing_findings.filter((finding) => finding.filename === 'C011_Payslip.pdf');
    const theCase = makeCase({ greenlink_case_id: 'GLDB-4107', risk: base });
    backend.cases.push(theCase);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=findings`);

    await reviewCard(page).locator('.risk-document', { hasText: 'C011_Payslip.pdf' }).getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: 'Review findings on C011_Payslip.pdf' });
    await expect(dialog.getByText('tick the findings the agents got wrong. Unticked ones are saved as right.')).toBeVisible();
    // No reasons until a finding is ticked.
    await expect(dialog.getByRole('group', { name: 'Why is this a false alarm?' })).toHaveCount(0);
    const save = dialog.getByRole('button', { name: 'Save review' });

    await dialog.getByRole('checkbox', { name: /^Agents got this wrong: / }).first().check();
    // Ticked without a reason: saving waits.
    await expect(dialog.getByText('1 finding needs a reason')).toBeVisible();
    await expect(save).toBeDisabled();

    const reasons = dialog.getByRole('group', { name: 'Why is this a false alarm?' });
    await reasons.getByRole('button', { name: 'Other' }).click();
    // "Other" also needs a note.
    await expect(save).toBeDisabled();
    await dialog.getByRole('textbox', { name: 'What was the reason?' }).fill('The stamp is a watermark');
    await expect(save).toBeEnabled();
    await save.click();

    await expect.poll(() => backend.verdictRequests.length).toBe(1);
    const saved = backend.verdictRequests[0].verdicts;
    expect(saved).toHaveLength(payslip.length);
    expect(saved.filter((v) => v.verdict === 'wrong')).toEqual([
      expect.objectContaining({ reason: 'other', note: 'The stamp is a watermark' }),
    ]);
    expect(saved.filter((v) => v.verdict === 'correct').every((v) => v.reason === null && v.note === null)).toBe(true);
  });

  test('a one-click reason is saved without a note', async ({ page, backend }) => {
    const theCase = makeCase({ greenlink_case_id: 'GLDB-4109', risk: CASE_RISK['RS-006'].risk });
    backend.cases.push(theCase);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=findings`);

    await reviewCard(page).locator('.risk-document', { hasText: 'C011_Payslip.pdf' }).getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: 'Review findings on C011_Payslip.pdf' });
    await dialog.getByRole('checkbox', { name: /^Agents got this wrong: / }).first().check();
    await dialog.getByRole('group', { name: 'Why is this a false alarm?' }).getByRole('button', { name: 'Tool misread it' }).click();
    await expect(dialog.getByRole('textbox', { name: 'What was the reason?' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Save review' }).click();

    await expect.poll(() => backend.verdictRequests.length).toBe(1);
    expect(backend.verdictRequests[0].verdicts.filter((v) => v.verdict === 'wrong')).toEqual([
      expect.objectContaining({ reason: 'tool_misread', note: null }),
    ]);
  });

  test('a finding shows the feedback the agent was shown, and each item opens the reason and the original case', async ({ page, backend }) => {
    const base = CASE_RISK['RS-006'].risk;
    const [first, ...rest] = base.contributing_findings;
    const feedbackId = '00000000-0000-0000-0000-00000000000a';
    const risk: CaseRisk = { ...base, contributing_findings: [{ ...first, feedback_ids: [feedbackId] }, ...rest] };
    backend.feedback.push({
      id: feedbackId, case_id: 'other-case', greenlink_case_id: 'GLDB-7', scope: 'document', kind: 'verdict',
      check_name: first.tool, verdict: 'wrong', reason: 'tool_misread', reason_label: 'The tool misread the document',
      summary: 'Author edited', note: 'The scan software wrote the author', reviewer: 'officer', updated_at: '2026-10-23T02:00:00Z',
    });
    const theCase = makeCase({ greenlink_case_id: 'GLDB-4108', risk });
    backend.cases.push(theCase);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=findings`);

    await reviewCard(page).locator('.risk-document', { hasText: first.filename }).getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: `Review findings on ${first.filename}` });
    await dialog.getByText('Learned from 1 past officer review').click();
    await expect(dialog.getByText('False alarm in 1 other case')).toBeVisible();
    await dialog.getByText('Author edited', { exact: true }).click();

    await expect(dialog.getByText('The tool misread the document')).toBeVisible();
    await expect(dialog.getByText('The scan software wrote the author')).toBeVisible();
    await expect(dialog.getByRole('link', { name: 'GLDB-7' })).toHaveAttribute('href', '/cases/GLDB-7');
  });

  test('a document heading counts the findings the specialists set aside, and a clean one says Clean', async ({ page, backend }) => {
    const base = CASE_RISK['RS-006'].risk;
    const payslip = base.contributing_findings.find((finding) => finding.filename === 'C011_Payslip.pdf')!;
    const setAside = (n: number) => ({
      finding_id: `spelling_tool-${n}`, fingerprint: `spelling_tool:${n}`, document_id: payslip.document_id,
      document_type: payslip.document_type, filename: payslip.filename, tool: 'spelling_tool', check_code: null,
      category: null, summary: `Possible misspelling ${n}.`, reason: 'A normal word.', feedback_ids: [],
    });
    const risk: CaseRisk = { ...base, dismissed_findings: [setAside(1), setAside(2)] };
    const theCase = makeCase({ greenlink_case_id: 'GLDB-4110', risk });
    backend.cases.push(theCase);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=findings`);

    const heading = (name: string) => reviewCard(page).locator('.risk-document', { hasText: name }).locator('.risk-document-meta');
    // The payslip: its severity count, then the set-aside count.
    await expect(heading('C011_Payslip.pdf').locator('.risk-severity')).toHaveText(['1 high', '2 set aside']);
    // A group with nothing at all reads Clean, with no tick, and is not counted as having anything set aside.
    await expect(heading('Across documents').locator('.risk-document-none')).toHaveText('Clean');
    await expect(heading('Across documents').locator('.risk-severity--dismissed')).toHaveCount(0);
  });

  // One payslip finding the specialists set aside, on a case whose payslip also has a scored finding.
  async function openSetAsideReview(page: Page, backend: MockBackend, caseNumber: string) {
    const base = CASE_RISK['RS-006'].risk;
    const payslip = base.contributing_findings.find((finding) => finding.filename === 'C011_Payslip.pdf')!;
    const risk: CaseRisk = {
      ...base,
      dismissed_findings: [{
        finding_id: 'spelling_tool-1', fingerprint: 'spelling_tool:1', document_id: payslip.document_id,
        document_type: payslip.document_type, filename: payslip.filename, tool: 'spelling_tool', check_code: null,
        category: null, summary: 'Possible misspelling "Lim".', reason: 'A common surname.', feedback_ids: [],
      }],
    };
    backend.cases.push(makeCase({ greenlink_case_id: caseNumber, risk }));
    await page.goto(`/cases/${caseNumber}?section=findings`);
    await reviewCard(page).locator('.risk-document', { hasText: 'C011_Payslip.pdf' }).getByRole('button').click();
    return page.getByRole('dialog', { name: 'Review findings on C011_Payslip.pdf' });
  }

  test('a set-aside finding left unticked (the agents were right) asks for no reason and saves', async ({ page, backend }) => {
    const dialog = await openSetAsideReview(page, backend, 'GLDB-4112');

    await expect(dialog.getByRole('group', { name: 'Why were the agents wrong to set this aside?' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Save review' }).click();

    await expect.poll(() => backend.verdictRequests.length).toBe(1);
    const agreed = backend.verdictRequests[0].verdicts.find((v) => v.fingerprint === 'spelling_tool:1')!;
    expect(agreed).toMatchObject({ verdict: 'wrong', reason: null, note: null });
  });

  test('ticking a set-aside finding (the agents were wrong) asks why, from its own list, before it can be saved', async ({ page, backend }) => {
    const dialog = await openSetAsideReview(page, backend, 'GLDB-4113');
    const save = dialog.getByRole('button', { name: 'Save review' });

    await dialog.getByRole('checkbox', { name: /^Agents got this wrong \(set aside, but real\): / }).check();
    const chips = dialog.getByRole('group', { name: 'Why were the agents wrong to set this aside?' });
    await expect(chips.getByText('Real issue because (required)')).toBeVisible();
    await expect(chips.getByRole('button', { name: "The explanation doesn't hold" })).toBeVisible();
    // Its own reasons, not the false-alarm ones.
    await expect(chips.getByRole('button', { name: 'Tool misread it' })).toHaveCount(0);
    await expect(dialog.getByText('1 finding needs a reason')).toBeVisible();
    await expect(save).toBeDisabled();

    await chips.getByRole('button', { name: 'Other' }).click();
    await expect(save).toBeDisabled();
    await dialog.getByRole('textbox', { name: 'What was the reason?' }).fill('Same payee on three documents');
    await expect(save).toBeEnabled();
    await save.click();

    await expect.poll(() => backend.verdictRequests.length).toBe(1);
    const real = backend.verdictRequests[0].verdicts.find((v) => v.fingerprint === 'spelling_tool:1')!;
    // Real after all: correct, with the reason and its note.
    expect(real).toMatchObject({ verdict: 'correct', reason: 'other', note: 'Same payee on three documents' });
  });

  test('a document with findings only set aside is still Clean, and says how many were set aside', async ({ page, backend }) => {
    const base = CASE_RISK['RS-006'].risk;
    const payslip = base.contributing_findings.find((finding) => finding.filename === 'C011_Payslip.pdf')!;
    const risk: CaseRisk = {
      ...base,
      // Nothing scored on the payslip, only two findings the specialists set aside.
      contributing_findings: base.contributing_findings.filter((finding) => finding.document_id !== payslip.document_id),
      dismissed_findings: [1, 2].map((n) => ({
        finding_id: `spelling_tool-${n}`, fingerprint: `spelling_tool:${n}`, document_id: payslip.document_id,
        document_type: payslip.document_type, filename: payslip.filename, tool: 'spelling_tool', check_code: null,
        category: null, summary: `Possible misspelling ${n}.`, reason: 'A normal word.', feedback_ids: [],
      })),
    };
    const theCase = makeCase({ greenlink_case_id: 'GLDB-4111', risk });
    backend.cases.push(theCase);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=findings`);

    const meta = reviewCard(page).locator('.risk-document', { hasText: 'C011_Payslip.pdf' }).locator('.risk-document-meta');
    await expect(meta.locator('.risk-document-none')).toHaveText('Clean');
    await expect(meta.locator('.risk-severity--dismissed')).toHaveText('2 set aside');
  });

  test('a group with no findings moves to Reviewed only once an officer saves it', async ({ page, backend }) => {
    await openRisk(page, backend, 'RS-006', 'findings');
    const card = reviewCard(page);
    await expect(card.getByText(/^Reviewed \(/)).toHaveCount(0);

    await card.getByRole('button', { name: /Across documents/ }).click();
    await card.getByRole('button', { name: 'Save review' }).click();

    await expect(card.getByText('Reviewed (1)')).toBeVisible();
    await expect(card.locator(':scope > .flagged-list .risk-document')).toHaveCount(3);
  });

  test('Save all reviews saves every group as its ticks stand, in one go', async ({ page, backend }) => {
    const theCase = await openRisk(page, backend, 'RS-006', 'findings');
    const card = reviewCard(page);

    // Four groups to review: three documents with a finding, and the empty cross-document group.
    await expect(card.locator(':scope > .flagged-list .risk-document')).toHaveCount(4);

    // The payslip's finding is ticked as a false alarm; the other two are left unticked (right).
    await card.locator('.risk-document', { hasText: 'C011_Payslip.pdf' }).getByRole('button').click();
    const modal = page.getByRole('dialog', { name: 'Review findings on C011_Payslip.pdf' });
    await modal.getByRole('checkbox', { name: 'Select all' }).check();
    await modal.getByRole('button', { name: 'Close review' }).click();

    // A false alarm without a reason holds Save all back, as it does Save review.
    const saveAll = card.getByRole('button', { name: 'Save all reviews' });
    await expect(card.getByText('1 finding needs a reason')).toBeVisible();
    await expect(saveAll).toBeDisabled();
    await card.locator('.risk-document', { hasText: 'C011_Payslip.pdf' }).getByRole('button').click();
    await modal.getByRole('group', { name: 'Why is this a false alarm?' }).getByRole('button', { name: 'Tool misread it' }).click();
    await modal.getByRole('button', { name: 'Close review' }).click();

    await saveAll.click();
    const dialog = page.getByRole('alertdialog', { name: 'Save all reviews?' });
    await expect(dialog).toContainText(
      '2 findings will be saved as real issues, 1 finding as a false alarm, 1 document with no findings will be signed off',
    );
    await dialog.getByRole('button', { name: 'Save all' }).click();

    // Every group is reviewed in one go: none left to review, all folded into Reviewed, the button gone.
    await expect(card.getByText('All documents reviewed')).toBeVisible();
    await expect(card.getByText('Reviewed (4)')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Save all reviews' })).toHaveCount(0);
    // Saved as ticked, with the false alarm's reason, as each group's Save review would.
    const verdicts = Object.values(backend.findingReviews[theCase.id].verdicts) as { verdict: string; reason: string | null }[];
    expect(verdicts.map((review) => review.verdict).sort()).toEqual(['correct', 'correct', 'wrong']);
    expect(verdicts.find((review) => review.verdict === 'wrong')?.reason).toBe('tool_misread');
  });

  test('a sign-off is saved for its group, signed by the officer, and still there after a reload', async ({ page, backend }) => {
    const theCase = await openRisk(page, backend, 'RS-006', 'findings');
    const card = reviewCard(page);

    await card.getByRole('button', { name: /Across documents/ }).click();
    await card.getByRole('button', { name: 'Save review' }).click();

    await expect(card.getByText('Reviewed (1)')).toBeVisible();
    expect(backend.requestsTo('PUT', `/cases/${theCase.id}/finding-reviews/sign-offs`).map((r) => r.body)).toEqual([
      { scope: 'case', document_id: null },
    ]);
    await card.getByText('Reviewed (1)').click();
    await expect(card.getByText('✓ Reviewed by officer · 31 Oct 2026')).toBeVisible();

    await page.reload();

    await expect(reviewCard(page).getByText('Reviewed (1)')).toBeVisible();
    await expect(reviewCard(page).getByRole('button', { name: /Across documents/ })).toHaveCount(0);
  });

  test('an officer reports a missed issue, corrects it, then removes it', async ({ page, backend }) => {
    const theCase = await openRisk(page, backend, 'RS-006', 'findings');
    const card = reviewCard(page);
    const reviewsUrl = `/cases/${theCase.id}/finding-reviews`;
    const missed = card.locator('.missed-issue-list li');

    await card.getByRole('button', { name: /Across documents/ }).click();
    await card.getByRole('button', { name: '+ Report a missed issue' }).click();
    const form = card.locator('.missed-issue-form');
    // A missed issue needs a check and a note before it can be saved.
    await expect(form.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await form.getByRole('button', { name: 'Check That Missed It' }).click();
    await page.getByRole('option', { name: 'Documents Differ' }).click();
    await form.getByLabel('What Was Missed').fill('Director NRIC differs between the CBR and the NRIC');
    await form.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(missed).toHaveCount(1);
    await expect(missed.first()).toContainText('Documents Differ');
    await expect(missed.first()).toContainText('Director NRIC differs between the CBR and the NRIC');
    await expect(missed.first()).toContainText('Reported by');
    await expect(card.locator('.risk-document-meta .risk-severity--missed')).toHaveText('1 missed');
    expect(backend.requestsTo('POST', `${reviewsUrl}/missed`).map((r) => r.body)).toEqual([
      { scope: 'case', document_id: null, check_name: 'cross_document_variance', note: 'Director NRIC differs between the CBR and the NRIC' },
    ]);

    // Correcting it files it against another check with a new note; Save changes waits for a change.
    await missed.first().getByRole('button', { name: 'Edit' }).click();
    await expect(form.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await form.getByRole('button', { name: 'Check That Missed It' }).click();
    await page.getByRole('option', { name: 'Identity Conflict' }).click();
    await form.getByLabel('What Was Missed').fill('Director NRIC differs');
    await form.getByRole('button', { name: 'Save changes' }).click();

    await expect(missed).toHaveCount(1);
    await expect(missed.first()).toContainText('Identity Conflict');
    await expect(missed.first()).toContainText('Director NRIC differs');
    await expect(missed.first()).not.toContainText('Documents Differ');
    const [edit] = backend.requestsTo('PATCH', new RegExp(`^${reviewsUrl}/missed-\\d+$`));
    expect(edit.body).toEqual({ check_name: 'identity_entity_conflict', note: 'Director NRIC differs' });

    // Removing asks first: cancelling keeps it, confirming takes it off the document.
    await missed.first().getByRole('button', { name: 'Remove this missed issue' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Remove this missed issue?' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(missed).toHaveCount(1);
    expect(backend.requestsTo('DELETE', new RegExp(`^${reviewsUrl}/`))).toHaveLength(0);

    await missed.first().getByRole('button', { name: 'Remove this missed issue' }).click();
    await dialog.getByRole('button', { name: 'Remove' }).click();
    await expect(missed).toHaveCount(0);
    await expect(card.locator('.risk-severity--missed')).toHaveCount(0);
    expect(backend.requestsTo('DELETE', new RegExp(`^${reviewsUrl}/missed-\\d+$`))).toHaveLength(1);

    // It stays gone after a reload.
    await page.reload();
    await reviewCard(page).getByRole('button', { name: /Across documents/ }).click();
    await expect(reviewCard(page).locator('.missed-issue-list li')).toHaveCount(0);
  });

  test('RS-008 / CM-007 the risk summary is reached from case details, and an unscored case shows no score and no findings @RS-008 @CM-007 @sprint2 @SCRUM-83', async ({ page, backend }) => {
    const theCase = makeCase({ greenlink_case_id: 'GLDB-4008', risk: null });
    backend.cases.push(theCase);
    await page.goto(`/cases/${theCase.greenlink_case_id}?section=documents`);

    await sectionStatus(page, 'Risk & Analysis').click();

    const card = riskCard(page);
    await expect(card).toContainText('Not scored yet.');
    await expect(card.getByTestId('risk-badge')).toHaveCount(0);
    await expect(card).toContainText('The case analysis scores the case once every approved document has been scanned.');
    await expect(card.locator('.severity-gauge-value')).toHaveCount(0);
    await expect(card.locator('.risk-document')).toHaveCount(0);
  });

  test('RS-008 / CM-007 a case with 1 of 2 documents scanned shows the count and no findings @RS-008 @CM-007 @sprint2 @SCRUM-83', async ({ page, backend }) => {
    await openRisk(page, backend, 'RS-008');

    const card = riskCard(page);
    await expect(card).toContainText('1 of 2 documents scanned.');
    await expect(sectionStatus(page, 'Risk & Analysis')).toContainText('1/2 Scanned');
    await expect(card.getByTestId('risk-badge')).toHaveCount(0);
    await expect(card.locator('.severity-gauge-value')).toHaveCount(0);
    await expect(card.locator('.risk-document')).toHaveCount(0);
  });
});

test.describe('Handle invalid agent output @sprint4 @SCRUM-54', () => {
  const REASON =
    'Extraction output could not be used: Extraction did not return valid JSON. Its response was: ' +
    'Sure! Here are the fields I found on this payslip: the employee is paid monthly.';

  function withFailedPayslip(backend: MockBackend) {
    const fixture = loadFixture(backend, 'anchorpoint');
    const payslip = fixture.document('Payslip');
    Object.assign(payslip, { status: 'failed', failure_reason: REASON, extracted_fields: null, extraction_confidence: null });
    return { fixture, payslip };
  }

  test('MA-026 the document is marked Failed and its page shows why @MA-026', async ({ page, backend }) => {
    const { fixture, payslip } = withFailedPayslip(backend);
    const errors = consoleErrors(page);

    await page.goto(`${fixture.caseUrl}?section=documents`);
    await expect(page.getByRole('button', { name: `View ${payslip.filename}` })).toContainText('Failed');
    await expect(page.getByRole('button', { name: `Retry ${payslip.filename}` })).toBeVisible();

    await page.goto(fixture.documentUrl(payslip));
    await expect(page.locator('.document-status')).toContainText('Failed');
    // Why, in plain words: the model's raw reply stays in the console.
    await expect(page.locator('.details-failure-reason strong')).toHaveText('Data extraction service error');
    await expect(page.locator('.details-failure-reason')).toContainText("The fields couldn't be extracted.");
    await expect(page.locator('.details-failure-reason')).not.toContainText('Sure! Here are the fields');
    await expect.poll(() => errors.join('\n')).toContain(REASON);
  });

  test('MA-027 the other documents carry on and the failed one can be retried @MA-027', async ({ page, backend }) => {
    const { fixture, payslip } = withFailedPayslip(backend);
    const others = fixture.documents.filter((d) => d.id !== payslip.id);

    await page.goto(fixture.documentUrl(payslip));
    await page.getByRole('button', { name: 'Retry Document' }).click();

    await expect.poll(() => backend.requestsTo('POST', `/documents/${payslip.id}/retry`).length).toBe(1);
    expect(payslip.status).toBe('queued');
    expect(payslip.failure_reason).toBeNull();
    // Only the failed document went back into the pipeline.
    expect(others.every((d) => d.status !== 'failed' && d.status !== 'queued')).toBe(true);
    expect(backend.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/retry'))).toHaveLength(1);
  });
});
