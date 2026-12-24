"""Runs control-runtime conformance vectors against the Python guest.

Usage: python3 run_control_vectors.py VECTOR.json...

Prints one JSON line per vector: {"name", "outcomes", "audit"}. `outcomes`
has one entry per step: null for steps without an expectation, otherwise
{"returns"|"throws"|"resolves"|"rejects"|"pending": value}. The Node test
compares them with the vector (see packages/contracts/conformance/README.md).
"""

import asyncio
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import worlds_controls as pc  # noqa: E402


def decode(value):
    if isinstance(value, list):
        return [decode(item) for item in value]
    if not isinstance(value, dict):
        return value
    if len(value) == 1 and isinstance(value.get("$nonJson"), str):
        kind = value["$nonJson"]
        if kind == "undefined":
            return pc.UNDEFINED
        if kind == "nan":
            return float("nan")
        if kind == "infinity":
            return float("inf")
        if kind == "function":
            return lambda: None
        if kind == "bigint":
            return 1j
        if kind == "cycle":
            cycle = {"name": "cycle"}
            cycle["self"] = cycle
            return cycle
        raise ValueError("unknown $nonJson " + kind)
    return {key: decode(item) for key, item in value.items()}


def encode(value):
    if isinstance(value, pc.ControlReference):
        return {"$controlReference": True}
    if value is pc.UNDEFINED:
        return {"$undefined": True}
    if isinstance(value, (list, tuple)):
        return [encode(item) for item in value]
    if isinstance(value, dict):
        return {key: encode(item) for key, item in value.items()}
    return value


def message(error):
    return str(error)


def awaitable(value):
    return asyncio.isfuture(value) or isinstance(value, pc._SettledAwaitable)


class Temporal(object):
    def __init__(self):
        self.released = set()
        self.gates = {}

    def wait(self, gate):
        future = asyncio.get_running_loop().create_future()
        if gate in self.released:
            future.set_result(None)
        else:
            self.gates.setdefault(gate, []).append(future)
        return future

    def release(self, gate):
        self.released.add(gate)
        for future in self.gates.pop(gate, []):
            if not future.done():
                future.set_result(None)


async def settle(handle):
    try:
        return {"resolves": encode(await handle)}
    except Exception as error:  # noqa: BLE001
        return {"rejects": message(error)}


async def run_vector(vector):
    temporal = Temporal() if vector["temporal"] else None
    now_ms = None
    if vector["now"] is not None:
        fixed = pc._iso_ms(vector["now"])
        now_ms = lambda: fixed  # noqa: E731
    controls = pc.create_controls(vector["plan"], None, temporal, now_ms)
    names = {}
    handles = {}
    outcomes = []
    for step in vector["calls"]:
        op = step["op"]
        outcome = None
        if op == "enter":
            controls.enter(step["stageId"], step["causes"])
        elif op == "release":
            temporal.release(step["gate"])
        elif op == "turns":
            for _turn in range(step["count"]):
                await asyncio.sleep(0)
        elif op == "mutate":
            target = names[step["target"]]
            for part in step["path"][:-1]:
                target = target[part]
            target[step["path"][-1]] = json.loads(json.dumps(step["value"]))
        elif op == "hydrate":
            try:
                if "stageId" in step:
                    value = controls.hydrate(step["value"], step["stageId"], step.get("causes", []))
                else:
                    value = controls.hydrate(step["value"])
                names[step["as"]] = value
                outcome = {"returns": encode(value)}
            except Exception as error:  # noqa: BLE001
                outcome = {"throws": message(error)}
        elif op == "call":
            result = None
            try:
                if step["target"] not in names:
                    raise KeyError("vector names unknown reference " + step["target"])
                callee = names[step["target"]]
                for part in step["path"]:
                    callee = callee[int(part)] if isinstance(callee, list) else callee[part]
                args = decode(step["arguments"])
                result = pc.construct(callee, *args) if step.get("construct") else callee(*args)
                outcome = {"promise": result} if awaitable(result) else {"returns": result}
            except Exception as error:  # noqa: BLE001
                outcome = {"throws": message(error)}
            if "promise" in outcome:
                if step.get("handle"):
                    handles[step["handle"]] = outcome["promise"]
                    outcome = {"pending": True}
                else:
                    try:
                        resolved = await outcome["promise"]
                        outcome = {"resolves": resolved}
                    except Exception as error:  # noqa: BLE001
                        outcome = {"rejects": message(error)}
            if step.get("as") and "returns" in outcome:
                names[step["as"]] = outcome["returns"]
            if step.get("as") and "resolves" in outcome:
                names[step["as"]] = outcome["resolves"]
            outcome = {key: encode(value) if key in ("returns", "resolves") else value for key, value in outcome.items()}
        elif op == "await":
            handle = handles[step["handle"]]
            try:
                resolved = await handle
                outcome = {"resolves": encode(resolved)}
                if step.get("as"):
                    names[step["as"]] = resolved
            except Exception as error:  # noqa: BLE001
                outcome = {"rejects": message(error)}
        outcomes.append(outcome)
    audit = controls.audit()
    for handle in handles.values():
        if asyncio.isfuture(handle) and not handle.done():
            handle.cancel()
        elif asyncio.isfuture(handle) and not handle.cancelled():
            handle.exception()
    return outcomes, audit


def main(paths):
    for file_path in paths:
        with open(file_path, "r", encoding="utf-8") as handle:
            vector = json.load(handle)
        outcomes, audit = asyncio.run(run_vector(vector))
        line = pc.js_json({"name": vector["name"], "outcomes": outcomes, "audit": audit})
        sys.stdout.write(line + "\n")


if __name__ == "__main__":
    main(sys.argv[1:])
