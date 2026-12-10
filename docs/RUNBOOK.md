# StatusBus — Operational Runbook

> Part of the StatusBus documentation set. Overview & quick start:
> [`../README.md`](../README.md). Worker architecture rationale:
> [`ARCHITECTURE-DECISIONS.md`](./ARCHITECTURE-DECISIONS.md).

This runbook covers the common day-2 operations for the live StatusBus worker
mesh (GCP kubeadm cluster + standalone US spot consumer). All commands assume the
GCP project `statusbus-prod-1ek8`, zone `asia-south1-a` (India) /
`us-central1-a` (US), and an SSH key at `~/.ssh/k8s-iap`.

Environment helper (run in any shell):

```bash
export PROJECT_ID=statusbus-prod-1ek8
export ZONE=asia-south1-a   # or us-central1-a for the US VM
SSH_KEY="$HOME/.ssh/k8s-iap"
```

---

## 1. Inventory

| VM | Zone | Model | Role | Start via |
| --- | --- | --- | --- | --- |
| `k8s-control-plane` | `asia-south1-a` | on-demand, e2-small | etcd + apiserver + **producer** + India **consumer** | `gcp-infra/k8s/create-vms.sh` |
| `us-consumer` | `us-central1-a` | spot, e2-micro | US **consumer** (group 2, Docker) | `create-vms.sh` / `resume.sh` |

Secrets (GCP Secret Manager): `statusbus-db-url`, `statusbus-redis-url`,
`statusbus-internal-key`, `k8s-join-command`, `k8s-puller-key` (Artifact Registry
auth, mounted into pods via `gcp-artifact-registry-key` docker-registry secret).

---

## 2. Health Checks

```bash
# Nodes (via SSH + kubectl through IAP)
gcloud compute ssh ubuntu@k8s-control-plane --zone=$ZONE \
    --ssh-key-file=$SSH_KEY --tunnel-through-iap \
    --command='sudo KUBECONFIG=/etc/kubernetes/admin.conf kubectl get nodes -o wide'

# Workload pods
... --command='sudo KUBECONFIG=/etc/kubernetes/admin.conf kubectl -n statusbus-workloads get pods -o wide'

# Recent ticks per region (works with the Cloud SQL socket URL)
source gcp-infra/k8s/variables.env
KEY="$(gcloud secrets versions access latest --secret=statusbus-internal-key --project=$PROJECT_ID)"
curl -s -H "x-internal-key: $KEY" "$API_URL/monitoring/tick-health"

# Direct psql needs the Cloud SQL Auth Proxy (the secret holds a /cloudsql socket URL).
```

**What "healthy" looks like:** 1 `Ready` node; producer + India consumer pods
`Running`; ticks from *both* regions updating within the last producer interval
(~5 min).

---

## 3. Control-Plane Loss / Recovery

The control-plane VM holds etcd on its persistent boot disk. If the VM is
deleted or recreated, the disk survives and the startup script re-initialises
everything from it.

```bash
# Reattach the existing disk (disk name: same as the VM, lives in $ZONE)
gcloud compute instances attach-disk k8s-control-plane \
    --disk=k8s-control-plane --zone=$ZONE

# Recreate the VM (startup script will see kubelet.conf → skip init,
# rejoin from the persistent etcd data; it also regenerates the join token)
gcloud compute instances create k8s-control-plane \
    --zone=$ZONE --machine-type=e2-small --provisioning-model=STANDARD \
    --metadata-from-file=startup-script=gcp-infra/k8s/bootstrap/control-plane.sh \
    ...
# (use the exact flags from create-vms.sh; copy-paste is fine)

# Verify once serial output shows "bootstrap complete"
gcloud compute instances get-serial-port-output k8s-control-plane \
    --zone=$ZONE --port=1 | grep "bootstrap complete"
```

After the control plane is back, worker VMs that were evicted in the interim
rejoin automatically (they read the join token from Secret Manager).

---

## 4. US Consumer Spot Loss

The India control plane is **on-demand** and is not preempted. The US consumer is
a standalone **spot** VM: on preemption it enters `TERMINATED` and stays stopped
(there is no MIG to recreate it). Start it again:

```bash
gcloud compute instances start us-consumer \
    --zone=us-central1-a --project=$PROJECT_ID
```

Its startup script relaunches the Docker container on boot (~2–4 min including
the image pull), and consumer group `2` recovers in-flight probes via Redis
`XAUTOCLAIM`.

To **provoke** a spot loss (chaos test), stop/delete the US VM and run
`./resume.sh --verify`; confirm fresh region-2 ticks afterward.

**Mid-provisioning reboot:** the startup script is idempotent; Docker is already
on the persistent boot disk, so the container resumes automatically.

---

## 5. Image Rebuild & Rollback

Worker images live in Artifact Registry `asia-south1-docker.pkg.dev/<project>/statusbus`.
The startup scripts pull `:latest` at boot; no immutable tag is used for the
consumer/producer images (this is intentional for this proof-of-concept).

### 5a. Rebuild images

```bash
# From repo root
gcloud builds submit --config cloudbuild/statusbus-workers.yaml .
```

### 5b. Roll the US consumer (spot VM)

The startup script pulls `:latest` at boot. Stop and start the VM (or delete and
recreate it with `create-vms.sh`):

```bash
gcloud compute instances stop us-consumer --zone=us-central1-a --project=$PROJECT_ID
gcloud compute instances start us-consumer --zone=us-central1-a --project=$PROJECT_ID
```

### 5c. Roll India consumer pods (control plane)

India consumers are a Deployment in `statusbus-workloads`. Forcing a new pod
pull:

```bash
gcloud compute ssh ubuntu@k8s-control-plane --zone=$ZONE \
    --ssh-key-file=$SSH_KEY --tunnel-through-iap --command='
        sudo KUBECONFIG=/etc/kubernetes/admin.conf \
        kubectl -n statusbus-workloads rollout restart deployment statusbus-consumer-india'
```

### 5d. Rollback

Rebuild the image from a known-good commit, push, then trigger either of the
above rolling operations. The VM or Deployment will pull the (new) `:latest`.

---

## 6. Join-Token Refresh

The join token is published to Secret Manager (`k8s-join-command`) with
`--ttl=0` (infinite cluster lifetime). It is refreshed automatically whenever
the control-plane startup script runs (i.e. every reboot). If you need to
refresh it manually:

```bash
gcloud compute ssh ubuntu@k8s-control-plane --zone=$ZONE \
    --ssh-key-file=$SSH_KEY --tunnel-through-iap --command='
        sudo kubeadm token create --print-join-command'
```

For security, rotate the CA hash if you suspect compromise (requires
regenerating all kubelet certs — overkill for this proof-of-concept).

---

## 7. Secrets Rotation

Secrets live in GCP Secret Manager. To rotate:

```bash
# Example: rotate the internal key
NEW_KEY="$(openssl rand -hex 32)"
echo -n "$NEW_KEY" | gcloud secrets versions add statusbus-internal-key \
    --data-file=- --project=$PROJECT_ID
```

After rotation, **restart the producer/consumer pods** (they read the env at
startup):

```bash
# On the control plane
sudo KUBECONFIG=/etc/kubernetes/admin.conf \
    kubectl -n statusbus-workloads rollout restart deployment statusbus-producer \
    deployment statusbus-consumer-india
```

---

## 8. Budget & Upstash Headroom

```bash
# Current GCP budget alerts (INR 2500, thresholds 60/90/100%)
# list existing budgets
gcloud billing budgets list --billing-account=01D8A7-0E84E2-ACFA0F --format=table(displayName,amount)

# Upstash Redis headroom (free tier: 500K commands/mo)
./gcp-infra/k8s/scripts/upstash-stats.sh   # uses bun + redis, shows total_cmds + est 30-day
```

## 9. Pause & Resume (cost control)

Shutdown the worker compute between review cycles and start it again. **Yes, this is
supported** — it is the plan the whole bootstrap was built around:

- **India control plane** — on-demand, single kubeadm node running the producer and the
  India consumer. Stopped (never deleted); its boot disk holds etcd + the cluster CA.
- **US consumer** — standalone spot VM in `us-central1-a` running the region-2 consumer
  in Docker. Stopped (never deleted); its startup script relaunches the container on boot.
- **Cloud Run and Upstash keep running** at ~zero cost while paused (scale-to-zero / idle),
  while **Cloud SQL stays up and continues to bill** (~$11–13/mo; there is no stop-on-idle).
  The public UI stays reachable with frozen data.

Managed by two idempotent scripts:

```bash
cd gcp-infra/k8s
./pause.sh --verify      # health-check first (aborts if unhealthy), then tear down
./resume.sh --verify     # bring back up + confirm nodes/pods/ticks both regions
```

Drop `--verify` to skip the checks (pause still asks nothing; it just does the work).

### What `pause.sh` does

1. (with `--verify`) Pre-flight: 1 node Ready, producer + India consumer pods Running;
   prints last-tick times and the US VM state. Aborts **without** pausing if unhealthy.
2. `stop k8s-control-plane` (on-demand) — boot disk persists.
3. `stop us-consumer` (spot, us-central1-a) — boot disk persists.

### What `resume.sh` does

1. `start k8s-control-plane`; waits for the `control-plane bootstrap complete` serial
   marker (kubeadm skip-init + join-token refresh, ~2–3 min).
2. `start us-consumer` (spot, us-central1-a); its startup script relaunches the Docker
   consumer.
3. Waits for the API server, deletes stale node objects, waits for the single node Ready
   and both workload pods Running.
4. (with `--verify`) Polls up to 10 min for fresh ticks in **both** regions since resume
   started, confirming monitoring recovered end-to-end.

**Timing:** bring-down ~2 min; bring-up ~6–10 min (US VM boot + Docker image pull is the
slowest step).

> **Tip:** after a long pause, run `./resume.sh --verify` before demoing so any tick
> staleness is confirmed gone before a recruiter looks.

---

## 10. Common Gotchas

| Symptom | Fix |
| --- | --- |
| **US consumer SSH fails** after VM recreation — `Permission denied (publickey)` | The instance lost its metadata `ssh-keys`. Re-inject: `gcloud compute instances add-metadata us-consumer --zone=us-central1-a --project=$PROJECT_ID --metadata=ssh-keys=ubuntu:$(cat ~/.ssh/k8s-iap.pub)` |
| **Serial output is the only debug path** during bootstrap | SSH keys and kubeconfig don't exist yet. Always `gcloud compute instances get-serial-port-output ... --port=1`. Build bootstrap scripts around `log()` lines that appear in serial. |
| **US consumer spot VM stopped (preempted)** | Start it: `gcloud compute instances start us-consumer --zone=us-central1-a --project=$PROJECT_ID` (or `./resume.sh`). The India control plane is on-demand and is not preempted. |
| **Budget creation fails `INVALID_ARGUMENT`** | The billing account uses INR. Create with `--budget-amount=NNNN INR` (not USD). The `create-budget.sh` script handles this automatically. |

---

## Appendix: Relevant Script Paths

| Purpose | Path |
| --- | --- |
| Full cluster provision | `gcp-infra/k8s/create-vms.sh` |
| Control-plane bootstrap | `gcp-infra/k8s/bootstrap/control-plane.sh` |
| Worker bootstrap | `gcp-infra/k8s/bootstrap/worker.sh` |
| US consumer bootstrap | `gcp-infra/k8s/bootstrap/us-consumer.sh` |
| Cluster secrets (AR pull, SM env) | `gcp-infra/k8s/setup-cluster-secrets.sh` |
| Pause worker compute (cost control) | `gcp-infra/k8s/pause.sh` |
| Resume worker compute after pause | `gcp-infra/k8s/resume.sh` |
| Budget alert | `gcp-infra/k8s/create-budget.sh` |
| Upstash headroom | `gcp-infra/k8s/scripts/upstash-stats.sh` |
| Worker image build | `cloudbuild/statusbus-workers.yaml` |