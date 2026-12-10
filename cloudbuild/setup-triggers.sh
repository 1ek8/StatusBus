#!/usr/bin/env bash
# Create/refresh the Cloud Build GitHub triggers for the live StatusBus project.
#
# Prereqs (one-time, documented in cloudbuild/README.md):
#   - a 2nd-gen GitHub connection (statusbus-github) in the region
#   - the StatusBus repository linked to that connection (statusbus-repo)
#
# The triggers use the project's default compute service account. Cloud Build in
# this project rejects trigger creation without an explicit --service-account, so
# the SA is resolved from the project number below.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-statusbus-prod-1ek8}"
REGION="${REGION:-asia-south1}"
CONNECTION="${CONNECTION:-statusbus-github}"
REPOSITORY="${REPOSITORY:-statusbus-repo}"

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
SERVICE_ACCOUNT="projects/$PROJECT_ID/serviceAccounts/$PROJECT_NUMBER-compute@developer.gserviceaccount.com"
REPO_RESOURCE="projects/$PROJECT_ID/locations/$REGION/connections/$CONNECTION/repositories/$REPOSITORY"

log() { echo "[triggers] $*"; }

create_trigger() { # $1=name $2=build config $3=included globs $4=description
    local name="$1" config="$2" files="$3" desc="$4"
    if gcloud builds triggers describe "$name" --region="$REGION" --project="$PROJECT_ID" >/dev/null 2>&1; then
        log "$name already exists — skipping"
        return 0
    fi
    log "creating $name"
    gcloud builds triggers create github \
        --name="$name" \
        --region="$REGION" \
        --project="$PROJECT_ID" \
        --service-account="$SERVICE_ACCOUNT" \
        --repository="$REPO_RESOURCE" \
        --branch-pattern='^main$' \
        --build-config="$config" \
        --included-files="$files" \
        --description="$desc"
}

create_trigger \
    statusbus-api-deploy \
    cloudbuild/statusbus-api.yaml \
    'apps/api/**,packages/**,cloudbuild/statusbus-api.yaml' \
    'Build and deploy the StatusBus API on main'

create_trigger \
    statusbus-fe-deploy \
    cloudbuild/statusbus-fe.yaml \
    'apps/fe/**,packages/**,cloudbuild/statusbus-fe.yaml' \
    'Build and deploy the StatusBus frontend on main'

log "current triggers:"
gcloud builds triggers list --region="$REGION" --project="$PROJECT_ID" \
    --format='table(name,filename,disabled)'
