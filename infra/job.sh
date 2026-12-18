#!/usr/bin/env bash
# Durable background jobs for long runs (benchmark sweeps, app builds, corpora).
#
# Two bugs this fixes, both seen in practice:
#   1. A job started with bare `&`/detach dies when its launching shell exits.
#   2. A watcher that treats "process gone" as "finished" misreads a *killed*
#      job as done, silently leaving work half-complete.
#
# Here a job runs under nohup in its own session, and a wrapper records the
# real exit code to <name>.exit only when the command actually returns. So:
#   - running     : pid alive, no .exit file
#   - done 0      : .exit exists and is 0  (truly finished)
#   - failed <n>  : .exit exists and is non-zero
#   - DIED        : pid gone AND no .exit  (killed/crashed, NOT finished)
# "DIED" is the state the old watchers couldn't tell from "done".
#
# Usage:
#   infra/job.sh start <name> <command...>   # launch; prints nothing but the name
#   infra/job.sh status <name>               # running | done 0 | failed N | DIED
#   infra/job.sh wait <name> [poll_secs]     # block until terminal, print status
#   infra/job.sh log <name> [lines]          # tail the job's output
#   infra/job.sh stop <name>                 # terminate a running job
#   infra/job.sh list                        # all jobs and their states
# JOB_DIR overrides where state is kept (default: a per-repo .jobs dir).
set -uo pipefail
DIR="${JOB_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || echo .)/.jobs}"
mkdir -p "$DIR"
name_file() { printf '%s/%s' "$DIR" "$1"; }

# Kill a process AND all its descendants. Stopping only the recorded pid leaves
# the real workers alive: on Windows the pid is an MSYS wrapper whose native
# node child (and its headless Chromium children) outlive a plain `kill`, which
# is how runs orphaned browser trees that kept eating RAM. On Windows map the
# MSYS pid to its Windows pid and let taskkill reap the whole tree; elsewhere
# walk the children deepest-first.
kill_tree() {
  local p="$1"
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      local win; win="$(cat "/proc/$p/winpid" 2>/dev/null)"
      [ -n "$win" ] && { taskkill //PID "$win" //T //F >/dev/null 2>&1 || taskkill /PID "$win" /T /F >/dev/null 2>&1; }
      kill "$p" 2>/dev/null ;;
    *)
      local c; for c in $(pgrep -P "$p" 2>/dev/null); do kill_tree "$c"; done
      kill "$p" 2>/dev/null ;;
  esac
}

cmd="${1:-}"; shift || true
case "$cmd" in
  start)
    name="${1:-}"; shift || true
    [ -n "$name" ] && [ "$#" -gt 0 ] || { echo "usage: job.sh start <name> <command...>" >&2; exit 2; }
    base="$(name_file "$name")"
    if [ -f "$base.pid" ] && kill -0 "$(cat "$base.pid" 2>/dev/null)" 2>/dev/null; then
      echo "job '$name' is already running (pid $(cat "$base.pid"))" >&2; exit 3
    fi
    rm -f "$base.exit" "$base.pid" "$base.log"
    # setsid if present (own session, fully detached); else nohup. The inner
    # wrapper writes the real exit code only after the command returns.
    runner="nohup"; command -v setsid >/dev/null 2>&1 && runner="setsid"
    "$runner" bash -c '
      "$@"
      echo $? > "'"$base"'.exit"
    ' _ "$@" >"$base.log" 2>&1 &
    echo $! > "$base.pid"
    echo "$name"
    ;;
  status)
    name="${1:?name}"; base="$(name_file "$name")"
    if [ -f "$base.exit" ]; then
      code="$(cat "$base.exit")"; [ "$code" = 0 ] && echo "done 0" || echo "failed $code"
    elif [ -f "$base.pid" ] && kill -0 "$(cat "$base.pid" 2>/dev/null)" 2>/dev/null; then
      echo "running"
    else
      echo "DIED"   # gone with no exit record: killed or crashed, NOT finished
    fi
    ;;
  wait)
    name="${1:?name}"; poll="${2:-10}"; base="$(name_file "$name")"
    while :; do
      if [ -f "$base.exit" ]; then code="$(cat "$base.exit")"; [ "$code" = 0 ] && { echo "done 0"; exit 0; } || { echo "failed $code"; exit 1; }; fi
      if ! { [ -f "$base.pid" ] && kill -0 "$(cat "$base.pid" 2>/dev/null)" 2>/dev/null; }; then echo "DIED"; exit 1; fi
      sleep "$poll"
    done
    ;;
  log)   name="${1:?name}"; tail -n "${2:-40}" "$(name_file "$name").log" 2>/dev/null ;;
  stop)  name="${1:?name}"; base="$(name_file "$name")"; p="$(cat "$base.pid" 2>/dev/null)"; [ -n "$p" ] && kill_tree "$p"; echo "stopped $name" ;;
  list)
    for f in "$DIR"/*.pid; do [ -e "$f" ] || continue; n="$(basename "${f%.pid}")"; printf '%-28s %s\n' "$n" "$("$0" status "$n")"; done
    ;;
  *) echo "usage: job.sh {start|status|wait|log|stop|list}" >&2; exit 2 ;;
esac
