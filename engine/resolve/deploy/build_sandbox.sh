#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
docker build -f "$ROOT/deploy/Dockerfile.sandbox" -t "${RESOLVE_SANDBOX_IMAGE:-resolve-sandbox:local}" "$ROOT"
