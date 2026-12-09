#!/usr/bin/env bash
# StatusBus cloud provisioning for the consolidated single-VM era.
# Creates:
#   1. k8s-control-plane       VM (asia-south1)   — kubeadm init
# The control-plane node also runs the producer and both consumers, so no
# worker/US MIGs are needed. Also grants the default compute SA the Secret
# Manager role the startup scripts depend on, and ensures the required
# firewall rules exist.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="variables.env"
[ -f "$HERE/$SRC" ] || SRC="variables.env.example"
# shellcheck source=/dev/null
source "$HERE/$SRC"

CONTROL_NAME="k8s-control-plane"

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

log "3/3 control plane VM"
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
    --labels=role=control-plane
else
  log "control plane VM already exists; skipping create"
fi

log "done."
log "kubectl access (after init):
  gcloud compute ssh $CONTROL_NAME --zone=$CLUSTER_ZONE --tunnel-through-iap \\
      -- -N -L 8443:127.0.0.1:6443
  export KUBECONFIG=... # fetch /etc/kubernetes/admin.conf from the VM
  kubectl --kubeconfig=admin.conf get nodes"
