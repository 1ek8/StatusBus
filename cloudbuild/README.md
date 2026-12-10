# Cloud Build — CI/CD

Two GitHub triggers build and deploy the edge on pushes to `main`:

| Trigger | Build config | Included paths |
| --- | --- | --- |
| `statusbus-api-deploy` | `cloudbuild/statusbus-api.yaml` | `apps/api/**`, `packages/**`, `cloudbuild/statusbus-api.yaml` |
| `statusbus-fe-deploy` | `cloudbuild/statusbus-fe.yaml` | `apps/fe/**`, `packages/**`, `cloudbuild/statusbus-fe.yaml` |

Both run in `asia-south1` and deploy the corresponding Cloud Run service.

## One-time setup (new GCP project)

1. Create a 2nd-gen GitHub connection. Either run the interactive OAuth flow:

   ```bash
   gcloud builds connections create github statusbus-github \
       --region=asia-south1 --project=statusbus-prod-1ek8
   ```

   or, if you already have an authorizer token secret and the GitHub App
   installation ID (as used during the 2026-12 migration):

   ```bash
   gcloud builds connections create github statusbus-github \
       --region=asia-south1 --project=statusbus-prod-1ek8 \
       --authorizer-token-secret-version=projects/statusbus-prod-1ek8/secrets/statusbus-github-oauth/versions/latest \
       --app-installation-id=<installation-id>
   ```

2. Link the repository (use the current owner path — the repo moved to
   `1ek8/StatusBus`, and the app must be installed on that account):

   ```bash
   gcloud builds repositories create statusbus-repo \
       --connection=statusbus-github \
       --remote-uri=https://github.com/1ek8/StatusBus.git \
       --region=asia-south1 --project=statusbus-prod-1ek8
   ```

3. Create the triggers:

   ```bash
   ./cloudbuild/setup-triggers.sh
   ```

## Notes

- **Service account is required.** In this project the Cloud Build API rejects
  trigger creation without an explicit `--service-account`; the setup script
  resolves the default compute SA from the project number.
- **Path filters.** Docs/infra-only pushes do not rebuild the API/FE. Worker
  image changes (`apps/producer`, `apps/consumer`) are *not* covered by these
  triggers — build with `cloudbuild/statusbus-workers.yaml` and roll the
  deployments on the cluster manually.
- **Manual run** of a trigger:

  ```bash
  gcloud builds triggers run statusbus-api-deploy \
      --region=asia-south1 --branch=main
  ```

- **Regional scope.** These are regional triggers; use
  `gcloud builds triggers list --region=asia-south1` (the global default won't
  show them).
