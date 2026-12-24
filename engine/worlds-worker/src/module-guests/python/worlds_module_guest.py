"""Worlds module world guest for Python.

Installs every admitted cut of a module world at its proven import binding:
a `sys.meta_path` finder recognises each importer file by its real path and
gives that module its own `__builtins__`, whose `__import__` answers the cut
specifier with a stand-in. Only that importer sees the stand-in; every other
module imports the real code. A cut name resolves to a control reference;
any other name of the same module resolves to the real module, imported only
when it is first used.

The guest is started by `sitecustomize`, so it is installed under any entry
point (the function runner, pytest, uvicorn, gunicorn, manage.py). It writes
its audit to WORLDS_MODULE_AUDIT when the interpreter exits.
"""

import atexit
import builtins
import fcntl
import importlib.abc
import json
import os
import signal
import sys
import threading

import worlds_controls

_ORIGINAL_IMPORT = builtins.__import__
_STATE = {"world": None, "controls": None, "installed": {}, "escapes": {}, "escapes_seen": {}, "written": False, "lock": threading.Lock()}
# The tier's shared state: one lock per process (threads) under the file lock (processes).
_TIER = {"lock": threading.RLock(), "local": threading.local()}


def _real(path):
    try:
        return os.path.realpath(path)
    except (OSError, TypeError, ValueError):
        return None


class _CutModule(object):
    """The stand-in one importer receives for one specifier."""

    def __init__(self, name, globals_, level, cuts, children=None):
        object.__setattr__(self, "_pw_name", name)
        object.__setattr__(self, "_pw_globals", globals_)
        object.__setattr__(self, "_pw_level", level)
        object.__setattr__(self, "_pw_cuts", cuts)
        object.__setattr__(self, "_pw_children", children or {})

    def _pw_real(self, attribute):
        """The real module, imported only when a name that is not cut is first used."""
        name = object.__getattribute__(self, "_pw_name")
        return _ORIGINAL_IMPORT(name, object.__getattribute__(self, "_pw_globals"), None, (attribute,), object.__getattribute__(self, "_pw_level"))

    def __getattr__(self, attribute):
        if attribute.startswith("__") and attribute.endswith("__"):
            return getattr(self._pw_real("__name__"), attribute)
        cuts = object.__getattribute__(self, "_pw_cuts")
        if attribute in cuts:
            cut = cuts[attribute]
            _installed(cut)
            return _STATE["controls"].hydrate({"$control": cut["controlId"]})
        children = object.__getattribute__(self, "_pw_children")
        if attribute in children:
            return children[attribute]
        return getattr(self._pw_real(attribute), attribute)

    def __setattr__(self, attribute, value):
        cuts = object.__getattribute__(self, "_pw_cuts")
        if attribute in cuts:
            raise AttributeError("a cut module binding is read-only: %s" % attribute)
        setattr(self._pw_real(attribute), attribute, value)

    def __repr__(self):
        return "<worlds cut module %s>" % object.__getattribute__(self, "_pw_name")


def _installed(cut):
    with _STATE["lock"]:
        _STATE["installed"][cut["candidateId"]] = _STATE["installed"].get(cut["candidateId"], 0) + 1


def _escape(cut):
    with _STATE["lock"]:
        _STATE["escapes"][cut["candidateId"]] = _STATE["escapes"].get(cut["candidateId"], 0) + 1
        _STATE["escapes_seen"][cut["candidateId"]] = _STATE["escapes_seen"].get(cut["candidateId"], 0) + 1
    _locked(lambda: None)


def _locked(work):
    """Runs `work` with the tier's one shared state: every process of the world
    (each worker of gunicorn -w N, a server a launcher forks) loads it under an
    exclusive lock and saves it, with a fresh audit, before the lock is
    released. Installed sites are the most any process bound; escapes add up."""
    world = _STATE["world"]
    if world is None or not world.get("tier"):
        return work()
    local = _TIER["local"]
    if getattr(local, "depth", 0):
        return work()
    path = world["auditPath"]
    with _TIER["lock"]:
        local.depth = 1
        descriptor = os.open(path + ".lock", os.O_RDWR | os.O_CREAT, 0o666)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX)
            state = None
            if os.path.exists(path + ".state"):
                with open(path + ".state", "r", encoding="utf-8") as handle:
                    state = json.load(handle)
            installed = dict(state["installed"]) if state else {}
            escapes = dict(state["escapes"]) if state else {}
            if state:
                _STATE["controls"].import_state(state["controls"])
            try:
                return work()
            finally:
                with _STATE["lock"]:
                    for candidate, sites in _STATE["installed"].items():
                        installed[candidate] = max(installed.get(candidate, 0), sites)
                    for candidate, attempts in _STATE["escapes_seen"].items():
                        escapes[candidate] = escapes.get(candidate, 0) + attempts
                    _STATE["escapes_seen"] = {}
                temporary = path + ".state.tmp"
                with open(temporary, "w", encoding="utf-8") as handle:
                    json.dump({"controls": _STATE["controls"].export_state(), "installed": installed, "escapes": escapes}, handle)
                os.replace(temporary, path + ".state")
                _write_tier_audit(world, installed, escapes)
        finally:
            fcntl.flock(descriptor, fcntl.LOCK_UN)
            os.close(descriptor)
            local.depth = 0


def _hooked_import(importer, module_globals):
    """The `__import__` of one importer module: only its own imports of a cut specifier are answered."""
    by_specifier = {}
    for cut in importer["cuts"]:
        by_specifier.setdefault(cut["specifier"], []).append(cut)

    def hooked(name, globals=None, locals=None, fromlist=(), level=0):
        cuts = by_specifier.get("." * level + name) if globals is module_globals else None
        if not cuts:
            return _ORIGINAL_IMPORT(name, globals, locals, fromlist, level)
        names = tuple(fromlist or ())
        from_cuts = {cut["exportName"]: cut for cut in cuts if cut["form"] == "from-import"}
        module_cuts = {cut["exportName"]: cut for cut in cuts if cut["form"] == "module-import"}
        if (names and (not from_cuts or "*" in names)) or (not names and not module_cuts):
            # The importer reaches a cut module by another binding: what it uses there is not controlled.
            for cut in cuts:
                _escape(cut)
            return _ORIGINAL_IMPORT(name, globals, locals, fromlist, level)
        if names:
            return _CutModule(name, globals, level, from_cuts)
        for cut in module_cuts.values():
            _installed(cut)
        stand_in = _CutModule(name, globals, level, module_cuts)
        # `import a.b as m` returns the top package and then reads `b` from it.
        segments = name.split(".")
        for depth in range(len(segments) - 1, 0, -1):
            stand_in = _CutModule(".".join(segments[:depth]), globals, level, {}, {segments[depth]: stand_in})
        return stand_in

    return hooked


class _Loader(importlib.abc.Loader):
    def __init__(self, loader, importer):
        self._loader = loader
        self._importer = importer

    def create_module(self, spec):
        create = getattr(self._loader, "create_module", None)
        return create(spec) if create else None

    def exec_module(self, module):
        namespace = dict(builtins.__dict__)
        namespace["__import__"] = _hooked_import(self._importer, module.__dict__)
        module.__dict__["__builtins__"] = namespace
        self._loader.exec_module(module)

    def __getattr__(self, name):
        return getattr(self._loader, name)


class _Finder(importlib.abc.MetaPathFinder):
    def __init__(self, importers):
        self._importers = importers

    def find_spec(self, fullname, path=None, target=None):
        for finder in sys.meta_path:
            if finder is self or not hasattr(finder, "find_spec"):
                continue
            spec = finder.find_spec(fullname, path, target)
            if spec is None:
                continue
            origin = _real(spec.origin) if spec.origin else None
            importer = self._importers.get(origin)
            if importer is not None and spec.loader is not None and hasattr(spec.loader, "exec_module"):
                spec.loader = _Loader(spec.loader, importer)
            return spec
        return None


def write_audit(result=None):
    """Writes the audit: cuts installed, escapes, and the control audit.

    A function world writes it once, with the result. A module tier (a CLI or
    a long-running service) saves its shared state and audit with every
    controlled call and at exit, so a session stopped at any point leaves its
    latest audit."""
    world = _STATE["world"]
    if world is None:
        return
    if world.get("tier"):
        _locked(lambda: None)
        return
    with _STATE["lock"]:
        if _STATE["written"]:
            return
        _STATE["written"] = True
        body = {"kind": "WorldsModuleGuestAudit", "version": 1, "guest": "python", "loads": 1,
                "installed": dict(_STATE["installed"]), "escapes": dict(_STATE["escapes"]), "control": _STATE["controls"].audit(), "result": result}
        _write_json(world["auditPath"], body)


def _write_tier_audit(world, installed, escapes):
    """The tier audit of the shared state (the caller holds the lock)."""
    body = {"kind": "WorldsModuleGuestAudit", "version": 1, "planDigest": world["planDigest"],
            "guest": {"language": "python", "mechanism": "module-loader", "runtime": "cpython-%d.%d" % sys.version_info[:2]},
            "installed": [{"candidateId": cut["candidateId"], "sites": installed[cut["candidateId"]], "method": "import-hook"} for cut in world["cuts"] if installed.get(cut["candidateId"])],
            "refused": [{"candidateId": cut["candidateId"], "reason": "Its importer %s was never imported, so the binding was never bound." % cut["coordinate"]["importer"]} for cut in world["cuts"] if not installed.get(cut["candidateId"])],
            "audit": _STATE["controls"].audit(),
            "escapes": [{"coordinate": cut["coordinate"], "attempts": escapes[cut["candidateId"]]} for cut in world["cuts"] if escapes.get(cut["candidateId"])]}
    _write_json(world["auditPath"], body)


def _write_json(path, body):
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        handle.write(worlds_controls.js_json(body))
    os.replace(temporary, path)


def controls():
    return _STATE["controls"]


def install(world_path):
    """Installs the function world described by the installer's JSON file."""
    with open(world_path, "r", encoding="utf-8") as handle:
        _install_world(json.load(handle))


def install_tier(plan_path, bindings_path, root, audit_path):
    """Installs a module tier from the host's guest plan and the binding hints discovery proved."""
    with open(plan_path, "r", encoding="utf-8") as handle:
        plan = json.load(handle)
    bindings = {}
    if bindings_path and os.path.exists(bindings_path):
        with open(bindings_path, "r", encoding="utf-8") as handle:
            bindings = json.load(handle)
    cuts = []
    for cut in plan["cuts"]:
        coordinate = cut["coordinate"]
        hint = bindings.get(cut["candidateId"], {})
        cuts.append({"candidateId": cut["candidateId"], "importerPath": os.path.join(root, coordinate["importer"]), "specifier": coordinate["specifier"], "exportName": coordinate["exportName"],
                     "form": hint.get("form", "from-import"), "local": hint.get("local", coordinate["exportName"]), "controlId": cut["controlId"], "operations": cut["operations"], "coordinate": coordinate})
    _install_world({"tier": True, "planDigest": plan["planDigest"], "auditPath": audit_path, "controls": plan["controls"], "arguments": [], "cuts": cuts})
    _STATE["controls"].shared = _locked
    write_audit()


def _install_world(world):
    _STATE["world"] = world
    _STATE["controls"] = worlds_controls.create_controls(world["controls"])
    importers = {}
    for cut in world["cuts"]:
        path = _real(cut["importerPath"])
        importers.setdefault(path, {"path": path, "cuts": []})["cuts"].append(cut)
    sys.meta_path.insert(0, _Finder(importers))
    _hook_main(importers)
    atexit.register(write_audit)

    def terminated(signum, _frame):
        write_audit()
        signal.signal(signum, signal.SIG_DFL)
        os.kill(os.getpid(), signum)

    try:
        signal.signal(signal.SIGTERM, terminated)
    except ValueError:
        pass


def _hook_main(importers):
    """Code no loader of ours executes (a script run as __main__, python -m,
    runpy, exec of a file) imports through the process-wide builtins. Their
    __import__ answers, for globals whose __file__ is a proven importer, that
    importer's own hooked import, and passes every other import through."""
    hooks = {}

    def hooked(name, globals=None, locals=None, fromlist=(), level=0):
        if isinstance(globals, dict):
            key = id(globals)
            entry = hooks.get(key)
            if entry is None or entry[0] is not globals:
                importer = importers.get(_real(globals.get("__file__") or ""))
                entry = (globals, _hooked_import(importer, globals) if importer is not None else None)
                hooks[key] = entry
            if entry[1] is not None:
                return entry[1](name, globals, locals, fromlist, level)
        return _ORIGINAL_IMPORT(name, globals, locals, fromlist, level)

    builtins.__import__ = hooked
