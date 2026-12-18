#!/usr/bin/env bash
# Install the gVisor runtime (runsc) for Docker from gVisor's apt repository.
# Customer repos are untrusted code: builds run under runsc, with network
# only during dependency install.
set -euo pipefail
apt-get update -qq
apt-get install -y -qq apt-transport-https ca-certificates curl gnupg >/dev/null
curl -fsSL https://gvisor.dev/archive.key | gpg --dearmor --yes -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
  > /etc/apt/sources.list.d/gvisor.list
apt-get update -qq
apt-get install -y -qq runsc >/dev/null
runsc install
systemctl restart docker
docker run --rm --runtime=runsc alpine uname -a
