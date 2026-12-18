# Loaded by Orca's Python (PYTHONPATH=/sr/pyhook in session.sh only): open
# Orca's debug log line-buffered, so the agent sees each line as soon as Orca
# writes it (it marks the end of each key event; see agent.mjs sync()).
import builtins

_open = builtins.open


def _line_buffered_open(file, mode="r", buffering=-1, *args, **kwargs):
    if isinstance(file, str) and file.endswith("orca-debug.log") and any(m in mode for m in "wa"):
        buffering = 1
    return _open(file, mode, buffering, *args, **kwargs)


builtins.open = _line_buffered_open
