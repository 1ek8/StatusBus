#!/usr/bin/env bash
# StatusBus — resume the worker compute after `pause.sh`.
#
# Idempotent. Starts the (stopped, disk-backed) control plane and waits for its
# bootstrap to refresh the join token into Secret Manager; then scales the
# worker + US-consumer MIGs back to their normal sizes. New worker VMs boot
# from the pinned templates → full reinstall + join (the chaos-tested path); the
# US consumer VM re-pulls its image.
#
# Order matters: the control plane must be up BEFORE the worker MIG is sized up —
# worker.sh retries fetching the join command for ~10 min window.
#
# Usage:   ./resume.sh [--verify]
#   --verify  run post-flight checks (nodes/pods/ticks) after recovery; polls
#             up to ~10 min for fresh ticks to confirm both regions recovered.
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
WORKER_COUNT="${CLUSTER_WORKER_COUNT:-2}"
US_SIZE=1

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

resize() { # $1=mig $2=zone $3=size
    gcloud compute instance-groups managed resize "$1" \
        --zone="$2" --size="$3" --project="$PROJECT_ID" \
        2>&1 | grep -vE "WARNING:|cloud.google.com/iap" || true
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

# The current worker instance names (fresh VMs from the pinned template). These
# become the k8s node names once they join. Pre-pause node tombstones have OLD
# names and stay Ready for a grace window after restart, so node-status counting
# alone is not enough — we wait on the *actual* instance names.
worker_names() {
    local out
    out="$(gcloud compute instance-groups managed list-instances "$WORKERS_MIG" \
        --zone="$CLUSTER_ZONE" --project="$PROJECT_ID" \
        --format='value(instance.basename())' 2>/dev/null | grep -v '^$' || true)"
    # Only trust a COMPLETE snapshot: the MIG briefly returns a partial set while
    # finalizing instances, and a partial set would let stale nodes slip through.
    [ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" = "${WORKER_COUNT}" ] || return 1
    printf '%s\n' "$out"
}

expected_nodes() {
    local w
    w="$(worker_names || true)"
    [ -n "$w" ] || return 1
    echo "$CONTROL_NAME $w" | tr '\n' ' ' | tr -s ' '
}

wait_for_nodes_ready() {
    log "waiting for $((${WORKER_COUNT} + 1)) nodes Ready (fresh workers reinstalling + joining; be patient)"
    for i in $(seq 1 90); do
        local exp all=0 ready=0 st n
        exp="$(expected_nodes || true)"
        [ -n "$exp" ] || { sleep 10; continue; }   # MIG instances not spawned yet
        ready=0; all=1
        for n in $exp; do
            st="$(k8s get node "$n" --no-headers 2>/dev/null | awk -v n="$n" '$1==n {print $2}')"
            [ "$st" = "Ready" ] || all=0
            [ "$st" = "Ready" ] && ready=$((ready + 1))
        done
        if [ "$all" -eq 1 ]; then
            log "all $((${WORKER_COUNT} + 1)) expected nodes Ready (${i}x10s): $exp"
            k8s get nodes
            return 0
        fi
        sleep 10
    done
    log "WARN: expected nodes not all Ready after 15 min (rounds: $i) — current state:"
    k8s get nodes || true
    return 1
}

wait_for_pods() {
    log "waiting for producer + consumer pods to be Running on fresh nodes"
    for i in $(seq 1 60); do
        local exp running
        exp="$(expected_nodes || true)"
        [ -n "$exp" ] || { sleep 10; continue; }
        # jsonpath avoids column-alignment surprises (RESTARTS shows "1 (N ago)")
        # and terminating pods on stale nodes are excluded by the node check.
        running="$(k8s -n statusbus-workloads get pods \
            -o jsonpath='{range .items[*]}{.status.phase}{"|"}{.spec.nodeName}{"\n"}{end}' 2>/dev/null \
            | awk -F'|' -v e="$exp" '$1 == "Running" { split(e, a, " "); for (x in a) if ($2 == a[x]) n++ } END { print n + 0 }')"
        if [ "$running" -ge "$((WORKER_COUNT + 1))" ]; then
            log "producer + consumers Running on fresh nodes (${i}x10s)"
            k8s -n statusbus-workloads get pods -o wide
            return 0
        fi
        sleep 10
    done
    log "WARN: workload pods not all Running on fresh nodes after 10 min — current state:"
    k8s -n statusbus-workloads get pods -o wide || true
    return 1
}

cleanup_stale_nodes() {
    # Node objects whose names don't match the current instances are tombstones
    # from pre-pause VMs (the MIG recreated them with new names on resume).
    local exp stale
    exp="$(expected_nodes || true)"
    [ -n "$exp" ] || return 0
    stale="$(k8s get nodes --no-headers 2>/dev/null \
        | awk -v e="$exp" 'index(" " e " ", " " $1 " ") == 0 { print $1 }' || true)"
    if [ -n "$stale" ]; then
        log "deleting stale node tombstones:"
        echo "$stale"
        for n in $stale; do k8s delete node "$n" --ignore-not-found >/dev/null 2>&1 || true; done
    fi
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
wait_for_apiserver

log "scaling $WORKERS_MIG to $WORKER_COUNT"
resize "$WORKERS_MIG" "$CLUSTER_ZONE" "$WORKER_COUNT"
log "scaling $US_MIG to $US_SIZE"
resize "$US_MIG" "$US_ZONE" "$US_SIZE"

wait_for_nodes_ready || { cleanup_stale_nodes; fail "nodes did not all come Ready"; }
wait_for_pods || { cleanup_stale_nodes; fail "workloads not all Running"; }
cleanup_stale_nodes

log "resume complete."
if [ "$VERIFY" -eq 1 ]; then
    postflight_check || exit $?
    log "post-flight OK — both regions recovering ticks."
fi