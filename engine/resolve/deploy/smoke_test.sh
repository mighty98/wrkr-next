#!/usr/bin/env bash
# Minimal Firecracker boot + snapshot + restore smoke test on a KVM host.
# Proves the substrate primitive Resolve depends on (snapshot -> restore/fork).
set -euo pipefail

DEST=/var/lib/resolve
API=/tmp/fc-smoke.sock
MEM=$DEST/run/smoke.mem
STATE=$DEST/run/smoke.state
rm -f "$API" "$MEM" "$STATE"

[[ -e /dev/kvm ]] || { echo "no /dev/kvm"; exit 1; }
firecracker --api-sock "$API" &
FC=$!
sleep 0.5
api() { curl -fsS --unix-socket "$API" -X "$1" "http://localhost$2" -H 'Content-Type: application/json' -d "$3"; }

echo ">> configure + boot"
api PUT /boot-source "{\"kernel_image_path\":\"$DEST/vmlinux\",\"boot_args\":\"console=ttyS0 reboot=k panic=1 pci=off\"}"
api PUT /drives/rootfs "{\"drive_id\":\"rootfs\",\"path_on_host\":\"$DEST/rootfs.ext4\",\"is_root_device\":true,\"is_read_only\":false}"
api PUT /actions '{"action_type":"InstanceStart"}'
sleep 2

echo ">> pause + snapshot (the primitive Resolve forks from)"
api PATCH /vm '{"state":"Paused"}'
api PUT /snapshot/create "{\"snapshot_type\":\"Full\",\"mem_file_path\":\"$MEM\",\"snapshot_path\":\"$STATE\"}"
kill "$FC" 2>/dev/null || true

echo ">> restore into a fresh VM (== a fork)"
API2=/tmp/fc-smoke2.sock; rm -f "$API2"
firecracker --api-sock "$API2" &
FC2=$!
sleep 0.5
curl -fsS --unix-socket "$API2" -X PUT "http://localhost/snapshot/load" -H 'Content-Type: application/json' \
  -d "{\"mem_backend\":{\"backend_type\":\"File\",\"backend_path\":\"$MEM\"},\"snapshot_path\":\"$STATE\",\"resume_vm\":true}"
sleep 1
kill "$FC2" 2>/dev/null || true

echo ">> SMOKE TEST OK: boot -> snapshot -> restore succeeded"
echo "   (Resolve fork = snapshot/load with CoW mem mapping + on-restore re-seed)"
