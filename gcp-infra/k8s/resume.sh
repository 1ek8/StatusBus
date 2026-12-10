#!/usr/bin/env bash
# StatusBus — resume the two-VM worker mesh after `pause.sh`.
#
# Starts the on-demand India control plane and the spot US consumer VM, waits
# for the API server / single node / two workload pods, then verifies fresh
# ticks in both regions. Both VMs are standalone and keep their boot disks, so
# there are no MIGs to resize.
#
# Usage:   ./resume.sh [--verify]
#   --verify  run post-flight checks (node/pods/ticks) after recovery; polls
#             up to ~10 min for fresh ticks in both regions.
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

RESUME_START="$(date -u +%Y-%m-%d\ %H:%M:%S)"

log() { echo "[resume] $(date -u +%H:%M:%S) $*"; }
fail() { echo "[resume] ERROR: $*" >&2; exit 1; }

# kubectl on the control plane via IAP SSH (quiet-passes gcloud's per-call noise).
# Args are shell-escaped (%q) so complex kubectl args (jsonpath, --key, ...)
# arrive intact on the remote side.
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

start_control_plane() {
    local st
    st="$(instance_state "$CONTROL_NAME" "$CLUSTER_ZONE")"
    if [ "$st" != "RUNNING" ]; then
        log "starting $CONTROL_NAME (was $st)"
        gcloud compute instances start "$CONTROL_NAME" --zone="$CLUSTER_ZONE" --project="$PROJECT_ID"
    else
        log "$CONTROL_NAME already running"
    fi

    log "waiting for control-plane bootstrap (kubeadm skip-init + join-token refresh)"
    for i in $(seq 1 72); do
        if gcloud compute instances get-serial-port-output "$CONTROL_NAME" \
            --zone="$CLUSTER_ZONE" --project="$PROJECT_ID" --port=1 2>/dev/null \
            | grep -q "control-plane bootstrap complete"; then
            log "control-plane bootstrap complete (${i}x10s)"
            return 0
        fi
        sleep 10
    done
    fail "control-plane bootstrap never reported complete (timed out after 12 min)"
}

start_us_consumer() {
    local st
    st="$(instance_state "$US_CONSUMER_NAME" "$US_ZONE")"
    [ -n "$st" ] || fail "$US_CONSUMER_NAME not found in $US_ZONE — run create-vms.sh first"
    if [ "$st" != "RUNNING" ]; then
        log "starting $US_CONSUMER_NAME (was $st; region 2)"
        gcloud compute instances start "$US_CONSUMER_NAME" --zone="$US_ZONE" --project="$PROJECT_ID"
    else
        log "$US_CONSUMER_NAME already running"
    fi
}

wait_for_apiserver() {
    log "waiting for the API server (kubectl reachable)"
    for i in $(seq 1 36); do
        if k8s get nodes >/dev/null 2>&1; then
            log "API server reachable (${i}x10s)"
            return 0
        fi
        sleep 10
    done
    fail "API server not reachable after 6 min"
}

cleanup_stale_nodes() {
    local stale
    stale="$(k8s get nodes --no-headers 2>/dev/null \
        | awk -v c="$CONTROL_NAME" '$1 != c { print $1 }' || true)"
    if [ -n "$stale" ]; then
        log "deleting stale node objects:"
        echo "$stale"
        for n in $stale; do k8s delete node "$n" --ignore-not-found >/dev/null 2>&1 || true; done
    fi
}

wait_for_node_ready() {
    log "waiting for $CONTROL_NAME to be Ready"
    for i in $(seq 1 60); do
        local st
        st="$(k8s get node "$CONTROL_NAME" --no-headers 2>/dev/null \
            | awk -v n="$CONTROL_NAME" '$1 == n { print $2 }')"
        if [ "$st" = "Ready" ]; then
            log "$CONTROL_NAME Ready (${i}x10s)"
            k8s get nodes
            return 0
        fi
        sleep 10
    done
    log "WARN: $CONTROL_NAME not Ready after 10 min — current state:"
    k8s get nodes || true
    return 1
}

wait_for_pods() {
    # The consolidation experiment put a second, fake US consumer on the India
    # node. The real US consumer now runs on its own VM, so remove that deploy
    # if it is still present.
    k8s -n statusbus-workloads delete deploy statusbus-consumer-us --ignore-not-found >/dev/null 2>&1 || true

    log "waiting for producer + India consumer pods to be Running"
    for i in $(seq 1 60); do
        local running
        running="$(k8s -n statusbus-workloads get pods \
            -o jsonpath='{range .items[*]}{.status.phase}{"\n"}{end}' 2>/dev/null \
            | grep -c '^Running$' || true)"
        if [ "${running:-0}" -ge 2 ]; then
            log "producer + India consumer Running (${i}x10s)"
            k8s -n statusbus-workloads get pods -o wide
            return 0
        fi
        sleep 10
    done
    log "WARN: workload pods not both Running after 10 min — current state:"
    k8s -n statusbus-workloads get pods -o wide || true
    return 1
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

tick_rows() {
    local json
    json="$(tick_json || true)"
    if [ -n "$json" ] && command -v python3 >/dev/null 2>&1; then
        printf '%s' "$json" | python3 -c 'import sys,json
d=json.load(sys.stdin)
for r in d.get("regions", []):
    ts=(r.get("lastTick") or "")
    if ts:
        ts=ts.replace("T"," ").replace("Z","")[:19]
    print(str(r.get("region_id"))+"|"+ts)' 2>/dev/null && return 0
    fi
    command -v psql >/dev/null 2>&1 || return 1
    local db
    db="$(gcloud secrets versions access latest --secret=statusbus-db-url --project="$PROJECT_ID" 2>/dev/null || true)"
    case "$db" in ""|*"/cloudsql/"*) return 1 ;; esac
    psql "$db" -t -A -c 'SELECT t.region_id, max(t."createdAt") FROM "WebsiteTick" t GROUP BY 1 ORDER BY 1;' 2>/dev/null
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

postflight_check() {
    log "post-flight: nodes"
    k8s get nodes || fail "cannot reach cluster after resume"
    log "post-flight: workloads"
    k8s -n statusbus-workloads get pods -o wide || true

    local key
    key="$(gcloud secrets versions access latest --secret=statusbus-internal-key --project="$PROJECT_ID" 2>/dev/null || true)"
    [ -n "$key" ] || { log "cannot read statusbus-internal-key — skipping tick verification"; return 0; }

    log "waiting for fresh ticks (producer cadence 5 min) in BOTH regions since $RESUME_START"
    for i in $(seq 1 60); do
        local both=0 fresh=0 ts newest
        while read -r ts; do
            case "$ts" in "") continue;; esac
            fresh=1
            newest="$(printf '%s\n' "$ts" | awk -F'|' '{print $2}')"
            if [ -n "$newest" ] && [ "$newest" \> "$RESUME_START" ]; then
                both=1
            fi
        done < <(tick_rows)

        if [ "$both" -eq 1 ]; then
            log "both regions ticking again:"
            tick_table
            return 0
        fi
        [ "$fresh" -eq 1 ] && sleep 10
    done
    log "WARN: fresh ticks not confirmed within 10 min — latest ticks:"
    tick_table || true
    return 1
}

start_control_plane
start_us_consumer
wait_for_apiserver
cleanup_stale_nodes
wait_for_node_ready || fail "control plane did not become Ready"
wait_for_pods || fail "workload pods did not both become Running"

log "resume complete."
if [ "$VERIFY" -eq 1 ]; then
    postflight_check || exit $?
    log "post-flight OK — both regions recovering ticks."
fi
