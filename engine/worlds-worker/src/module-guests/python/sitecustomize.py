"""Starts the Worlds module world guest in every Python process of the world."""

import os
import sys

_world = os.environ.get("WORLDS_MODULE_WORLD")
_plan = os.environ.get("WORLDS_MODULE_PLAN")
if _world:
    import worlds_module_guest

    worlds_module_guest.install(_world)
elif _plan and os.path.exists(_plan):
    # A module tier of a CLI or service: the host's guest plan, with the binding hints discovery proved.
    import worlds_module_guest

    worlds_module_guest.install_tier(_plan, os.environ.get("WORLDS_MODULE_BINDINGS"), os.environ.get("WORLDS_MODULE_ROOT") or os.getcwd(), os.environ["WORLDS_MODULE_AUDIT"])

# Keep the image's own sitecustomize, if it has one further down the path.
_here = os.path.dirname(os.path.abspath(__file__))
for _entry in sys.path:
    _candidate = os.path.join(_entry or ".", "sitecustomize.py")
    if os.path.abspath(_entry or ".") != _here and os.path.isfile(_candidate):
        with open(_candidate, "rb") as _handle:
            exec(compile(_handle.read(), _candidate, "exec"), {"__name__": "sitecustomize", "__file__": _candidate})
        break
