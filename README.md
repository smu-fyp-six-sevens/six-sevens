# six-sevens

Agentic fraud detection for corporate loan documents: SMU IS484 Final Year Project with Green Link Digital Bank (GLDB). Officers upload a case's documents; the system classifies and extracts each one, runs a detection agent on those the officer approves, then analyses and scores the whole case. Credit scoring and offers are out of scope.

🏆 **Winner of the Dell Cloud Native award** (2 Dec 2026).

Production (`sixsevens.me`, GKE Autopilot) was shut down after the award; Terraform and the handover guide rebuild it.

![System architecture](docs/architecture/png/system-architecture.png)

| Where | What |
|---|---|
| `backend/` | FastAPI; LangGraph pipelines (`app/langgraph/`), case analysis and scoring (`app/case_pipeline/`), Supabase, Claude |
| `frontend/` | React + TypeScript (Vite); live updates over a WebSocket |
| `deploy/` | Terraform, Helm chart, Kong, Grafana, Argo CD, compose, load test |
| `docs/` | The go-live handover guide (set-up, problems, maintenance, adding a service), architecture diagrams, regression reports |

How it all works: [`HOW_IT_WORKS.md`](HOW_IT_WORKS.md). Running it in the cloud: the handover guide (`docs/Six_Sevens_Go-Live_Handover_Guide.docx`) and [`deploy/terraform/README.md`](deploy/terraform/README.md).

## Run locally

Needs Python 3.11+ (CI uses 3.13), Node.js 22, and `exiftool` on the `PATH`.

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

**Dependencies:** edit `requirements.txt`, then regenerate both locks (from `backend/`, with `pip install uv`) and run the tests. `--upgrade-package <name>` takes a newer release.

```bash
uv pip compile requirements.txt --universal --python-version 3.12 -o requirements.lock
uv pip compile pyproject.toml --extra dev -c requirements.lock --universal --python-version 3.12 -o requirements-dev.lock
```

**Compose (optional):** `docker compose up --build` from the root (Pub/Sub emulator, Kong on :8000, every role); add `--profile frontend` for nginx on :5173. Stop uvicorn first.

## Database

Supabase. `backend/sql/schema.sql` mirrors the live schema by hand; a change comes as a dated SQL file in `backend/sql/`. The backend uses only `SUPABASE_SECRET_KEY`, every table has RLS with no policies, and deletes rely on cascades.

## Tests

- Backend (`backend/`): `pytest`, or by sprint `pytest -m sprint1` … `sprint5`. `tests/conftest.py` blocks real Supabase and Claude.
- Frontend (`frontend/`): `npm run lint`, `npm run build`, `npm run test:e2e` (Playwright, mocked backend).

## CI and deploy

- **`ci-cd.yml`** (PRs and pushes to `main`): ruff, pyright, `openapi.json` check, pytest with coverage; lint, `api.gen.ts` check, types, build, Playwright; Checkov, pip-audit, `npm audit`, Terraform checks. Snyk runs on lock-file changes and blocks on a high finding.
- **`deploy.yml`**: builds, scans and signs one image per service, and with `GKE_ENABLED=true` releases the Helm chart to GKE Autopilot (`sixsevens.me`) through Cloud Deploy, which checks the live site and rolls back a failed rollout. Signs in by Workload Identity Federation; the only repo secrets are `DATA_GOV_SG_API_KEY` and `SNYK_TOKEN`.
- **`helm.yml`** (chart, roles, Kong, event code or Dockerfile changes): lint, render and Checkov on the chart; then the chart on kind with must-pass and must-block calls.

Terraform (`deploy/terraform`) creates the cluster, Pub/Sub, secrets and identities; run `terraform apply` before a push that needs it.
