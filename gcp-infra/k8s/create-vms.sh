#!/usr/bin/env bash
# StatusBus cloud provisioning — two-VM era.
#
# Creates:
#   1. k8s-control-plane  on-demand VM (asia-south1) — kubeadm init, producer +
#      India consumer
#   2. us-consumer        spot VM (us-central1)      — real REGION_ID=2 consumer
#
# Also grants the default compute SA the Secret Manager + Artifact Registry
# access the startup scripts need, and ensures the firewall rules exist.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="variables.env"
[ -f "$HERE/$SRC" ] || SRC="variables.env.example"
# shellcheck source=/dev/null
source "$HERE/$SRC"

CONTROL_NAME="${CONTROL_NAME:-k8s-control-plane}"
US_CONSUMER_NAME="${US_CONSUMER_NAME:-us-consumer}"
US_CONSUMER_MACHINE_TYPE="${US_CONSUMER_MACHINE_TYPE:-e2-micro}"
US_CONSUMER_BOOT_DISK_SIZE="${US_CONSUMER_BOOT_DISK_SIZE:-20}"

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
COMPUTE_SA="$PROJECT_NUMBER-compute@developer.gserviceaccount.com"

log() { echo "[create-vms] $*"; }

log "1/3 IAM — granting compute SA Secret Manager + artifact access"
for role in roles/secretmanager.admin roles/artifactregistry.reader; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:$COMPUTE_SA" --role="$role" \
    --condition=None --quiet >/dev/null 2>&1 || true
done

log "2/3 firewall — k8s node traffic + IAP SSH"
gcloud compute firewall-rules create allow-k8s-internal \
    --project="$PROJECT_ID" \
    --allow=tcp:6443,tcp:10250,udp:4789,tcp:179,tcp:2379-2380,tcp:30000-32767 \
    --source-tags="$NETWORK_TAG" --target-tags="$NETWORK_TAG" \
    --quiet >/dev/null 2>&1 || true
gcloud compute firewall-rules create allow-iap-ssh \
    --project="$PROJECT_ID" \
    --allow=tcp:22 \
    --source-ranges=35.235.240.0/20 \
    --target-tags="$NETWORK_TAG" \
    --quiet >/dev/null 2>&1 || true

log "3/3 VMs — India control plane (on-demand) + US consumer (spot)"
if ! gcloud compute instances describe "$CONTROL_NAME" --zone="$CLUSTER_ZONE" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud compute instances create "$CONTROL_NAME" \
    --project="$PROJECT_ID" \
    --zone="$CLUSTER_ZONE" \
    --machine-type="$MACHINE_TYPE" \
    --network-interface=subnet="$SUBNET" \
    --image-family="$IMAGE_FAMILY" --image-project="$IMAGE_PROJECT" \
    --boot-disk-size="$BOOT_DISK_SIZE" --boot-disk-type=pd-standard \
    --metadata-from-file=startup-script="$HERE/bootstrap/control-plane.sh" \
    --scopes=cloud-platform \
    --tags="$NETWORK_TAG" \
    --labels=role=control-plane \
    --provisioning-model=STANDARD
else
  log "$CONTROL_NAME already exists; skipping create"
fi

if ! gcloud compute instances describe "$US_CONSUMER_NAME" --zone="$US_ZONE" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud compute instances create "$US_CONSUMER_NAME" \
    --project="$PROJECT_ID" \
    --zone="$US_ZONE" \
    --machine-type="$US_CONSUMER_MACHINE_TYPE" \
    --image-family="$IMAGE_FAMILY" --image-project="$IMAGE_PROJECT" \
    --boot-disk-size="$US_CONSUMER_BOOT_DISK_SIZE" --boot-disk-type=pd-standard \
    --metadata-from-file=startup-script="$HERE/bootstrap/us-consumer.sh" \
    --metadata="api-url=$API_URL,consumer-image=$CONSUMER_IMAGE" \
    --scopes=cloud-platform \
    --tags="$NETWORK_TAG" \
    --labels=role=consumer,region=us \
    --provisioning-model=SPOT \
    --instance-termination-action=STOP
else
  log "$US_CONSUMER_NAME already exists; skipping create"
fi

log "done."
log "kubectl access (after init):
  gcloud compute ssh $CONTROL_NAME --zone=$CLUSTER_ZONE --tunnel-through-iap \\
      -- -N -L 8443:127.0.0.1:6443
  export KUBECONFIG=... # fetch /etc/kubernetes/admin.conf from the VM
  kubectl --kubeconfig=admin.conf get nodes"
