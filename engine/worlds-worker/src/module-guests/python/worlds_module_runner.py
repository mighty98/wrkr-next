"""Enters one function of a Python module world and records what it returned.

python3 worlds_module_runner.py ROOT ENTRY_PATH SYMBOL

The guest is already installed by sitecustomize. The entry module is imported
by its path under ROOT, the function is called with the plan's arguments
(control markers become references), a coroutine is run to completion, and the
result is written with the guest audit.
"""

import asyncio
import importlib
import inspect
import json
import os
import sys

import worlds_controls
import worlds_module_guest


def module_name(root, entry_path):
    absolute = os.path.realpath(os.path.join(root, entry_path))
    roots = [os.path.realpath(root)]
    source = os.path.join(root, "src")
    if os.path.isdir(source):
        roots.insert(0, os.path.realpath(source))
    for base in roots:
        if absolute.startswith(base + os.sep):
            relative = os.path.relpath(absolute, base)[:-3]
            parts = relative.split(os.sep)
            if parts[-1] == "__init__":
                parts = parts[:-1]
            if base not in sys.path:
                sys.path.insert(0, base)
            return ".".join(parts)
    raise ValueError("The entry is outside the repository root.")


def result_value(value):
    text = worlds_controls.js_json(value)
    if text is worlds_controls.UNDEFINED:
        return {"completed": True, "value": None, "error": None}
    try:
        worlds_controls.canonical_json(value)
    except (TypeError, ValueError):
        return {"completed": False, "value": None, "error": "The entry returned a value that is not JSON: %s." % type(value).__name__}
    return {"completed": True, "value": json.loads(text), "error": None}


def main(root, entry_path, symbol):
    world_path = os.environ["WORLDS_MODULE_WORLD"]
    with open(world_path, "r", encoding="utf-8") as handle:
        world = json.load(handle)
    controls = worlds_module_guest.controls()
    result = None
    try:
        module = importlib.import_module(module_name(root, entry_path))
        target = getattr(module, symbol)
        controls.enter("execute")
        arguments = controls.hydrate(world["arguments"])
        if inspect.iscoroutinefunction(target):
            value = asyncio.run(target(*arguments))
        else:
            value = target(*arguments)
            if inspect.iscoroutine(value):
                value = asyncio.run(value)
        result = result_value(value)
    except Exception as error:  # noqa: BLE001 - the product's failure is the observation
        result = {"completed": False, "value": None, "error": "%s: %s" % (type(error).__name__, error)}
    worlds_module_guest.write_audit(result)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3])
