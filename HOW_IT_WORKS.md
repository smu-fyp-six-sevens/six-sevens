# How the App Works

The system as built (2026-11-28): what happens to a case, how each part works and why, the cloud, and how it's tested. Setup: `README.md`; cloud operations: `deploy/terraform/README.md`. Diagrams are drawn by `docs/architecture/build_*.py`; the images below are exported from them.

---

## 1. In one paragraph

An officer creates a **case** for a company and uploads its documents. Each document is **read** (PDF text or OCR), **classified** and **extracted** in the background, then reviewed and **approved** by the officer. Approval starts **detection**: a lead agent and three specialists run forensic checks (fonts, layout, images, metadata, arithmetic, government registries) and write a report. Once every document is decided and scanned, **case analysis** starts on its own: code compares the documents, an agent tests deeper contradictions, code verifies the agent's verdicts and computes the **risk score**, and the system suggests further evidence, checks adverse media and writes a summary. Everything updates live in the browser.

![System architecture](docs/architecture/png/system-architecture.png)

---

## 2. The pieces

| Piece | What it is | Where |
|---|---|---|
| Frontend | React + Tailwind for the officer | `frontend/src` |
| Backend | One FastAPI codebase, five roles: `api`, `doc-worker`, `detection-worker`, `case-worker`, `audit-metrics` | `backend/app` |
| Events | Roles trigger each other only through domain events: in memory locally, Pub/Sub in the cloud | `app/events/`, `app/workers/` |
| Gateway | Kong in front of api and audit-metrics (compose and cloud) | `deploy/kong/` |
| Data | Supabase Postgres, a private `documents` bucket, Realtime | Supabase |
| AI | Claude: Sonnet classifies, extracts, leads detection and plans and judges the case analysis; Haiku runs the specialists, second-opinion classifier, evidence requests, adverse media and summary | `app/langgraph`, `app/case_pipeline` |
| Agent framework | LangGraph: each workflow is a graph of steps | same |

`ROLE` picks what a process runs. Locally `uvicorn app.main:app` runs every role in one process with in-memory events (`ROLE=all`, `EVENT_TRANSPORT=inprocess`; work in flight is lost on restart). In compose and on GKE each role is its own container and events go through Pub/Sub (the emulator in compose); each worker pulls its own subscription.

---

## 3. Following one case

### Login
Named accounts in `AUTH_USERS=alice:<scrypt hash>;bob:<hash>` (no roles; `python -m scripts.hash_password alice` makes an entry; a plain-text password stops start-up). A login always runs one hash, so timing doesn't reveal names.
- The session is an HttpOnly, Secure, `SameSite=Strict` cookie, the only credential. Writes also need an `X-Requested-With` header, which a forged cross-site request can't send.
- It ends after 12 hours idle; a request on a token over an hour old gets a fresh cookie. `POST /auth/logout` clears it.
- WebSockets can't send headers, so the browser fetches a one-time ticket (`POST /ws/tickets`) for the URL.

### Case and upload
A case gets a readable ID (`GLDB-<n>`) from a database trigger. Uploads: PDF, PNG or JPEG, up to 25 MB, 20 per batch. Each file is stored, gets a `documents` row, and `document.uploaded` is published; a failed publish fails that file with a 502.

### Read, classify, extract (doc-worker)

![Document agents](docs/architecture/png/document-agents.png)

The doc-worker claims the document (compare-and-swap `queued → processing`, so a repeated event is skipped) and runs the document graph, `QUEUE_WORKER_CONCURRENCY` at a time.

1. **Ingest.** Native PDF text or OCR (with MRZ lookalike characters fixed), and metadata through `exiftool` in parallel. Scans over 50 pages or too large once rendered fail with the reason. The **content guard** removes hidden text from what models read and fails a document worded as instructions to the AI (`GUARD_BLOCK_INJECTION`; an officer can "Process Anyway").
2. **Classify.** Rules first (free). Then a Sonnet agent that may ask Haiku for a second opinion and later look at the pages; code enforces the tool order. Confidence under **0.85** goes to manual review.
3. **Extract.** A Sonnet text pass fills the type's fields, each with a confidence. Bank statement tables in native PDFs are read from word positions by code (`statement_table.py`). Weak fields (low confidence, missing required, figures not printed in the text) get a bounded **second look**: a free layout lookup, then at most one cropped visual read, within 90 s. The second look can fill a gap but never overwrites a value; if it reads something different, the text value stays, its confidence drops and the officer decides. Fields are saved before the document row changes, so a snapshot never sees a document without its fields.
4. **Disagreement.** If extraction says the type is wrong, the document is reclassified once; still unresolved, it fails.

### Officer review
The officer edits or deletes fields, corrects the type (re-runs extraction), moves, cancels, retries, approves or rejects. Approval locks the document and waits until every low-confidence field is saved. **Case match** (`case_match.py`, plain code) flags a document that belongs to another company; it is triage, not a fraud signal. The case page shows the requirements checklist (required types, proof of address per person, both sides of each ID).

### Detection (detection-worker)

![Detection agent](docs/architecture/png/detection-agent.png)

Approval publishes `document.approved`. The worker claims the document (`approved → detecting`), two runs at a time (`DETECTION_CONCURRENCY`). A run saves its results only while the document still carries its start stamp, so a run that recovery replaced saves nothing.

1. **Load context** once: the document, its fields and file facts (page count, selectable text, embedded images).
2. **Lead plans** (Sonnet): a brief per specialist, noting checks that don't apply.
3. **Three specialists in parallel** (Haiku, at most 3 tool rounds each). Hidden text and prompt injection always run first.

| Specialist | Tools | Looks for |
|---|---|---|
| Layout & Rendering | hidden text, fonts, layout, image manipulation, image tampering | invisible text, odd fonts, misalignment, text over text, spliced images |
| Content Validation | spelling, dates, pages, numerical, external | typos, impossible dates, missing or copied pages, sums that don't add up, bad NRIC/UEN/MRZ checksums, ACRA and OneMap misses, wrong CPF/GST rates |
| Digital Authenticity | prompt injection, metadata, AI generation | text written to steer the AI, editing software, modified-after-created dates, AI-generated images |

   Tools return *candidate* findings; the specialist rates or dismisses each but can't invent one. Code sets floors: a hard breach (an impossible sum, an identifier missing from its register) stays high; income and balance checks on payslips, notices of assessment and statements stay at least medium. An overruled rating is kept and shown as "raised from … by rule".
4. **Lead reviews** and may ask one other specialist for one second look.
5. **Merge** (code): one report, `flagged`, `inconclusive` (a check couldn't run) or `clean`. Saved to `detection_results`, every finding (kept or dismissed) to `findings`, then `detected`.

Findings are written by code only (`sync_findings`), named by a fingerprint, and carry the agents' decision and later the officer's verdict. A crash puts the document back to `approved` for a retry. Single checks can run on demand once a report exists. "Other" documents get only the type-free checks.

**Forensic checks** (`app/fraud_detection/`): `layout_anomalies/`, `font_consistency.py`, `numerical_validation/`, `authenticity/` (metadata, AI generation), `dates/`, `spelling/`, `pages/`, `images/`, `external_validation/` (live ACRA, OneMap, HDB, URA, MOM; CPF, GST and IRAS tables). Addresses are checked against HDB's register, then URA approved use and zoning (a local index built into the image).

### Case analysis (case-worker)

![Case analysis](docs/architecture/png/case-analysis.png)

**It starts on its own** (`service.start_if_due`) once every document is decided and every approved one is detected, as the system (`case.analysis.requested`). It doesn't start if the newest run already covers the same inputs (fingerprint), at most 4 automatic runs per case per hour, and an outdated run is marked `superseded` when it ends. "Run again" is there for a failed run.

1. **Compare (code).** Company name, address, UEN, and each person's ID, name and details across every document. One finding per difference (ID, UEN, date of birth high; the rest medium); agreements listed as "checked and consistent". Protected attributes are compared only here.
2. **Dossier (code).** Each approved document's fields, derived transaction facts and findings, protected attributes removed, capped at 30,000 characters. Code adds *leads* (a detection finding's figure that should appear on another document) and up to 5 *candidates* from cross-document measures (salary vs credits, revenue vs bank credits, assessed income vs profit, round trips, customer concentration, coverage gaps).
3. **Plan (Sonnet).** At most 3 hypotheses, each with up to 4 checks and a refutation probe.
4. **Run the checks (code).** 22 read-only evidence tools; every fact carries a ref id.
5. **Judge (Sonnet).** Verdicts written for an officer; an unsettled hypothesis names the document that would settle it.
6. **Verify (code).** A verdict stands only if every citation is a real ref from this run, a refutation probe ran, it spans two documents or a computed fact, it touches no protected attribute, and it doesn't restate a code finding. Severity is capped at medium unless a tool returned a typed breach or registry mismatch. Everything else is discarded.
7. **Score (code).** See below.
8. **Evidence requests (Haiku + code).** Documents to ask the client for, each tied to findings; code re-scores "if this supports the client". Tampering, registry and identity findings can't be reduced by more evidence. Merged with rule-based recommendations, ranked by how much each would lower the score.
9. **Summary (Haiku).** Grounded in the findings, told which checks couldn't run.

**Adverse media** (Haiku with web search, alongside the run, 45 s limit): up to 3 searches of the company's names on 22 trusted sites over the last 30 days. A note for the officer, never a finding or a score; cached for 24 hours.

Cost: 5 model calls (ceiling 7); a run is about 13k tokens in, 2.4k out. A case never analysed shows "Not scored yet"; one whose documents changed is marked out of date and keeps its last result visible.

**Design rules.** Only conclusive, verified hypotheses are shown, stored or scored. The model never sets the score, recommends an outcome or sees a protected attribute (`bias.py` screens input, proposals and verdicts, and over-blocks on purpose). Document text is untrusted and fenced; tools are read-only. The system is advisory: it never approves, declines or changes a status.

### The score (no AI)
`case_pipeline/risk/case_risk.py`:
- Points per finding: high 8, medium 3, low 1. The same check and value on several documents scores once; a check repeating on one document counts in full once, then at 25%.
- Low and medium points are capped at 6 per document; high are never capped. Cross-document findings scale up to 1.5× with corroboration.
- Total ≥ 8 High, ≥ 3 Medium, else Low. **Critical** needs high findings on 3 or more documents. The 0–100 number is anchored to the level.

### Learning from officers
- **Verdicts** on findings and reported misses are copied to `finding_feedback`, scrubbed of names and identifiers; anything touching a protected attribute isn't kept.
- Agents see **counts over other cases** in the last 6 months, never a single verdict: a false alarm only once 2 cases agree. Detection specialists get them appended to each tool result, by check code; the case planner and judge get confirmations and misses only.
- The **classifier** learns from retypes ("officers corrected X to Y in N cases") and the **extractor** from fields officers add or delete, read from `audit_events`, labels only, once 2 cases agree.
- Feedback only informs: floors, citations, `bias.py` and the score are enforced in code. Each finding records which feedback it was shown.

### Checking what models return

Every reply is checked against a contract (`llm_io.validate`, models in `llm_contracts.py`) and comes out `ok`, `degraded` (bad fields dropped) or `failed` (the caller's fallback). A bad reply never crashes a run, and a check that couldn't run never counts as clean.

| Reply unusable | Fallback |
|---|---|
| Classifier | One re-ask, then manual review |
| Extraction | One retry, then the document fails (retryable); stored fields are kept |
| Lead plan / review | Generic briefs / no second look |
| Specialist | Findings unassessed, report uncertain |
| Hypotheses, verdicts, requests | Empty list |
| Summary | A deterministic summary |

Bounds: 24 model calls per document run, 30 per detection, 7 per case analysis; tool time limits of 60 s (120 s for model and registry tools); a refusal fails the step with its own reason.

### Sensibility checks (`app/evals/`)
At the end of each run, code checks every agent's **path** (right tools, in order, within budget) and **output** (fields that fit, floors respected, no advice to approve, no protected attribute). No model call, no table: results go on the run's trace, as chips in the trace view, and to the metric `agent_eval_results_total`. A failure means a design rule was broken; a warning is worth a look. They never change a result, and they don't measure accuracy.

### Agent versions (`app/agent_versions.py`)
Each agent has a fingerprint: a hash of its prompts, model, tools and call budget. Every run's end event carries the fingerprints it used, and `agent_versions` records each with the commit it first appeared in, so the audit trail answers "which version produced this finding?".

---

## 4. Live updates

1. A change to a `documents`, `cases` or `case_analysis_runs` row fires Supabase Realtime; one subscription serves the api process.
2. The api waits 0.5 s to merge a burst, then builds a **case snapshot** (case, documents and fields, detection states, latest analysis, case match), only for cases someone has open.
3. It pushes the snapshot over `/ws/cases/{id}`. One build runs per case at a time; a request mid-build waits for the next one.
4. The browser gets a fresh snapshot on every (re)connect, with backoff up to 30 s.

---

## 5. Document statuses

```
uploaded → queued → processing → extracting → analyzed ──approve──→ approved → detecting → detected
                                                  └──reject──→ rejected
   in flight ──cancel──→ cancelled          anything that goes wrong ──→ failed (retry possible)
```

---

## 6. Where data lives

| Table | Holds |
|---|---|
| `cases` | name, GreenLink ID, stage, checklist settings, the latest additional-documents result |
| `documents` | one row per file: status, type, confidences, file metadata |
| `extracted_fields` | one row per field |
| `langgraph_trace` | each document's run traces; debugging and field reasons only |
| `detection_results` | each document's latest report |
| `findings` | every finding, kept or dismissed, with the agents' decision and the officer's verdict |
| `review_sign_offs`, `case_notes` | reviewed groups; notes and replies |
| `finding_feedback` | scrubbed verdicts, read as counts (`feedback_counts`) |
| `case_analysis_runs` | each run: findings, outlook, summary, risk, adverse media, trace |
| `risk_scores` | one row per completed run |
| `audit_events` | every domain event: who, what, outcome, timing, Claude cost; never deleted |
| `agent_versions` | one row per agent fingerprint |

- Deletes rely on cascades; only `finding_feedback.document_id` is set null. Code removes only stored files and cross-document findings on a deleted document.
- Field writes go only through `replace_extracted_fields`, `add_extracted_field` and `delete_extracted_field`, which refuse once the document left the status the caller read.
- Every table has RLS on with no policies: the backend uses the secret key and the browser never talks to Supabase. `backend/sql/schema.sql` mirrors the live schema by hand.

---

## 7. Configuration

Required: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `ANTHROPIC_API_KEY`, `AUTH_USERS`, `AUTH_SECRET_KEY`.

| Variable | Default | Effect |
|---|---|---|
| `ROLE` | `all` | one role, a comma list, or all |
| `EVENT_TRANSPORT` | `inprocess` | `pubsub` uses Pub/Sub (`PUBSUB_EMULATOR_HOST` for the emulator) |
| `EVENT_DELIVERY` | `pull` | with Pub/Sub: `pull` streams each role's subscription, `none` takes no events (HTTP only) |
| `PULL_MAX_MESSAGES`, `PULL_DRAIN_SECONDS` | 2, 20 | pull: messages at once; grace for runs in flight at shutdown |
| `METRICS_PORT` | 0 | serves `/metrics` on its own port (9100 on GKE) |
| `CORS_IN_APP` | true | false behind Kong |
| `QUEUE_WORKER_CONCURRENCY` | 4 | documents a doc-worker runs at once |
| `DETECTION_CONCURRENCY` | 2 | detection runs at once |
| `CPU_WORKER_CONCURRENCY`, `CPU_WORKER_PROCESSES` | 1, 0 | threads or processes for PDF, OCR and forensic work (PyMuPDF isn't thread-safe; 2 processes on the deployed workers) |
| `DOCUMENT_MAX_MODEL_CALLS`, `DETECTION_MAX_MODEL_CALLS` | 24, 30 | model call budgets |
| `LLM_MAX_RETRIES`, `LLM_TIMEOUT_SECONDS` | 1, 300 | Anthropic client retries and request limit |
| `TOOL_TIMEOUT_SECONDS`, `SLOW_TOOL_TIMEOUT_SECONDS`, `CPU_QUEUE_TIMEOUT_SECONDS` | 60, 120, 300 | tool limits, and the longest wait for a CPU worker |
| `CASE_ANALYSIS_ENABLED`, `CASE_ANALYSIS_AUTO_RUNS_PER_HOUR`, `CASE_ANALYSIS_TIMEOUT_SECONDS` | true, 4, 900 | kill switch, automatic-run cap, when a run reads as interrupted |
| `CASE_SPEND_CAP_USD` | 5 | Claude spend per case past which no detection or analysis starts (0 = off) |
| `REQUIRE_COMPLETE_CHECKLIST` | false | new cases need every required document before analysis (on in production) |
| `GUARD_BLOCK_INJECTION` | true | a document worded as instructions to the AI fails at ingest |
| `SWEEPER_ENABLED`, `STUCK_WAITING_SECONDS`, `STUCK_RUNNING_SECONDS`, `RECOVERY_MAX_ATTEMPTS` | false, 300, 600, 3 | the stuck-work sweeper (on in the cloud) and its limits |
| `LANGGRAPH_SONNET_MODEL`, `LANGGRAPH_HAIKU_MODEL` | `claude-sonnet-5-5`, `claude-haiku-5-5` | model overrides; effort is set in code |
| `AUTH_COOKIE_SECURE` | true | the cookie's Secure flag |
| `DATA_GOV_SG_API_KEY`, `ONEMAP_API_TOKEN`, `URA_API_KEY` | — | registry keys; without them anonymous limits apply, URA is skipped |
| `LAND_USE_RUNTIME_REBUILD` | true | whether a server may build the zoning index (the image sets false) |
| `OTEL_ENABLED`, `OTEL_TRACES_SAMPLE_RATIO` | false, 1.0 | OpenTelemetry tracing (on in the cloud) |

---

## 8. Observability, cost and stuck work

![Observability](docs/architecture/png/observability.png)

**Cost logs.** Every request, snapshot and background job logs one `perf` line (`query_stats.py`):

```
detection doc=a25f9fc4 -> 12 supabase (...) | 11 claude (26601 in / 3008 out tokens; cache read 0 / write 0), 43813ms total
```

**Metrics.** `GET /metrics` on every role: request rates and latencies, events, stage durations, Claude calls, tokens, cost and latency per agent, cost per unit of work, tool outcomes. Labels never carry ids. Grafana has five dashboards (Overview, Services, Pipeline, Agents, Cost), built by `deploy/grafana/build_dashboards.py`.

**Traces.** OpenTelemetry spans go to OTLP, Cloud Trace or the console; each Pub/Sub message carries `traceparent`, so one upload is one trace across services. The same spans, with each Claude call's tokens, cost and reasoning summary, are saved on the run's own trace and drawn in the app's **Agent trace** view.

**Stuck work** (`sweeper.py`).

![Stuck work recovery](docs/architecture/png/stuck-work.png)

- Cloud Scheduler publishes `sweep.requested` every 5 minutes; audit-metrics runs the sweeper.
- Stuck means uploaded or queued over 5 minutes (event lost), processing or detecting over 10 (run died), a case analysis running over 15.
- The sweeper asks the owning worker to recover (`recovery.requested`); it resets the status and reruns, up to 3 times, then fails it and alerts. A stuck case analysis is marked failed, never rerun: its Claude calls are the officer's call.
- Cancels across instances: a run checks every 5 s. An approval whose event can't be published is undone.
- Locally: `python -m app.sweeper --once --case <id>`.

---

## 9. The cloud

GCP project `fyp-six-sevens`, `asia-southeast1`, GKE Autopilot at `sixsevens.me`. One GCP project and one Supabase project shared by local runs and the cloud. Set-up, problems, maintenance and adding a service: the handover guide (`docs/Six_Sevens_Go-Live_Handover_Guide.docx`, sections 5–7); day-to-day commands: `deploy/terraform/README.md`.

![GCP infrastructure](docs/architecture/png/gcp-infrastructure.png)

- **Roles:** one image per role; sizes in `deploy/terraform/roles.json`, read by Terraform and the Helm chart. Plus Kong, the frontend and Grafana.
- **Events:** one topic, `domain-events`, with a dead-letter topic; each role pulls its own filtered subscription (`backend/app/events/types.py`). At-least-once delivery, idempotent handlers, one writer per state change.
- **Kong** is the only entry point: rate limits on login, uploads and officer actions, and a gateway key api and audit-metrics require. Workers take no inbound calls.
- **Security:** a service account per role (Workload Identity, no keys), each secret readable only by the roles that use it, keyless GitHub sign-in, non-root containers (except the frontend's nginx).
- **Observability:** Managed Prometheus, Grafana, Cloud Trace, uptime checks from 3 regions, two SLOs (API availability 99%, detection within 180 s 95%) with burn-rate alerts, and alerts for dead letters, API 5xx over 5%, daily Claude spend and recovery given up.

### The GKE design

| Concern | Choice | Why |
|---|---|---|
| Cluster | Autopilot, regional, one cluster | No nodes to manage; the control plane survives a zone loss |
| Namespaces | One per role, plus `gateway`, `frontend`, `observability` | A boundary each; dashboards key on `namespace` |
| Front door | `sixsevens.me`, `api.`, `grafana.` on one global load balancer (Gateway API), managed certificate | One front door |
| Edge | Cloud Armor (OWASP rules, per-address limits) before Kong | Attacks stopped at the edge |
| Events | Pull subscriptions | No time limit on a run |
| Scaling | KEDA on undelivered messages, workers up to 2; the minimum per role is in `roles.json` (0 lets idle workers cost nothing; 2–4 min to start) | Pay for work, not for waiting |
| Egress | Cloud NAT on one static IP | Private nodes reach Supabase and Anthropic from one address a bank can allow-list |
| Secrets | Secret Manager, mounted as files | No secrets in Helm values |
| Images | Artifact Registry; Trivy scan (our images block); cosign signature, SBOM and SLSA provenance; Binary Authorization admits only attested images | Only our software runs, with a parts list |
| Releases | Cloud Deploy renders the chart by digest, checks the live site, rolls back in one step | Every change recorded and reversible |
| GitOps | Argo CD (`deploy/argocd/`) watches `main` and shows drift; it doesn't release. CI commits each release's image digests, so git holds what runs | Git is the record of what runs |
| Backups | The cluster holds no state; Supabase's backups matter | No cluster backup tool |
| Environments | dev (laptop, compose or kind) and prod | No staging (decided) |

**Not used, on purpose:** Cloud SQL, Firestore, Cloud Storage, Memorystore (Supabase, no Redis); a service mesh (network policies suffice); Velero (no state); Falco (needs privileged pods).

**The Helm chart** (`deploy/helm/six-sevens`): per-role values generated from `roles.json`. Default-deny network policies per namespace; egress only to DNS, Supabase, Anthropic, Pub/Sub and the registries. Pods are non-root with a read-only root and CPU and memory limits. KEDA is installed once per cluster, not by the chart.

### Releases on GKE

![CI and deploy](docs/architecture/png/ci-and-deploy.png)

A green push to `main` builds, scans, signs and releases every image (`deploy.yml`). Cloud Deploy waits for the live site and Grafana, runs the checks through Kong, and rolls back a failed rollout. Then CI commits the release's values (`values-gitops.yaml`, `values-images.yaml`) with `[skip ci]`, and the rendered release carries Argo CD's tracking annotation, so Argo CD shows *Synced*. The build cache is GitHub's Actions cache (reads and writes give up after 2 minutes; the build step stops at 20).

### Why GKE

![One chart, any Kubernetes](docs/architecture/png/one-chart-any-kubernetes.png)

Load didn't force it (a detection run's p95 is about 108 s); it is what a bank would run:

| We chose | Instead of | Because | Expectation it meets |
|---|---|---|---|
| GKE Autopilot + one Helm chart | Cloud Run | GLDB can run the same chart on its own Kubernetes, on-premises or any cloud; no nodes to patch | MAS outsourcing (exit, portability) |
| Pub/Sub pull subscriptions | HTTP calls between services | No time limit on a run; a crashed worker's work is redelivered | TRM availability |
| KEDA on queue backlog | CPU autoscaling | Workers wait on Claude, not CPU; what is waiting is the real signal | TRM capacity |
| Load balancer + Cloud Armor + Kong | Public service URLs | Attacks stop at the edge; nothing reaches a service directly | TRM access control; OWASP |
| Default-deny network policies | An open pod network, a service mesh | A hijacked part can't reach the others | TRM segmentation |
| Workload Identity, Secret Manager | JSON keys, env files | No keys to leak; each secret read only by its role, in one audited place | TRM least privilege; PDPA |
| Cloud NAT, static IP | Ephemeral node addresses | One egress address to allow-list | TRM network security |
| Trivy, cosign, SBOM, Binary Authorization | Trusting the registry | The cluster runs only images CI scanned and signed | Supply chain; OWASP A08 |
| Cloud Deploy + Argo CD (watch only) | `kubectl apply` from CI | Every release recorded, checked live, one step to roll back; git shows what runs | TRM change management |
| Supabase, outside the cluster | Postgres in the cluster | Pods are disposable; backups and restore don't depend on GKE | TRM recovery (RTO 1 hour) |
| Regional cluster in Singapore | One zone, a US region | Survives a zone outage; data at rest stays in Singapore | TRM; PDPA |
| Bounded agents, checked by code | One free-form agent | The model proposes, code verifies every claim, the score is computed | MAS FEAT (fairness, accountability) |
| Sensibility checks | Trusting agent output | Agents going off track are seen | MAS FEAT (monitoring) |

GLDB's platform is unknown, so GKE stands in for the bank's own Kubernetes: the chart is what its platform team would install, with no code changes. No staging (a second project from the same Terraform, 3–5 days, if needed); no release approval step (every release is one step to roll back).

### Measured

![Resilience, tested](docs/architecture/png/resilience-tested.png)

- **Load test** (`deploy/loadtest/`, Claude replaced by waits, Supabase in memory, costs nothing): 10 officers uploading 30 documents in one minute all finished within 11 minutes, no failures, every request under 0.1 s. Detection is the queue: one worker clears about 3 documents a minute, so KEDA adds a second.
- **Failure tests** (production, synthetic cases):

  | Failure | Result | Recovered in |
  |---|---|---|
  | Detection pod killed | Run resumed and finished | 15 min |
  | 10 documents at once | Scaled to 2 pods, then back to 1 | 2nd pod at ~3 min |
  | Audit service down 5 min | No events lost | 1 min |
  | Malformed message | Dead-lettered, alert emailed | 9 min |
  | Lost event | Sweeper reprocessed it | 5 min |

- **Disaster recovery** (`backend/scripts/dr_drill.py`): dumps Supabase, restores into a throwaway Postgres, compares row counts. RTO 1 hour; RPO is Supabase's backups. Drill 2026-11-17: 13 tables, 985 rows, back in 10.4 s.
- **Cost:** about S$21 a day with every worker running (GKE S$13, networking S$3, Artifact Registry S$2, Monitoring S$2); about S$13 with workers scaling from zero. Claude is per case on top, capped by `CASE_SPEND_CAP_USD`. Billing rows carry the namespace, so Grafana shows cloud and Claude cost per case.
- **Time per case** (the KPI): the union of the case's run intervals (`cases.processing_ms`); officer and queue waits don't count.

**Risks:** a lost publish after a database write (the sweeper recovers it); Realtime untested under load; Kong is the single entry point (a wrong CORS rule breaks the frontend); one environment (the post-deploy check, rollback and kind test are the safety net); local and cloud share Supabase; Claude calls leave Singapore.

---

## 10. How it's tested

- **Backend** (`backend/tests/`, pytest, about 3,980 tests): one file per check module; `tests/conftest.py` blocks real Supabase and Claude. Coverage below 85% fails CI.
- **Regression suites** (`test_regression_*.py`) test code, not AI accuracy: Claude is scripted and fixtures are regenerated from code, so they catch changes, not mistakes.
- **Playwright** (`frontend/e2e/`) against a mocked backend; rules both sides need (approval) come from one shared fixture. **Vitest** for frontend logic.
- **Guards:** every non-public route must answer 401 without a login; every backend route is mocked for Playwright or listed as not mocked.
- **Helm** on kind in CI (`helm.yml`): must-pass and must-block calls through the network policies, one pulled event per worker, no Claude or Google credentials.
- **Security:** Checkov, pip-audit, npm audit, gitleaks and CodeQL on every push; Snyk on lock-file changes (blocks on high); Trivy on every image.
- A known bug is pinned with `xfail(strict=True)` (`it.fails`, `test.fail()`).
- **Synthetic fraud data** (`app/injection/`) injects layout, font, text and metadata defects; mounted only locally. All test documents are synthetic: real fraud may look different.

---

## 11. Known rough edges

- Without `exiftool` on the machine, the metadata checks report "could not run" (the summary says so).
- No checkpointing, by choice: a crashed run reruns from the start.
- "Run again" on unchanged documents spends the tokens again.
- On-demand single checks run in the api process; there's no shared Anthropic rate budget across instances.
- Misses are under-measured: officers mostly confirm or dismiss what was flagged. With no golden set, a prompt change can't be replayed on fixed cases.

---

## 12. Where to start reading

| To understand… | Read |
|---|---|
| Startup, roles, auth | `backend/app/main.py`, `auth.py`, `config.py` |
| Events | `events/` (`types.py`, `bus.py`, `pull.py`) |
| Upload and documents | `routers/upload.py`, `workers/documents.py`, `langgraph/pipeline.py`, `classify_graph.py`, `extract_graph.py` |
| Detection | `document_service.py` (`approve`), `workers/detection.py`, `langgraph/detection/graph.py`, `specialists.py`, `tools.py`, `fraud_detection/` |
| Findings | `findings_repository.py`, `finding_keys.py` |
| Case analysis | `case_pipeline/service.py`, `cross_document/deterministic.py`, `agents.py`, `verify.py`, `bias.py`, `risk/case_risk.py`, `adverse_media.py` |
| Learning from officers | `feedback_repository.py`, `corrections_repository.py` |
| Live updates | `realtime_listener.py`, `case_broadcaster.py`, `routers/ws.py` |
| Model replies | `llm_io.py`, `llm_contracts.py` |
| Cost and metrics | `query_stats.py`, `metrics.py`, `audit.py` |
