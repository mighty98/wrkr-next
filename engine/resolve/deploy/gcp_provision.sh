#!/usr/bin/env bash
# Provision a KVM-capable host on GCP for the Resolve Firecracker substrate.
# GCP supports NESTED virtualization (cheaper than bare metal) on Intel N1/N2
# with a special license. Firecracker needs /dev/kvm, which nested virt provides.
set -euo pipefail

PROJECT="${PROJECT:?set PROJECT}"
ZONE="${ZONE:-us-central1-a}"
VM="${VM:-resolve-lab-1}"
MACHINE="${MACHINE:-n2-standard-8}"          # Intel, nested-virt capable
DISK_GB="${DISK_GB:-200}"

echo ">> creating nested-virt-enabled image family base (Ubuntu 22.04)"
# nested virtualization requires the special license on the boot image
gcloud compute instances create "$VM" \
  --project="$PROJECT" --zone="$ZONE" \
  --machine-type="$MACHINE" \
  --enable-nested-virtualization \
  --image-family=ubuntu-2204-lts --image-project=ubuntu-os-cloud \
  --boot-disk-size="${DISK_GB}GB" --boot-disk-type=pd-ssd \
  --metadata=enable-oslogin=TRUE \
  --scopes=cloud-platform

echo ">> waiting for SSH"
until gcloud compute ssh "$VM" --project="$PROJECT" --zone="$ZONE" \
      --command="echo up" >/dev/null 2>&1; do sleep 5; done

echo ">> verifying /dev/kvm and CPU virt flags"
gcloud compute ssh "$VM" --project="$PROJECT" --zone="$ZONE" --command='
  set -e
  grep -qE "vmx|svm" /proc/cpuinfo && echo "virt flag: OK" || { echo "NO virt flag"; exit 1; }
  ls -l /dev/kvm && echo "kvm: OK" || { echo "NO /dev/kvm"; exit 1; }
'
echo ">> host ready. Next: scp setup_firecracker.sh and run it on $VM."
