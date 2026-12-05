#!/usr/bin/env bash
# StatusBus — pause the worker compute to save GCP credits.
#
# Idempotent. Scales the worker + US-consumer MIGs to zero (their instances are
# disposable by design) and STOPS — never deletes — the on-demand control
# plane, whose persistent boot disk holds etcd + the cluster CA and survives
# the stop. On resume, pause.sh's counterpart `resume.sh` starts the control
# plane (bootstrap skips init and only refreshes the join token) and scales the
# MIGs back up from the pinned templates.
#
# Left running: Cloud Run api/fe (scale-to-zero), Cloud SQL (the instance stays
# up and keeps billing), Upstash (idle). The public UI stays reachable with frozen data.
#
# Usage:   ./pause.sh [--verify]
#   --verify  run health checks first; abort WITHOUT pausing if unhealthy.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="variables.env"
[ -f "$HERE/$SRC" ] || SRC="variables.env.example"
# shellcheck source=/dev/null
. "$HERE/$SRC"

SSH_KEY="${SSH_KEY:-$([ -f "$HOME/.ssh/k8s-iap" ] && echo "$HOME/.ssh/k8s-iap" || echo /tmp/sbk8s/k8s-key)}"
CONTROL_NAME="k8s-control-plane"
WORKERS_MIG="k8s-workers"
US_MIG="us-consumers"

VERIFY=0
for arg in "$@"; do
    case "$arg" in
        --verify) VERIFY=1 ;;
        *) echo "usage: $0 [--verify]" >&2; exit 2 ;;
    esac
done

log() { echo "[pause] $(date -u +%H:%M:%S) $*"; }
fail() { echo "[pause] ERROR: $*" >&2; exit 1; }

# kubectl on the control plane via IAP SSH (quiet-passes gcloud's per-call noise).
k8s() {
    gcloud compute ssh "ubuntu@$CONTROL_NAME" --zone="$CLUSTER_ZONE" \
        --ssh-key-file="$SSH_KEY" --tunnel-through-iap \
        --command="sudo KUBECONFIG=/etc/kubernetes/admin.conf kubectl $*" \
        </dev/null 2>&1 | grep -vE "WARNING:|NumPy|cloud.google.com/iap"
    return "${PIPESTATUS[0]}"
}

instance_state() { # $1=vm $2=zone
    gcloud compute instances describe "$1" --zone="$2" --project="$PROJECT_ID" \
        --format="value(status)" 2>/dev/null || true
}

# Latest tick per region, DB-agnostic. Prefers the internal API (works with the
# Cloud SQL socket URL used by Cloud Run), falls back to psql for a TCP URL.
tick_json() {
    local key
    key="$(gcloud secrets versions access latest --secret=statusbus-internal-key --project="$PROJECT_ID" 2>/dev/null || true)"
    [ -n "$key" ] || return 1
    command -v curl >/dev/null 2>&1 || return 1
    curl -sf -m 15 -H "x-internal-key: $key" "${API_URL%/}/monitoring/tick-health" 2>/dev/null
}

tick_table() {
    local json
    json="$(tick_json || true)"
    if [ -n "$json" ] && command -v python3 >/dev/null 2>&1; then
        printf '%s' "$json" | python3 -c 'import sys,json
d=json.load(sys.stdin)
for r in d.get("regions", []):
    ts=(r.get("lastTick") or "no ticks")
    if ts != "no ticks":
        ts=ts.replace("T"," ").replace("Z","")[:19]
    print(str(r.get("region_id"))+" | "+str(r.get("ticks"))+" | "+ts)' 2>/dev/null && return 0
    fi
    command -v psql >/dev/null 2>&1 || return 1
    local db
    db="$(gcloud secrets versions access latest --secret=statusbus-db-url --project="$PROJECT_ID" 2>/dev/null || true)"
    case "$db" in ""|*"/cloudsql/"*) return 1 ;; esac
    psql "$db" -c 'SELECT t.region_id, count(*), max(t."createdAt") AS latest FROM "WebsiteTick" t GROUP BY 1 ORDER BY 1;' 2>/dev/null
}

# last tick timestamp per region (best-effort; informational only)
tick_latest() {
    tick_table || echo "tick check unavailable — skipping tick check" >&2
}

preflight_check() {
    local nodes
    nodes="$(k8s get nodes --no-headers 2>&1 || true)"
    [ -n "$nodes" ] || fail "cannot reach the cluster — fix before pausing, or run without --verify"
    log "nodes:"
    echo "$nodes"
    local ready
    ready="$(printf '%s\n' "$nodes" | grep -cw Ready || true)"
    [ "$ready" -ge 3 ] || fail "expected 3 Ready nodes, found $ready — fix before pausing, or run without --verify"

    local pods
    pods="$(k8s -n statusbus-workloads get pods --no-headers 2>&1 || true)"
    log "workloads:"
    echo "$pods"
    local running
    running="$(printf '%s\n' "$pods" | awk '$3=="Running"' | wc -l | tr -d ' ')"
    [ -n "$running" ] && [ "$running" -ge 3 ] \
        || fail "expected producer + 2 consumers Running, found ${running:-0} — fix before pausing, or run without --verify"

    log "ticks (informational — a >~10 min gap is suspicious):"
    tick_latest || true
    log "pre-flight OK"
}

pause_resources() {
    log "scaling $WORKERS_MIG to 0"
    gcloud compute instance-groups managed resize "$WORKERS_MIG" \
        --zone="$CLUSTER_ZONE" --size=0 --project="$PROJECT_ID" \
        2>&1 | grep -vE "WARNING:|cloud.google.com/iap" || true

    log "scaling $US_MIG to 0"
    gcloud compute instance-groups managed resize "$US_MIG" \
        --zone="$US_ZONE" --size=0 --project="$PROJECT_ID" \
        2>&1 | grep -vE "WARNING:|cloud.google.com/iap" || true

    local st
    st="$(instance_state "$CONTROL_NAME" "$CLUSTER_ZONE")"
    if [ "$st" = "RUNNING" ]; then
        log "stopping $CONTROL_NAME (boot disk/etcd persist)"
        gcloud compute instances stop "$CONTROL_NAME" \
            --zone="$CLUSTER_ZONE" --project="$PROJECT_ID"
    else
        log "$CONTROL_NAME already $st; nothing to do"
    fi
}

if [ "$VERIFY" -eq 1 ]; then
    preflight_check || exit $?
fi

pause_resources

log "done. compute cost is now ≈ zero (control-plane disk storage only, ~\$1-2/mo)."
log "still running: Cloud Run api/fe, Cloud SQL (billed), Upstash."
log "resume with:  ./resume.sh --verify"
