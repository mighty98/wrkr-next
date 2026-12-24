"""Resolve's read-only Python runtime lens. Emits hashes, never app values."""
import atexit
import hashlib
import json
import os
import sys
import subprocess
import time
import random
import secrets
import threading

PREFIX = b"@@RESOLVE_CAUSAL_V1@@ "
_runtime_entrypoint = (sys.argv[0][len("/work/"):] if sys.argv and sys.argv[0].startswith("/work/") else sys.argv[0] if sys.argv and sys.argv[0] and not sys.argv[0].startswith("-") and not os.path.isabs(sys.argv[0]) else None)
ENTRYPOINT = _runtime_entrypoint or os.environ.get("RESOLVE_CAUSAL_ENTRYPOINT")
OPERATION = os.environ.get("RESOLVE_CAUSAL_OPERATION")
CAUSAL_FD = int(os.environ.get("RESOLVE_CAUSAL_FD", "2"))
DETERMINISTIC = os.environ.get("RESOLVE_RUNTIME_API_VIRTUALIZATION") == "1"
try:
    CONTROLS = json.loads(os.environ.get("RESOLVE_CAUSAL_CONTROLS", "{}"))
except Exception as error:
    raise RuntimeError("Resolve Python causal hook has invalid controls") from error
if not ENTRYPOINT or not OPERATION or not isinstance(CONTROLS, dict):
    raise RuntimeError("Resolve Python causal hook lacks its host-owned coordinate")

_sequence = 0
_previous = None
_output = bytearray()
try:
    _stdout_is_ipc = os.readlink("/proc/self/fd/1").startswith(("pipe:", "socket:"))
except OSError:
    _stdout_is_ipc = False

def _sha(value):
    return hashlib.sha256(value).hexdigest()

if DETERMINISTIC:
    _seed = bytes.fromhex(os.environ.get("RESOLVE_RUNTIME_API_SEED", ""))
    _epoch_ms = int(os.environ.get("RESOLVE_RUNTIME_API_EPOCH_MS", "0"))
    if len(_seed) != 32 or _epoch_ms <= 0:
        raise RuntimeError("Resolve runtime API virtualization hook lacks its host coordinate")
    _counter = 0
    def _deterministic_bytes(size):
        global _counter
        output = bytearray()
        while len(output) < size:
            output.extend(hashlib.sha256(_seed + _counter.to_bytes(8, "big")).digest())
            _counter += 1
        return bytes(output[:size])
    time.time = lambda: _epoch_ms / 1000
    time.time_ns = lambda: _epoch_ms * 1000000
    time.monotonic = time.perf_counter = lambda: _epoch_ms / 1000
    time.monotonic_ns = time.perf_counter_ns = lambda: _epoch_ms * 1000000
    random.seed(int.from_bytes(_seed, "big"))
    os.urandom = _deterministic_bytes
    secrets.token_bytes = _deterministic_bytes
    threading.Thread.start = lambda self: (_ for _ in ()).throw(RuntimeError("Resolve runtime API virtualization rejects threads; select a scheduler-capable backend"))
    if hasattr(os, "fork"):
        os.fork = lambda: (_ for _ in ()).throw(RuntimeError("Resolve runtime API virtualization rejects fork; select a record/replay backend"))
    os.write(CAUSAL_FD, b'@@RESOLVE_RUNTIME_V1@@ {"runtime":"python","mode":"runtime-api-virtualization-v1","entrypoint":' + json.dumps(ENTRYPOINT).encode("utf-8") + b'}\n')

def _emit(kind, **fields):
    global _sequence, _previous
    identity = f"python-hook:{os.getpid()}:{_sequence}"
    parents = [_previous] if _previous else []
    event = {
        "id": identity, "sequence": _sequence, "causalParentIds": parents,
        "causalParentBasis": {parent: "program-order" for parent in parents},
        "processId": str(os.getpid()), "threadOrTaskId": None,
        "operationId": OPERATION, "transactionId": None, "kind": kind,
        "objectIdentity": None, "authority": None,
        "source": {"path": ENTRYPOINT, "line": 1},
        "sourceMapping": "host-runtime-hook", "inputSha256": None,
        "outputSha256": None, "stateBeforeSha256": None,
        "stateAfterSha256": None, "stateObservation": "none",
        "controlValues": CONTROLS,
    }
    event.update(fields)
    os.write(CAUSAL_FD, PREFIX + json.dumps(event, separators=(",", ":"), sort_keys=True).encode("utf-8") + b"\n")
    _previous = identity
    _sequence += 1

class _ObservedStdout:
    def __init__(self, target):
        self._target = target
    def write(self, value):
        encoded = value.encode(self._target.encoding or "utf-8", errors="replace")
        _output.extend(encoded)
        if _stdout_is_ipc and encoded:
            _emit("ipc-send", objectIdentity=f"process-stdout:{os.getpid()}", authority="resolve-process-ipc@1", outputSha256=_sha(encoded))
        _emit("observable", outputSha256=_sha(_output))
        return self._target.write(value)
    def __getattr__(self, name):
        return getattr(self._target, name)

_emit("entry", inputSha256=_sha(json.dumps(sys.argv[1:], separators=(",", ":")).encode("utf-8")))
sys.stdout = _ObservedStdout(sys.stdout)

_original_popen = subprocess.Popen
def _observed_popen(*args, **kwargs):
    if DETERMINISTIC:
        raise RuntimeError("Resolve deterministic Python world rejects subprocess; select a record/replay backend")
    kwargs["pass_fds"] = tuple(sorted(set(kwargs.get("pass_fds", ())) | {CAUSAL_FD}))
    kwargs["close_fds"] = True
    return _original_popen(*args, **kwargs)
subprocess.Popen = _observed_popen

@atexit.register
def _finish():
    if not _output:
        _emit("observable", outputSha256=_sha(_output))
    _emit("exit")
