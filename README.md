<h1 align="center">🔍 Six Sevens: Agentic Fraud Detection for Loan Documents</h1>

<p align="center">
  <strong>🏆 Winner, Dell Technologies Academy Cloud Native Experience Award (2 Dec 2026)</strong>
</p>

<p align="center">
  <strong>Automates the forgery check in Green Link Digital Bank's corporate loan workflow, so officers review flagged evidence instead of checking every page by hand.</strong>
</p>

---

## 📖 Overview

Officers upload a company's loan documents. The system reads, classifies and extracts each one, and the officer approves it. A team of AI agents then examines every approved document for forgery. Once the whole case is in, the system compares the documents against each other, checks public registries and adverse media, and gives the case a risk score that code, not a model, computes. The officer stays in charge at every step and sees each result live.

Built for SMU IS484 with **Green Link Digital Bank (GLDB)**. Credit scoring and loan offers are out of scope, and all data is synthetic.

> Production (`sixsevens.me`, GKE Autopilot) was shut down after the award. Terraform and the handover guide rebuild it.

## ⚙️ Key Features

- **Document agents:** read each upload (PDF text or OCR), classify it into one of 12 document types, and extract its fields for the officer to review.
- **Forgery detection:** a lead agent and three specialists (Layout & Rendering, Content Validation, Digital Authenticity) each choose their own forensic checks: fonts, layout, images, metadata, arithmetic and government registries.
- **Case analysis:** deterministic cross-document comparisons, then a bounded agent that tests deeper contradictions. Code verifies every verdict the agent gives.
- **Deterministic risk score:** computed by code from the findings, so the same evidence always gives the same score.
- **Officer-led workflow:** nothing is scanned before the officer approves it, approved documents are locked, and every action is recorded in an audit trail.
- **No bias by design:** protected attributes never reach a model.
- **Live updates:** statuses and results stream to the browser as they change.
- **Cost per case:** every Claude call is priced and recorded, so each case shows what it cost.

## ☁️ Cloud Architecture (GCP)

<p align="center">
  <img src="docs/architecture/png/gcp-infrastructure.png" alt="GCP infrastructure" width="700" />
</p>

## 🏗️ System Architecture

<p align="center">
  <img src="docs/architecture/png/system-architecture.png" alt="System architecture" />
</p>

## 🧩 Services

One FastAPI codebase runs as five roles. They talk only through one Pub/Sub topic (`domain-events`) and Supabase; workers pull their own subscription and take no inbound calls.

| Role | Responsibility |
| :--- | :--- |
| **api** | The officer-facing API and WebSocket, behind Kong |
| **doc-worker** | Reads, classifies and extracts each uploaded document |
| **detection-worker** | Runs the forgery-detection agents on approved documents |
| **case-worker** | Cross-document analysis, risk score, evidence requests, adverse media and summary |
| **audit-metrics** | The audit trail, metrics and the sweeper that recovers stuck work |

Workers scale with the number of messages waiting (KEDA), not CPU, because they spend most of their time waiting on Claude.

## 👨‍💻 Tech Stack

<p align="center">
  <img src="docs/architecture/png/Tech-stack.png" alt="Tech stack" width="700" />
</p>

### Frontend
- [React](https://react.dev) + [TypeScript](https://www.typescriptlang.org), [Vite](https://vite.dev), [Tailwind CSS](https://tailwindcss.com)

### API & Gateway
- [FastAPI](https://fastapi.tiangolo.com), [Kong Gateway](https://konghq.com/products/kong-gateway), [Google Cloud Armor](https://cloud.google.com/security/products/armor)

### Intelligence & Agents
- [Claude](https://www.anthropic.com/claude) (Sonnet and Haiku), [LangGraph](https://www.langchain.com/langgraph)
- [PyMuPDF](https://pymupdf.readthedocs.io), [RapidOCR](https://github.com/RapidAI/RapidOCR), [ExifTool](https://exiftool.org)

### Data
- [Supabase](https://supabase.com): Postgres, a private document bucket and Realtime

### Infrastructure & DevOps
- [Google Kubernetes Engine (Autopilot)](https://cloud.google.com/kubernetes-engine), [Pub/Sub](https://cloud.google.com/pubsub), [KEDA](https://keda.sh), [Helm](https://helm.sh), [Terraform](https://developer.hashicorp.com/terraform)
- [GitHub Actions](https://github.com/features/actions), [Cloud Deploy](https://cloud.google.com/deploy), [Argo CD](https://argo-cd.readthedocs.io), [Binary Authorization](https://cloud.google.com/binary-authorization), [Trivy](https://trivy.dev)
- [Prometheus](https://prometheus.io), [Grafana](https://grafana.com), [OpenTelemetry](https://opentelemetry.io)

## 📂 Repository Layout

| Where | What |
| :--- | :--- |
| `backend/` | FastAPI; LangGraph pipelines (`app/langgraph/`), case analysis and scoring (`app/case_pipeline/`), Supabase, Claude |
| `frontend/` | React + TypeScript (Vite); live updates over a WebSocket |
| `deploy/` | Terraform, Helm chart, Kong, Grafana, Argo CD, compose, load test |
| `docs/` | The go-live handover guide, architecture diagrams, regression reports |

How it all works: [`HOW_IT_WORKS.md`](HOW_IT_WORKS.md). Running it in the cloud: the handover guide (`docs/Six_Sevens_Go-Live_Handover_Guide.docx`) and [`deploy/terraform/README.md`](deploy/terraform/README.md).

## 🚀 Getting Started

### Prerequisites

- Python 3.11+ (CI uses 3.13)
- Node.js 22
- `exiftool` on the `PATH`

### Run locally

```bash
# backend/
pip install -r requirements-dev.lock
pip install --no-deps -e .
uvicorn app.main:app --reload --reload-dir app    # http://localhost:8000, docs at /docs

# frontend/
npm ci
npm run dev
```

One process runs every role with in-memory events; settings are in `HOW_IT_WORKS.md` §7.

**Compose (optional):** `docker compose up --build` from the root (Pub/Sub emulator, Kong on :8000, every role); add `--profile frontend` for nginx on :5173. Stop uvicorn first.

**Dependencies:** edit `requirements.txt`, then regenerate both locks (from `backend/`, with `pip install uv`) and run the tests. `--upgrade-package <name>` takes a newer release.

```bash
uv pip compile requirements.txt --universal --python-version 3.12 -o requirements.lock
uv pip compile pyproject.toml --extra dev -c requirements.lock --universal --python-version 3.12 -o requirements-dev.lock
```

### Database

Supabase. `backend/sql/schema.sql` mirrors the live schema by hand; a change comes as a dated SQL file in `backend/sql/`. The backend uses only `SUPABASE_SECRET_KEY`, every table has RLS with no policies, and deletes rely on cascades.

### Tests

- **Backend** (`backend/`): `pytest`, or by sprint `pytest -m sprint1` … `sprint5`. `tests/conftest.py` blocks real Supabase and Claude.
- **Frontend** (`frontend/`): `npm run lint`, `npm run build`, `npm run test:e2e` (Playwright, mocked backend).

## 🔁 CI and Deploy

All three workflows run **manually only** since the shutdown: Actions → the workflow → Run workflow. Restore their `push` and `pull_request` triggers to bring back automatic runs.

- **`ci-cd.yml`**: ruff, pyright, `openapi.json` check, pytest with coverage; lint, `api.gen.ts` check, types, build, Playwright; Checkov, pip-audit, `npm audit`, Terraform checks. Snyk runs on lock-file changes and blocks on a high finding.
- **`deploy.yml`**: builds, scans and signs one image per service, and with `GKE_ENABLED=true` releases the Helm chart to GKE Autopilot through Cloud Deploy, which checks the live site and rolls back a failed rollout. Signs in by Workload Identity Federation; the only repo secrets are `DATA_GOV_SG_API_KEY` and `SNYK_TOKEN`.
- **`helm.yml`**: lint, render and Checkov on the chart; then the chart on kind with must-pass and must-block calls.

Terraform (`deploy/terraform`) creates the cluster, Pub/Sub, secrets and identities; run `terraform apply` before a push that needs it.

## 🗳️ Acknowledgement

Developed by **Six Sevens**, SMU IS484 Project Experience, in collaboration with **Green Link Digital Bank**, 2026.
