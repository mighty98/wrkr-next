#!/bin/sh
set -u

# This process runs as root with only SETUID/SETGID. strace owns its descendant
# target, drops that target to uid/gid 10001, and keeps the raw trace in a
# root-only Docker volume that the target cannot list, read, or modify.
if [ "$(id -u)" != "0" ] || [ "$#" -lt 1 ]; then
  exit 125
fi

umask 077
mkdir -p /resolve-private
chmod 0700 /resolve-private
: > /resolve-private/stdout
: > /resolve-private/stderr
: > /resolve-private/causal-events
: > /resolve-private/collector-stderr

fabric_pid=""
if [ "${RESOLVE_BOUNDARY_FABRIC:-}" = "1" ] && [ "${RESOLVE_BOUNDARY_TCP:-}" = "1" ]; then
  printf '%s\n' "Only one host-owned Boundary Fabric frontend may be active." >> /resolve-private/collector-stderr
  exit 125
fi
if [ "${RESOLVE_BOUNDARY_FABRIC:-}" = "1" ]; then
  /usr/local/lib/resolve/boundary-fabric-sidecar.cjs \
    /resolve-private/input/plan.json /resolve-private/input/key \
    /resolve-private/boundary-fabric-receipt.json \
    /resolve-private/boundary-fabric-ready "${RESOLVE_BOUNDARY_RUN_ID:-fabric}" \
    >> /resolve-private/collector-stderr 2>&1 &
  fabric_pid=$!
  attempts=0
  while [ ! -f /resolve-private/boundary-fabric-ready ]; do
    if ! kill -0 "$fabric_pid" 2>/dev/null; then
      printf '%s\n' "Boundary Fabric exited before becoming ready." >> /resolve-private/collector-stderr
      printf '%s\n' 125 > /resolve-private/exit-code
      printf '%s\n' complete > /resolve-private/collector-complete
      if [ "${RESOLVE_SUPERVISOR_HOLD:-}" = "1" ]; then while :; do sleep 3600; done; fi
      exit 125
    fi
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 500 ]; then
      printf '%s\n' "Boundary Fabric did not become ready." >> /resolve-private/collector-stderr
      kill "$fabric_pid" 2>/dev/null || true
      printf '%s\n' 125 > /resolve-private/exit-code
      printf '%s\n' complete > /resolve-private/collector-complete
      if [ "${RESOLVE_SUPERVISOR_HOLD:-}" = "1" ]; then while :; do sleep 3600; done; fi
      exit 125
    fi
    sleep 0.01
  done
elif [ "${RESOLVE_BOUNDARY_TCP:-}" = "1" ]; then
  /usr/local/lib/resolve/boundary-tcp-sidecar.cjs \
    /resolve-private/input/plan.json /resolve-private/input/controls.json \
    /resolve-private/input/key /resolve-private/boundary-adapter-receipt.json \
    /resolve-private/boundary-adapter-ready "${RESOLVE_BOUNDARY_RUN_ID:-tcp}" \
    "${RESOLVE_BOUNDARY_CONNECTION_ID:-connection:tcp}" \
    >> /resolve-private/collector-stderr 2>&1 &
  fabric_pid=$!
  attempts=0
  while [ ! -f /resolve-private/boundary-adapter-ready ]; do
    if ! kill -0 "$fabric_pid" 2>/dev/null; then
      printf '%s\n' "TCP Boundary Fabric exited before becoming ready." >> /resolve-private/collector-stderr
      printf '%s\n' 125 > /resolve-private/exit-code
      printf '%s\n' complete > /resolve-private/collector-complete
      if [ "${RESOLVE_SUPERVISOR_HOLD:-}" = "1" ]; then while :; do sleep 3600; done; fi
      exit 125
    fi
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 500 ]; then
      printf '%s\n' "TCP Boundary Fabric did not become ready." >> /resolve-private/collector-stderr
      kill "$fabric_pid" 2>/dev/null || true
      printf '%s\n' 125 > /resolve-private/exit-code
      printf '%s\n' complete > /resolve-private/collector-complete
      if [ "${RESOLVE_SUPERVISOR_HOLD:-}" = "1" ]; then while :; do sleep 3600; done; fi
      exit 125
    fi
    sleep 0.01
  done
fi

if [ "${RESOLVE_SUPERVISOR_WAIT_FOR_RELEASE:-}" = "1" ]; then
  : > /resolve-private/namespace-ready
  while [ ! -f /resolve-private/release ]; do sleep 0.01; done
  RESOLVE_EXECUTION_TIMEOUT_MS=$(cat /resolve-private/release)
  export RESOLVE_EXECUTION_TIMEOUT_MS
  rm -f /resolve-private/namespace-ready /resolve-private/release
fi

# The target cannot modify this timer or its root-only record. Killing strace
# also kills its traced descendants (PTRACE_O_EXITKILL), including new sessions.
# Docker release/observation round trips do not enter this monotonic interval.
python3 -I -S - "$@" 3> /resolve-private/causal-events > /resolve-private/stdout 2> /resolve-private/stderr <<'PY'
import json, os, subprocess, sys, time
allowance = int(os.environ.pop('RESOLVE_EXECUTION_TIMEOUT_MS', '0'))
if not 1 <= allowance <= 900000:
    raise RuntimeError('Missing bounded guest execution allowance')
argv = ['strace', '--kill-on-exit', '--follow-forks', '--output-separately',
        # `all` retains socket endpoint tuples (the equivalent of strace -yy),
        # which the host needs to match one client connect to one server accept.
        # Path-only decoding cannot authenticate a cross-process causal edge.
        '--decode-fds=all', '--string-limit=4096',
        '--absolute-timestamps=format:unix,precision:ns', '--user=resolve',
        '--output=/resolve-private/trace', '--', *sys.argv[1:]]
started = time.monotonic_ns()
deadline = started + allowance * 1000000
tracer = subprocess.Popen(argv, stdin=subprocess.DEVNULL, pass_fds=(3,))
expired = False
try:
    tracer.wait(timeout=max(0, (deadline-time.monotonic_ns())/1000000000))
except subprocess.TimeoutExpired:
    expired = True
    tracer.kill()
    tracer.wait(timeout=5)
def live_tracees():
    live = 0
    for pid in os.listdir('/proc'):
        if not pid.isdigit(): continue
        try:
            with open('/proc/'+pid+'/status') as stream: status = stream.read()
            fields = dict(line.split(':', 1) for line in status.splitlines() if ':' in line)
            if '10001' in fields.get('Uid', '').split() and fields.get('State', '').strip()[:1] != 'Z': live += 1
        except FileNotFoundError: pass
    return live
cleanup_deadline = time.monotonic() + 5
live = live_tracees()
while live and time.monotonic() < cleanup_deadline:
    time.sleep(0.005)
    live = live_tracees()
finished = time.monotonic_ns()
expired = expired or finished >= deadline
timing = dict(schemaVersion=1, issuer='resolve-guest-execution@1',
              clock='CLOCK_MONOTONIC', allowanceMs=allowance,
              startedNs=str(started), finishedNs=str(finished),
              deadlineExceeded=expired, tracerReturnCode=tracer.returncode,
              liveTracees=live)
temporary = '/resolve-private/execution-timing.json.tmp'
with open(temporary, 'x') as stream:
    json.dump(timing, stream, separators=(',', ':'))
os.replace(temporary, '/resolve-private/execution-timing.json')
sys.exit(124 if expired else (tracer.returncode if tracer.returncode >= 0 else 128-tracer.returncode))
PY
status=$?
if [ -n "$fabric_pid" ]; then
  kill "$fabric_pid" 2>/dev/null || true
  wait "$fabric_pid" || true
fi
printf '%s\n' "$status" > /resolve-private/exit-code
printf '%s\n' complete > /resolve-private/collector-complete
if [ "${RESOLVE_SUPERVISOR_HOLD:-}" = "1" ]; then
  while :; do sleep 3600; done
fi
exit "$status"
