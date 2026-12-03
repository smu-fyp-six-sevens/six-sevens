# Terraform: the cloud (GKE)

Project `fyp-six-sevens`, `asia-southeast1`. Terraform makes the cloud pieces; the Helm chart (`deploy/helm`) makes everything inside the cluster. Set-up from scratch, problems and their fixes, adding a service and maintenance: `docs/Six_Sevens_Go-Live_Handover_Guide.docx` (sections 5–7). Design: `HOW_IT_WORKS.md` §9. Commands are for cmd, from the repository root.

**Shut down on 3 Dec 2026:** the project was deleted, the billing account closed and the repository variable `GKE_ENABLED` set to false. Nothing below is running. To rebuild, follow the handover guide's set-up with a **new project ID** (a deleted ID can't be reused): set `project_id` in `terraform.tfvars`, create the state bucket, `terraform apply`, update the repository variables `GCP_PROJECT_ID`, `GCP_WIF_PROVIDER` and `GCP_DEPLOYER_SA`, re-add the secrets `SNYK_TOKEN` and `DATA_GOV_SG_API_KEY`, then set `GKE_ENABLED` to true.

`terraform apply` is manual and comes **before** a push that needs it.

| File | What |
|---|---|
| `main.tf`, `roles.json` | APIs, Artifact Registry (3 newest versions kept); the role table (sizes, scaling, secrets, env) |
| `iam.tf`, `workload_identity.tf`, `github.tf` | An account per role, who reads which secret, keyless GitHub sign-in |
| `pubsub.tf` | `domain-events`, dead letters, a pull subscription per role, the sweeper's schedule |
| `gke.tf`, `network.tf`, `edge.tf` | The cluster, Cloud NAT, DNS, certificate, load balancer, Cloud Armor |
| `supply_chain.tf` | Signing key, Binary Authorization, Cloud Deploy |
| `monitoring.tf`, `slo.tf`, `observability.tf`, `billing.tf` | Alerts, uptime checks, SLOs, Grafana's access, the billing view |

## Day to day

- **Grafana:** `https://grafana.sixsevens.me`, user `admin`, password `terraform output -raw grafana_admin_password` (from `deploy\terraform`).
- **Argo CD:** `kubectl -n argocd port-forward svc/argocd-server 8080:80`, then http://localhost:8080 as `admin`; password: `kubectl -n argocd get secret argocd-initial-admin-secret -o go-template="{{.data.password | base64decode}}"`. After a change to `deploy/argocd/values.yaml`: `helm upgrade argocd argo/argo-cd --version 7.9.1 -n argocd -f deploy/argocd/values.yaml`.
- **Cloud cost by day:** `bq query --use_legacy_sql=false --project_id=fyp-six-sevens "SELECT DATE(time) AS day, ROUND(SUM(net_cost),2) AS billed FROM billing_export.costs WHERE time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY) GROUP BY day ORDER BY day"` (a few hours behind). Credits left: Billing → Credits.
- **Claude cost:** the case's Claude Cost tab.

## Failure tests

On production, synthetic documents, one at a time (about $1–2 of Claude in all):

1. Approve a document; while detection runs: `kubectl -n detection-worker delete pod -l app.kubernetes.io/name=detection-worker --grace-period=0 --force`. It still finishes.
2. Approve 10 documents together: `kubectl -n detection-worker get pods -w` shows a second pod, then 1 again.
3. `kubectl -n audit-metrics annotate scaledobject/audit-metrics autoscaling.keda.sh/paused-replicas=0 --overwrite`, act in the app for 5 minutes, then `paused-replicas-`. Nothing is missing from the audit trail.
4. `gcloud pubsub topics publish domain-events --message="not an event" --attribute=type=document.approved`: dead-lettered after 5 tries, alert emailed.
5. In Supabase, on a document waiting for approval: `update documents set status = 'queued', queued_at = now(), processing_started_at = null where id = '<id>';`. The sweeper reprocesses it within about 10 minutes.

## Cost and shutting down

About S$20–21 a day with everything on and every worker at 1; each push about S$1–2 more. Container Scanning stays disabled (Trivy scans in the deploy).

**Shutting down:**
- **To pause:** set `GKE_ENABLED` to false, then `gke_enabled = false` in `terraform.tfvars` and `terraform apply`. The KMS key ring stays, since key rings can't be deleted.
- **To remove everything:** run `gcloud projects delete <project-id>`. The billing budget belongs to the billing account, so delete it separately (`gcloud billing budgets delete`).
