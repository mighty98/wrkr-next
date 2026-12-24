"""Worlds control runtime for Python guests.

A port of packages/contracts/src/controls.mjs. It stands in for one cut module
binding and answers the product's calls from an admitted control plan, then
reports an audit. It must reproduce every vector in
packages/contracts/conformance/control-runtime exactly; see the README there.

Only the standard library is used, so the guest runs in any CPython >= 3.8.
"""

import asyncio
import copy
import decimal
import hashlib
import math
import re
import time

__all__ = ["create_controls", "ControlReference", "construct", "canonical_json", "js_json", "UNDEFINED"]

_SEGMENT = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")


class _Undefined(object):
    """JavaScript `undefined`: an absent value that is not JSON."""

    _instance = None

    def __new__(cls):
        if cls._instance is None:
            cls._instance = object.__new__(cls)
        return cls._instance

    def __repr__(self):
        return "UNDEFINED"


UNDEFINED = _Undefined()


class ControlError(Exception):
    """Raised to the product when a controlled boundary refuses or fails a call."""


# ---------------------------------------------------------------------------
# JSON text exactly as ECMAScript JSON.stringify writes it.

def _number_text(value):
    if isinstance(value, bool):
        raise TypeError("boolean is not a number")
    if isinstance(value, int):
        if abs(value) <= 2 ** 53:
            return str(value)
        value = float(value)
    if not math.isfinite(value):
        raise ValueError("non-finite number")
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    digits_tuple = decimal.Decimal(repr(abs(value))).normalize().as_tuple()
    digits = "".join(str(d) for d in digits_tuple.digits)
    k = len(digits)
    n = digits_tuple.exponent + k
    if k <= n <= 21:
        text = digits + "0" * (n - k)
    elif 0 < n <= 21:
        text = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        text = "0." + "0" * (-n) + digits
    else:
        exponent = n - 1
        mantissa = digits[0] + ("." + digits[1:] if k > 1 else "")
        text = mantissa + "e" + ("+" if exponent >= 0 else "-") + str(abs(exponent))
    return sign + text


_ESCAPES = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def _string_text(value):
    out = ['"']
    for char in value:
        code = ord(char)
        if char in _ESCAPES:
            out.append(_ESCAPES[char])
        elif code < 0x20 or 0xD800 <= code <= 0xDFFF:
            out.append("\\u%04x" % code)
        else:
            out.append(char)
    out.append('"')
    return "".join(out)


def _utf16_key(text):
    return text.encode("utf-16-be", "surrogatepass")


def utf16_length(text):
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _is_object(value):
    return isinstance(value, dict)


def _is_array(value):
    return isinstance(value, (list, tuple))


def js_json(value, sort_keys=False):
    """JSON.stringify(value). Returns UNDEFINED where JSON.stringify returns undefined."""
    seen = set()

    def visit(item, in_array):
        if item is None:
            return "null"
        if item is True:
            return "true"
        if item is False:
            return "false"
        if isinstance(item, (int, float)):
            return _number_text(item) if math.isfinite(item) else "null"
        if isinstance(item, str):
            return _string_text(item)
        if _is_array(item):
            if id(item) in seen:
                raise TypeError("cyclic value")
            seen.add(id(item))
            parts = []
            for element in item:
                text = visit(element, True)
                parts.append("null" if text is UNDEFINED else text)
            seen.discard(id(item))
            return "[" + ",".join(parts) + "]"
        if _is_object(item):
            if id(item) in seen:
                raise TypeError("cyclic value")
            seen.add(id(item))
            keys = list(item.keys())
            if sort_keys:
                keys.sort(key=_utf16_key)
            parts = []
            for key in keys:
                text = visit(item[key], False)
                if text is not UNDEFINED:
                    parts.append(_string_text(str(key)) + ":" + text)
            seen.discard(id(item))
            return "{" + ",".join(parts) + "}"
        if item is UNDEFINED or callable(item):
            return UNDEFINED
        raise TypeError("value is not JSON")

    return visit(value, False)


def canonical_json(value):
    """Canonical JSON (sorted keys, ECMAScript numbers); raises for anything that is not JSON."""
    seen = set()

    def visit(item):
        if item is None or isinstance(item, (bool, str)):
            return item
        if isinstance(item, (int, float)):
            if isinstance(item, float) and not math.isfinite(item):
                raise ValueError("replay input is not canonical JSON")
            return item
        if _is_array(item) or _is_object(item):
            if id(item) in seen:
                raise ValueError("replay input contains a cycle")
            seen.add(id(item))
            if _is_array(item):
                result = [visit(element) for element in item]
            else:
                result = {}
                for key in sorted(item.keys(), key=lambda k: _utf16_key(str(k))):
                    if not isinstance(key, str):
                        raise ValueError("replay input is not canonical JSON")
                    result[key] = visit(item[key])
            seen.discard(id(item))
            return result
        raise ValueError("replay input is not canonical JSON")

    encoded = js_json(visit(value), sort_keys=True)
    if encoded is UNDEFINED:
        raise ValueError("replay input is not canonical JSON")
    return encoded


def _digest(value):
    return hashlib.sha256(canonical_json(value).encode("utf-8", "surrogatepass")).hexdigest()


def _shape(value, depth=0):
    if depth >= 8:
        return "depth-limit"
    if value is None:
        return "null"
    if _is_array(value):
        return {"type": "array", "length": len(value), "items": [_shape(item, depth + 1) for item in value]}
    if _is_object(value):
        return {"type": "object", "fields": [{"name": name, "shape": _shape(value[name], depth + 1)} for name in sorted(value.keys(), key=_utf16_key)]}
    if isinstance(value, str):
        return {"type": "string", "length": utf16_length(value)}
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number" if math.isfinite(value) else "non-finite-number"
    return "undefined" if value is UNDEFINED else "object"


def _clone(value):
    if isinstance(value, ControlReference):
        return value
    return copy.deepcopy(value)


def _iso_ms(text):
    """Milliseconds since the epoch of an ISO 8601 instant (Date.parse)."""
    import datetime
    normalized = text.replace("Z", "+00:00")
    try:
        parsed = datetime.datetime.fromisoformat(normalized)
    except ValueError:
        return float("nan")
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    return parsed.timestamp() * 1000.0


# ---------------------------------------------------------------------------
# References.

class ControlReference(object):
    """A stand-in for one cut binding or a value under it. Never awaitable."""

    __slots__ = ("_pw_runtime", "_pw_id", "_pw_path", "_pw_bound")

    def __init__(self, runtime, control_id, path, bound):
        object.__setattr__(self, "_pw_runtime", runtime)
        object.__setattr__(self, "_pw_id", control_id)
        object.__setattr__(self, "_pw_path", tuple(path))
        object.__setattr__(self, "_pw_bound", bound)

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        return self._pw_runtime._child(self, name)

    def __getitem__(self, name):
        return self._pw_runtime._child(self, name)

    def __call__(self, *args, **kwargs):
        runtime = self._pw_runtime
        if kwargs:
            args = args + (dict(kwargs),)
        return runtime._invoke(self._pw_id, ".".join(self._pw_path) if self._pw_path else "$call", list(args), self._pw_bound)

    def __setattr__(self, name, value):
        raise AttributeError("controlled references are read-only")

    def __repr__(self):
        return "<worlds control %s%s>" % (self._pw_id, "." + ".".join(self._pw_path) if self._pw_path else "")

    def __deepcopy__(self, memo):
        return self


def construct(reference, *args):
    """Constructs through a reference: the operation is its path plus `$new`.

    Python product code has no construct operation (instantiating a class is a
    call); this exists for the conformance vectors and for adapters whose
    language does.
    """
    runtime = reference._pw_runtime
    result = runtime._invoke(reference._pw_id, ".".join(reference._pw_path + ("$new",)), list(args), reference._pw_bound)
    if not (isinstance(result, (dict, list, ControlReference)) or asyncio.isfuture(result)):
        raise TypeError("construct did not produce an object")
    return result


# ---------------------------------------------------------------------------
# The runtime.

class _Controls(object):
    def __init__(self, plan, next_sequence=None, temporal=None, now_ms=None):
        self.plan = plan
        self.ports = {}
        for port in (plan or {}).get("ports", []) if isinstance(plan, dict) else []:
            self.ports[port["id"]] = port
        self.attempts = {}
        self.events = []
        self.unexpected = []
        self.states = {}
        self.queues = {}
        self._local = [0]
        self._sequence = next_sequence
        self.temporal = temporal
        self.now_ms = now_ms or (lambda: time.time() * 1000.0)
        self.context = {"stageId": "execute", "causes": []}
        # Called after every recorded call, so a long-running guest can persist its audit.
        self.on_record = None
        # A guest whose world runs in several processes (a server's workers) sets `shared`:
        # it runs each call and each later completion with the one shared state loaded,
        # and saves it after, under one lock, so every process answers from one plan and
        # one call sequence.
        self.shared = None

    def export_state(self):
        """The runtime's data, for a guest that shares it between processes."""
        return {"attempts": [[key[0], key[1], value] for key, value in self.attempts.items()], "events": self.events, "unexpected": self.unexpected,
                "states": self.states, "queues": self.queues, "local": self._local[0]}

    def import_state(self, state):
        self.attempts = {(item[0], item[1]): item[2] for item in state["attempts"]}
        self.events = state["events"]
        self.unexpected = state["unexpected"]
        self.states = state["states"]
        self.queues = state["queues"]
        self._local[0] = state["local"]

    def _recorded(self):
        if self.on_record is not None:
            self.on_record()

    def sequence(self):
        if self._sequence is not None:
            return self._sequence()
        value = self._local[0]
        self._local[0] += 1
        return value

    def _kind(self, control_id):
        port = self.ports.get(control_id)
        return port["kind"] if port else "unknown"

    def _child(self, reference, name):
        path = reference._pw_path
        bound = reference._pw_bound
        if not isinstance(name, str) or not _SEGMENT.match(name) or len(path) >= 6:
            seq = self.sequence()
            self.unexpected.append({"callSequence": seq, "completionSequence": self.sequence(), "stageId": bound["stageId"], "causes": _clone(bound["causes"]),
                                    "controlId": reference._pw_id, "kind": self._kind(reference._pw_id), "operation": ".".join(path + (str(name),)), "error": "invalid operation path"})
            raise ControlError("Invalid controlled operation path for %s." % reference._pw_id)
        return ControlReference(self, reference._pw_id, path + (name,), bound)

    def _record_unexpected(self, entry):
        entry = dict(entry)
        entry["callSequence"] = self.sequence()
        entry["completionSequence"] = self.sequence()
        self.unexpected.append(entry)

    def _invoke(self, control_id, operation_name, args, bound):
        if self.shared is not None:
            return self.shared(lambda: self._invoke_recorded(control_id, operation_name, args, bound))
        try:
            return self._invoke_recorded(control_id, operation_name, args, bound)
        finally:
            self._recorded()

    def _invoke_recorded(self, control_id, operation_name, args, bound):
        base = {"stageId": bound["stageId"], "causes": _clone(bound["causes"]), "controlId": control_id}
        try:
            argument_digest = _digest(args)
        except (ValueError, TypeError, RecursionError):
            self._record_unexpected(dict(base, operation=operation_name, error="arguments not canonical JSON"))
            raise ControlError("Controlled operation arguments are not canonical JSON: %s.%s." % (control_id, operation_name))
        port = self.ports.get(control_id)
        operations = port.get("operations") if port else None
        operation = operations.get(operation_name) if isinstance(operations, dict) and operation_name in operations else None
        if port is None or operation is None or not operation_name:
            self._record_unexpected(dict(base, kind=port["kind"] if port else "unknown", operation=operation_name, argumentDigest=argument_digest, argumentShape=_shape(args), error="operation not declared"))
            raise ControlError("Unexpected controlled operation: %s.%s" % (control_id, operation_name or "<root>"))
        key = (control_id, operation_name)
        attempt = self.attempts.get(key, 0) + 1
        self.attempts[key] = attempt
        outcomes = operation.get("outcomes", [])
        outcome = outcomes[attempt - 1] if attempt - 1 < len(outcomes) else None
        calibration = None
        mode = operation.get("mode")
        blocked = dict(base, kind=port["kind"], operation=operation_name, attempt=attempt, argumentDigest=argument_digest, argumentShape=_shape(args))
        if operation.get("replay"):
            replay = operation["replay"]
            try:
                if _iso_ms(replay["validUntil"]) <= self.now_ms():
                    raise ValueError("calibrated replay expired")
                matches = [entry for entry in replay["tape"]["entries"] if entry["inputDigest"] == argument_digest]
                if not matches:
                    raise ValueError("no exact calibrated replay input")
                if any(canonical_json(entry["outcome"]) != canonical_json(matches[0]["outcome"]) for entry in matches):
                    raise ValueError("calibrated replay is ambiguous")
                recorded = matches[0]["outcome"]
                if recorded["kind"] == "return":
                    outcome = {"kind": "return", "value": _clone(recorded["value"]), "committed": True, "ticks": 0}
                else:
                    value = recorded.get("value")
                    outcome = {"kind": "throw", "error": value if isinstance(value, str) else js_json(value), "ambiguity": "clear-failure", "ticks": 0}
                calibration = {"profileId": replay["tape"]["profileId"], "receiptDigest": replay["receiptDigest"], "inputDigest": argument_digest, "validUntil": replay["validUntil"]}
            except Exception as cause:  # noqa: BLE001 - every replay failure blocks the call
                message = str(cause) if isinstance(cause, ValueError) else "calibrated replay failed"
                self._record_unexpected(dict(blocked, error=message))
                return self._fail(mode, ControlError("Calibrated boundary %s.%s blocked: %s." % (control_id, operation_name, message)))
        if outcome is None:
            self._record_unexpected(dict(blocked, error="control plan exhausted"))
            return self._fail(mode, ControlError("Control plan exhausted for %s.%s." % (control_id, operation_name)))
        deferred = outcome if outcome.get("kind") == "defer" else None
        if deferred is not None:
            inner = deferred.get("outcome")
            if mode != "async" or self.temporal is None or not isinstance(deferred.get("gate"), str) or not isinstance(inner, dict) or inner.get("kind") not in ("return", "throw"):
                raise ControlError("Deferred control requires the owned temporal runtime")
            outcome = inner
        kind = outcome["kind"]
        if kind == "return":
            committed = outcome.get("committed")
        elif kind == "throw":
            committed = outcome.get("ambiguity") == "commit-with-response-lost"
        elif kind == "state":
            committed = outcome.get("action") != "get"
        else:
            committed = True
        event = dict(base)
        event = {"callSequence": self.sequence(), "completionSequence": None, "stageId": base["stageId"], "causes": base["causes"], "controlId": control_id, "kind": port["kind"],
                 "operation": operation_name, "attempt": attempt, "argumentDigest": argument_digest, "argumentShape": _shape(args), "outcome": kind,
                 "ambiguity": outcome.get("ambiguity"), "committed": committed, "value": _clone(outcome.get("value")) if kind == "return" else None,
                 "error": outcome.get("error") if kind == "throw" else None, "calibration": calibration}
        if deferred is not None:
            event["deferredGate"] = deferred["gate"]
        self.events.append(event)
        index = len(self.events) - 1

        def complete_here():
            # The event by its index: a shared state is reloaded between the call and its completion.
            try:
                return self._apply(control_id, operation_name, outcome, args, bound, self.events[index])
            except Exception:
                if kind != "throw":
                    self._record_unexpected(dict(base, kind=port["kind"], operation=operation_name, attempt=attempt, argumentDigest=argument_digest, error="controlled outcome could not be applied"))
                raise

        def complete():
            return self.shared(complete_here) if self.shared is not None else complete_here()

        if mode == "sync":
            return complete()
        return self._schedule(complete, int(outcome.get("ticks") or 0), deferred["gate"] if deferred is not None else None, event, base, port, operation_name, attempt, argument_digest)

    def _fail(self, mode, error):
        if mode == "sync":
            raise error
        loop = _running_loop()
        future = loop.create_future() if loop is not None else _SettledAwaitable()
        future.set_exception(error)
        return future

    def _schedule(self, complete, ticks, gate, event, base, port, operation_name, attempt, argument_digest):
        loop = _running_loop()
        if loop is None:
            future = _SettledAwaitable()
            if gate is not None or ticks:
                event["completionSequence"] = self.sequence()
                self._record_unexpected(dict(base, kind=port["kind"], operation=operation_name, attempt=attempt, argumentDigest=argument_digest, error="controlled outcome could not be applied"))
                future.set_exception(ControlError("An async controlled operation with ticks needs a running event loop."))
                return future
        else:
            future = loop.create_future()

        def finish():
            # The outcome applies even when the product stopped waiting (a cancelled future).
            try:
                value = complete()
            except Exception as cause:  # noqa: BLE001 - the product sees the failure
                if not future.done():
                    future.set_exception(cause)
                self._recorded()
                return
            self._recorded()
            if not future.done():
                future.set_result(value)

        def step(remaining):
            if remaining <= 0:
                finish()
            else:
                loop.call_soon(step, remaining - 1)

        if gate is not None:
            waiter = self.temporal.wait(gate)
            if asyncio.isfuture(waiter):
                waiter.add_done_callback(lambda _done: step(ticks))
            else:
                waiter(lambda: step(ticks))
        else:
            step(ticks)
        return future

    def _apply(self, control_id, operation_name, outcome, args, bound, event):
        event["completionSequence"] = self.sequence()
        kind = outcome["kind"]
        if kind == "throw":
            raise ControlError(outcome["error"])
        if kind == "state":
            state = self.states.setdefault(control_id, {})
            key = js_json(self._resolve(outcome.get("key", UNDEFINED), args))
            if key is UNDEFINED or utf16_length(key) > 8192:
                raise ControlError("Controlled state key is invalid for %s.%s." % (control_id, operation_name))
            action = outcome.get("action")
            if action == "put":
                value = self._resolve(outcome.get("value", UNDEFINED), args)
                state[key] = _clone(value)
                event["value"] = _clone(value)
                return _clone(value)
            if action == "get":
                value = _clone(state[key]) if key in state else None
                event["value"] = _clone(value)
                return value
            existed = key in state
            state.pop(key, None)
            event["value"] = existed
            return existed
        if kind == "queue":
            channels = self.queues.setdefault(control_id, {})
            channel = js_json(self._resolve(outcome.get("channel", UNDEFINED), args))
            if channel is UNDEFINED or utf16_length(channel) > 8192:
                raise ControlError("Controlled queue channel is invalid for %s.%s." % (control_id, operation_name))
            messages = channels.setdefault(channel, [])
            if outcome.get("action") == "publish":
                value = self._resolve(outcome.get("value", UNDEFINED), args)
                for _copy in range(int(outcome.get("copies", 0))):
                    messages.append(_clone(value))
                event["value"] = _clone(value)
                return _clone(value)
            value = messages.pop(0) if messages else None
            event["value"] = _clone(value)
            return _clone(value)
        return self._hydrate_value(_clone(outcome.get("value")), bound)

    def _resolve(self, value, args):
        if _is_array(value):
            return [self._resolve(item, args) for item in value]
        if not _is_object(value):
            return value
        index = value.get("$arg", None)
        if "$arg" in value and _js_integer(index) and all(key in ("$arg", "path") for key in value):
            index = int(index)
            selected = args[index] if 0 <= index < len(args) else UNDEFINED
            for part in value.get("path") or []:
                selected = _select(selected, part)
            return _clone(selected)
        return {key: self._resolve(item, args) for key, item in value.items()}

    def _hydrate_value(self, value, bound):
        if _is_array(value):
            return [self._hydrate_value(item, bound) for item in value]
        if not _is_object(value):
            return value
        if len(value) == 1 and isinstance(value.get("$control"), str):
            if value["$control"] not in self.ports:
                raise ControlError("Unknown controlled port: %s" % value["$control"])
            return ControlReference(self, value["$control"], (), bound)
        return {key: self._hydrate_value(item, bound) for key, item in value.items()}

    # Public API -------------------------------------------------------------

    def hydrate(self, value, stage_id=None, causes=None):
        if stage_id is None:
            stage_id = self.context["stageId"]
            causes = self.context["causes"]
        return self._hydrate_value(value, {"stageId": stage_id, "causes": _clone(causes if causes is not None else [])})

    def enter(self, stage_id, causes=None):
        self.context = {"stageId": stage_id, "causes": _clone(causes or [])}

    def audit(self):
        unused = []
        for port in (self.plan or {}).get("ports", []) if isinstance(self.plan, dict) else []:
            for name, operation in port["operations"].items():
                if operation.get("replay"):
                    continue
                used = self.attempts.get((port["id"], name), 0)
                if used < len(operation.get("outcomes", [])):
                    unused.append({"controlId": port["id"], "operation": name, "remainingOutcomes": len(operation["outcomes"]) - used})
        pending = [{"controlId": e["controlId"], "operation": e["operation"], "attempt": e["attempt"], "stageId": e["stageId"], "callSequence": e["callSequence"]}
                   for e in self.events if e["completionSequence"] is None]
        return {"events": _clone(self.events), "unused": unused, "unexpected": _clone(self.unexpected), "pending": pending}


def _js_integer(value):
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and math.isfinite(value) and value == int(value)


def _select(selected, part):
    """JavaScript `part in selected` followed by `selected[part]`."""
    if isinstance(selected, dict):
        key = part if isinstance(part, str) else js_json(part) if not isinstance(part, str) else part
        if isinstance(part, (int, float)) and not isinstance(part, bool):
            key = _number_text(part)
        if key in selected:
            return selected[key]
    elif isinstance(selected, list):
        text = part if isinstance(part, str) else (_number_text(part) if isinstance(part, (int, float)) and not isinstance(part, bool) else None)
        if text == "length":
            return len(selected)
        if text is not None and re.match(r"^(0|[1-9][0-9]*)$", text) and int(text) < len(selected):
            return selected[int(text)]
    raise ControlError("Controlled state argument reference is invalid.")


def _running_loop():
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


class _SettledAwaitable(object):
    """An awaitable already settled at call time, for calls made outside an event loop."""

    def __init__(self):
        self._done = False
        self._value = None
        self._error = None

    def set_result(self, value):
        self._done, self._value = True, value

    def set_exception(self, error):
        self._done, self._error = True, error

    def __await__(self):
        if self._error is not None:
            raise self._error
        return self._value
        yield  # pragma: no cover - makes this a generator


def create_controls(plan, next_sequence=None, temporal=None, now_ms=None):
    """Creates the control runtime for one admitted plan."""
    return _Controls(plan, next_sequence, temporal, now_ms)
