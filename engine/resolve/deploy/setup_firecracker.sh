#!/usr/bin/env bash
# Install Firecracker + jailer + CRIU + a guest kernel/rootfs on a KVM host.
# Run as root on the provisioned VM (GCP nested-virt or AWS *.metal).
set -euo pipefail

ARCH="$(uname -m)"                            # x86_64 or aarch64
FC_VERSION="${FC_VERSION:-v1.7.0}"
DEST=/var/lib/resolve
mkdir -p "$DEST" "$DEST/run"

echo ">> preflight: KVM must be present"
[[ -e /dev/kvm ]] || { echo "FATAL: no /dev/kvm — not a virt-capable host"; exit 1; }

echo ">> installing deps (criu, tools)"
apt-get update -y
apt-get install -y criu curl e2fsprogs iproute2 jq

echo ">> installing Firecracker $FC_VERSION"
case "$ARCH" in
  x86_64)  FC_ARCH=x86_64 ;;
  aarch64) FC_ARCH=aarch64 ;;
  *) echo "unsupported arch $ARCH"; exit 1 ;;
esac
curl -fsSL -o /tmp/fc.tgz \
  "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-${FC_ARCH}.tgz"
tar -xzf /tmp/fc.tgz -C /tmp
install -m0755 "/tmp/release-${FC_VERSION}-${FC_ARCH}/firecracker-${FC_VERSION}-${FC_ARCH}" /usr/bin/firecracker
install -m0755 "/tmp/release-${FC_VERSION}-${FC_ARCH}/jailer-${FC_VERSION}-${FC_ARCH}"     /usr/bin/jailer

echo ">> fetching a guest kernel + minimal rootfs (replace with your build)"
# Firecracker's CI artifacts provide a known-good kernel + rootfs to start from.
curl -fsSL -o "$DEST/vmlinux" \
  "https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.7/${FC_ARCH}/vmlinux-5.10.bin" || \
  echo "WARN: fetch your own vmlinux into $DEST/vmlinux"
curl -fsSL -o "$DEST/rootfs.ext4" \
  "https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.7/${FC_ARCH}/ubuntu-22.04.ext4" || \
  echo "WARN: build your own rootfs (must include the Resolve guest agent) into $DEST/rootfs.ext4"

echo ">> versions"
firecracker --version || true
criu --version || true
echo ">> DONE. Guest agent (vsock JSON protocol) must be baked into rootfs.ext4."
echo ">> Then: bash smoke_test.sh"
