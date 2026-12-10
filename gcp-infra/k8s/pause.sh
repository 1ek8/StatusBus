#!/usr/bin/env bash
# StatusBus — pause the two-VM worker mesh to save GCP credits.
#
# Stops (never deletes) the on-demand India control plane and the spot US
# consumer VM. Both keep their boot disks, so `resume.sh` is a start plus health
# checks. The India VM runs the producer + India consumer; the US VM runs the
# real region-2 consumer.
#
# Left running: Cloud Run api/fe (scale-to-zero), Cloud SQL (the instance stays
# up and keeps billing), Upstash (idle). The public UI stays reachable with
# frozen data.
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
CONTROL_NAME="${CONTROL_NAME:-k8s-control-plane}"
US_CONSUMER_NAME="${US_CONSUMER_NAME:-us-consumer}"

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
# Args are shell-escaped (%q) so complex kubectl args arrive intact remotely.
k8s() {
    local arg c=""
    for arg in "$@"; do c+="$(printf ' %q' "$arg")"; done
    c="${c# }"
    gcloud compute ssh "ubuntu@$CONTROL_NAME" --zone="$CLUSTER_ZONE" \
        --ssh-key-file="$SSH_KEY" --tunnel-through-iap \
        --command="sudo KUBECONFIG=/etc/kubernetes/admin.conf kubectl $c" \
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

tick_latest() {
    tick_table || echo "tick check unavailable — skipping tick check" >&2
}

preflight_check() {
    local nodes ready pods running
    nodes="$(k8s get nodes --no-headers 2>&1 || true)"
    [ -n "$nodes" ] || fail "cannot reach the cluster — fix before pausing, or run without --verify"
    log "nodes:"
    echo "$nodes"
    ready="$(printf '%s\n' "$nodes" | grep -cw Ready || true)"
    [ "$ready" -ge 1 ] || fail "expected 1 Ready node, found $ready — fix before pausing, or run without --verify"

    pods="$(k8s -n statusbus-workloads get pods --no-headers 2>&1 || true)"
    log "workloads:"
    echo "$pods"
    running="$(printf '%s\n' "$pods" | awk '$3=="Running"' | wc -l | tr -d ' ')"
    [ -n "$running" ] && [ "$running" -ge 2 ] \
        || fail "expected producer + India consumer Running, found ${running:-0} — fix before pausing, or run without --verify"

    log "US consumer VM: $(instance_state "$US_CONSUMER_NAME" "$US_ZONE")"
    log "ticks (informational — a >~10 min gap is suspicious):"
    tick_latest || true
    log "pre-flight OK"
}

stop_vm() { # $1=vm $2=zone
    local name="$1" zone="$2" st
    st="$(instance_state "$name" "$zone")"
    if [ "$st" = "RUNNING" ]; then
        log "stopping $name ($zone; boot disk persists)"
        gcloud compute instances stop "$name" --zone="$zone" --project="$PROJECT_ID"
    else
        log "$name already $st; nothing to do"
    fi
}

pause_resources() {
    stop_vm "$CONTROL_NAME" "$CLUSTER_ZONE"
    stop_vm "$US_CONSUMER_NAME" "$US_ZONE"
}

if [ "$VERIFY" -eq 1 ]; then
    preflight_check || exit $?
fi

pause_resources

log "done. compute is stopped; disk storage only (~\$2-3/mo for both VMs)."
log "still running: Cloud Run api/fe, Cloud SQL (billed), Upstash."
log "resume with:  ./resume.sh --verify"
