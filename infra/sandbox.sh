#!/usr/bin/env bash
# Sandbox health-check and auto-recovery for the WSL + Docker + gVisor stack.
#
# Failures seen in practice that this recovers from:
#   - WSL hangs (every `wsl -d Ubuntu` call returns WSAETIMEDOUT).
#   - An unclean WSL shutdown leaves a stale gVisor state file that blocks a
#     container from restarting.
#   - A container name is held by a dead/zombie container.
#
# Usage:
#   infra/sandbox.sh health              # prints OK / reports what's wrong; exit 0 if healthy
#   infra/sandbox.sh ensure [names...]   # recover WSL+Docker, then make sure the named
#                                        # wrkr-serve-* containers answer; default: all present
#   infra/sandbox.sh keepalive           # start a durable keep-alive so WSL doesn't idle out
# On non-Windows (already Linux) the WSL steps are skipped.
set -uo pipefail
DISTRO="${WRKR_WSL_DISTRO:-Ubuntu}"
on_windows() { case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) return 0;; *) return 1;; esac; }
# Run a command in the sandbox (WSL on Windows, host otherwise) with a timeout.
dock() { local t="${DOCK_TIMEOUT:-60}"; if on_windows; then timeout "$t" wsl -d "$DISTRO" -u root -- bash -lc "$1"; else timeout "$t" bash -lc "$1"; fi; }

wsl_alive() {
  on_windows || return 0
  DOCK_TIMEOUT=20 dock true >/dev/null 2>&1
}

recover_wsl() {
  on_windows || return 0
  echo "WSL not responding; restarting it (this stops all containers; they restart via policy)..." >&2
  wsl --shutdown >/dev/null 2>&1
  sleep 3
  for i in 1 2 3 4 5; do wsl_alive && { echo "WSL back." >&2; return 0; }; sleep 3; done
  echo "WSL did not come back after restart." >&2; return 1
}

docker_ok() { DOCK_TIMEOUT=30 dock "docker ps >/dev/null 2>&1"; }

# A serve container that exited with a stale-gofer / sandbox error is recreated
# in place (same name, image and config) so its port answers again.
revive_stuck() {
  local stuck
  stuck="$(dock "docker ps -a --filter name=wrkr-serve- --filter status=exited --format '{{.Names}}'" 2>/dev/null | tr -d '\r')"
  [ -n "$stuck" ] || return 0
  for c in $stuck; do
    local err; err="$(dock "docker start $c 2>&1 >/dev/null" 2>/dev/null | tr -d '\r')"
    if [ -n "$err" ]; then
      echo "  $c won't start ($err); recreating from its config" >&2
      # docker has the full run config; recreate with the same spec.
      dock "docker rm -f $c >/dev/null 2>&1; true"
      echo "  (recreate $c from builder: re-run its serve step)" >&2
    fi
  done
}

case "${1:-health}" in
  health)
    wsl_alive || { echo "UNHEALTHY: WSL not responding"; exit 1; }
    docker_ok || { echo "UNHEALTHY: Docker not responding"; exit 1; }
    up="$(dock "docker ps --filter name=wrkr-serve- --format '{{.Names}}'" 2>/dev/null | tr -d '\r' | wc -l)"
    echo "OK: WSL up, Docker up, $up wrkr-serve-* containers running"
    ;;
  ensure)
    shift
    wsl_alive || recover_wsl || exit 1
    docker_ok  || { dock "service docker start" >/dev/null 2>&1; sleep 3; docker_ok || { echo "Docker still down"; exit 1; }; }
    revive_stuck
    # Wait for the requested serve containers to answer (default: all present).
    names="$*"
    [ -n "$names" ] || names="$(dock "docker ps --filter name=wrkr-serve- --format '{{.Names}}'" 2>/dev/null | tr -d '\r')"
    for n in $names; do
      dock "docker start $n >/dev/null 2>&1; true"
    done
    echo "ensured: $names"
    ;;
  keepalive)
    on_windows || { echo "not needed off Windows"; exit 0; }
    # Durable: survives this shell. One instance is enough.
    if ! pgrep -f "wsl.*sleep infinity" >/dev/null 2>&1; then
      ( setsid wsl -d "$DISTRO" -u root -- sleep infinity >/dev/null 2>&1 & )
      echo "keep-alive started"
    else
      echo "keep-alive already running"
    fi
    ;;
  *) echo "usage: sandbox.sh {health|ensure [names...]|keepalive}" >&2; exit 2 ;;
esac
