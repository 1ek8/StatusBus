# StatusBus — kubeadm deployment (Cloud: self-managed Kubernetes)

> Part of the StatusBus docs. Architecture rationale is in
> [`docs/ARCHITECTURE-DECISIONS.md`](../../docs/ARCHITECTURE-DECISIONS.md).

This is the active deployment for StatusBus worker infrastructure.
It replaces the legacy `gcp-infra/*.yaml` manifests (which targeted the
decommissioned project). The live public edge stays on Cloud Run
(`statusbus-api` / `statusbus-fe`); this cluster runs the producer + India
consumer on a single node, plus a standalone spot VM for the US consumer.

```
             Cloud Run (asia-south1)                 kubeadm single-node cluster (asia-south1-a)
  users ─▶ FE/API ───────┐                          └─ k8s-control-plane (on-demand)
                         │  /monitoring/*               ├─ producer
                         ▼                              └─ India consumer REGION_ID=1
                    Cloud SQL Postgres (asia-south1) Upstash Redis (ap-south-1)  ◀──── us-consumer (spot VM, us-central1-a)
```

## Order of operations

1. `cp variables.env.example variables.env` and set `SUBNET` / tag to taste.
2. Enable APIs (one-time):
   ```bash
   gcloud services enable compute.googleapis.com container.googleapis.com sqladmin.googleapis.com
   ```
   The Cloud SQL instance (`statusbus-db`) is created separately — see
   [`docs/DEPLOYMENT.md`](../../docs/DEPLOYMENT.md).
   Grant the default compute SA Secret Manager access (the startup scripts
   read `statusbus-redis-url` / `statusbus-internal-key` / `k8s-join-command`
   from Secret Manager):
   ```bash
   gcloud projects add-iam-policy-binding $PROJECT_ID \
     --member="serviceAccount:$PROJECT_NUMBER-compute@developer.gserviceaccount.com" \
     --role=roles/secretmanager.admin
   ```
3. Build + push the worker images (from repo root):
   ```bash
   gcloud builds submit --config ../../cloudbuild/statusbus-workers.yaml .
   ```
4. Provision everything:
   ```bash
   ./create-vms.sh
   ```
5. After the control plane finishes `kubeadm init` (a few minutes), apply the
   workloads below; the `us-consumer` container starts probing from
   us-central1 in parallel.

## Applying the worker workloads

```bash
# one-time: Artifact Registry pull secret + worker env secrets + namespace
./setup-cluster-secrets.sh

# producer + India consumer (both on the single control-plane node)
{ cat manifests/producer.yaml; printf '\n---\n'; cat manifests/india-consumer.yaml; } \
  | gcloud compute ssh k8s-control-plane --zone=asia-south1-a --tunnel-through-iap \
      --command='sudo KUBECONFIG=/etc/kubernetes/admin.conf kubectl apply -f -'
```

The control-plane bootstrap switches Calico from IP-in-IP to **VXLAN** (GCP drops
IP-in-IP, protocol 4). With a single node this is not strictly required, but the
patch is kept so the cluster still behaves if a second node is added.

## Self-healing model

- **Control plane (India):** on-demand, etcd/apiserver on a persistent boot disk.
  If the VM is ever recreated, reattach the disk — the bootstrap skips init
  (`/etc/kubernetes/kubelet.conf` present) and only refreshes the join token.
  It is not spot, so GCP does not preempt it.
- **US consumer:** standalone spot VM in us-central1-a (not a MIG). On
  preemption it enters TERMINATED and stays stopped; start it with
  `gcloud compute instances start us-consumer --zone=us-central1-a` (or
  `./resume.sh`). The startup script installs the runtime on first boot and
  relaunches the container on later boots; consumer group `2` resumes pending
  probes via Redis `XAUTOCLAIM`.
- **No worker MIGs:** the producer and India consumer run on the single
  control-plane node.

> Background on the GCP constraints hit during bring-up (pretty-printed Secret
> Manager JSON, `br_netfilter`, `/etc/containerd`, template pinning): see
> [`docs/ARCHITECTURE-DECISIONS.md`](../../docs/ARCHITECTURE-DECISIONS.md) §3.

## Verification

```bash
# nodes healthy
gcloud compute ssh k8s-control-plane --zone=asia-south1-a --tunnel-through-iap \
    -- -N -L 8443:127.0.0.1:6443
# then, from a second shell with KUBECONFIG pointed at admin.conf:
kubectl get nodes
kubectl get pods -A
```

- Ticks from both regions land in Cloud SQL; API keys: `region_id=1` (India) and
  `region_id=2` (US).
- Spot test: preempt/stop the US consumer (`gcloud compute instances stop us-consumer --zone=us-central1-a`) and confirm `./resume.sh` brings the container back; consumer group `2` recovers pending probes via `XAUTOCLAIM`.

## Cost baseline (e2-small India, e2-micro US, asia-south1 + us-central1)

| Resource | Model | ~$/mo |
| --- | --- | --- |
| k8s-control-plane | on-demand | ~15 |
| us-consumer | spot | ~2–3 |
| VM disks (30 GB + 20 GB) | pd-standard | ~2 |
| Upstash Redis | free tier | 0 |
| Cloud SQL (`db-f1-micro`, 10 GB) | zonal | ~11–13 |
| Cloud Run api/fe | as-used | ~1–2 |
| **Total** | | **~31–36** |
