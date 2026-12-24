"""Bounded, opt-in attribute observations. Never a transitive effects certificate."""
import ast
import atexit
import builtins
import hashlib
import inspect
import json
import marshal
import os
import sys
import sysconfig
import types


def install_attribute_observer(root, entry_digest):
    # Detection runs in the selected interpreter before customer imports. An
    # eligible API version is not proof that an owned watcher is installed.
    eligible = sys.implementation.name == 'cpython' and sys.version_info[:2] >= (3, 12)
    lifecycle = {'kind': 'PythonAttributeLifecycleCapability', 'version': 1,
                 'status': 'unsupported',
                 'reason': 'owned-native-watcher-unavailable' if eligible else 'interpreter-mutation-api-unavailable',
                 'interpreter': {'implementation': sys.implementation.name,
                                 'version': list(sys.version_info[:3]),
                                 'cacheTag': sys.implementation.cache_tag or '',
                                 'abi': sysconfig.get_config_var('SOABI') or ''},
                 'nativeWatcher': 'not-installed', 'sourceInstrumentation': 'not-installed',
                 'coverage': 'none'}
    original = builtins.getattr
    original_hasattr = builtins.hasattr
    events, files, unknowns = [], {}, set()
    busy = False
    root = os.path.realpath(root)

    def typename(cls):
        return type.__getattribute__(cls, '__module__') + '.' + type.__getattribute__(cls, '__qualname__')

    def symbol(value):
        result = {'type': typename(type(value))}
        if isinstance(value, types.FunctionType):
            code = object.__getattribute__(value, '__code__')
            result['codeDigest'] = 'sha256:' + hashlib.sha256(marshal.dumps(code)).hexdigest()
            result['definition'] = [code.co_filename, code.co_firstlineno, code.co_name]
        return result

    def source_site(frame):
        if frame.f_code.co_filename.startswith('<'): return None
        filename = os.path.realpath(frame.f_code.co_filename)
        if os.path.commonpath([root, filename]) != root:
            return None
        if filename not in files:
            if len(files) >= 64:
                unknowns.add('source-file-budget'); return None
            with open(filename, 'rb') as stream:
                raw = stream.read(1048577)
            if len(raw) > 1048576:
                unknowns.add('source-byte-budget'); return None
            tree = ast.parse(raw, filename)
            files[filename] = (hashlib.sha256(raw).hexdigest(), tree)
        digest, tree = files[filename]
        calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in ('getattr', 'hasattr') and n.lineno <= frame.f_lineno <= n.end_lineno]
        if len(calls) != 1:
            unknowns.add('ambiguous-source-call'); return None
        call = calls[0]
        domain = None
        if len(call.args) >= 2 and isinstance(call.args[1], ast.Constant) and isinstance(call.args[1].value, str):
            domain = [call.args[1].value]
        # Only report a syntactic domain here. Mutable containers and dynamic
        # builtin binding remain explicit; this is not an abstract interpreter.
        elif len(call.args) >= 2 and isinstance(call.args[1], ast.Name):
            name = call.args[1].id
            enclosing = [n for n in ast.walk(tree) if isinstance(n, (ast.DictComp, ast.ListComp, ast.SetComp, ast.GeneratorExp)) and n.lineno <= call.lineno and n.end_lineno >= call.end_lineno]
            for comp in enclosing:
                for generator in comp.generators:
                    names = [n.id for n in ast.walk(generator.target) if isinstance(n, ast.Name)]
                    if name not in names: continue
                    iterable = generator.iter
                    items = isinstance(iterable, ast.Call) and isinstance(iterable.func, ast.Attribute) and iterable.func.attr == 'items' and not iterable.args and not iterable.keywords
                    variable = iterable.func.value if items else iterable
                    if not isinstance(variable, ast.Name): continue
                    assignments = [n for n in ast.walk(tree) if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id == variable.id and n.lineno < call.lineno]
                    if len(assignments) != 1: continue
                    value = assignments[0].value
                    values = value.values if items and isinstance(value, ast.Dict) and len(names) == 2 and names[1] == name else value.elts if not items and isinstance(value, (ast.List, ast.Tuple)) else []
                    if values and len(values) <= 64 and all(isinstance(v, ast.Constant) and isinstance(v.value, str) for v in values):
                        domain = sorted(set(v.value for v in values))
        return {'path': os.path.relpath(filename, root).replace(os.sep, '/'), 'fileDigest': 'sha256:' + digest, 'span': [call.lineno, call.col_offset, call.end_lineno, call.end_col_offset], 'selectorCandidates': domain, 'selectorAuthority': 'syntax-only-mutation-and-binding-unproven'}

    def record(event):
        if len(events) < 256: events.append(event)
        else: unknowns.add('event-budget')

    def observation(frame, receiver, name):
        nonlocal busy
        if busy or len(events) >= 256:
            if len(events) >= 256: unknowns.add('event-budget')
            return None
        busy = True
        event = None
        try:
            site = source_site(frame)
            if site and isinstance(name, str) and len(name) <= 1024:
                cls = type(receiver)
                mro = type.__getattribute__(cls, '__mro__')
                descriptor = inspect.getattr_static(receiver, name, None)
                hooks = {'__getattribute__': None, '__getattr__': None}
                for hook in ('__getattribute__', '__getattr__'):
                    for base in mro:
                        namespace = type.__getattribute__(base, '__dict__')
                        if hook in namespace:
                            hooks[hook] = {'owner': typename(base), **symbol(namespace[hook])}; break
                event = {'site': site, 'attribute': name, 'receiverType': typename(cls), 'mro': [typename(base) for base in mro[:32]], 'descriptor': symbol(descriptor), 'hooks': hooks}
                if isinstance(receiver, types.ModuleType):
                    namespace = types.ModuleType.__getattribute__(receiver, '__dict__')
                    event['module'] = namespace.get('__name__')
                    event['moduleGetattr'] = symbol(namespace['__getattr__']) if '__getattr__' in namespace else None
        except Exception:
            unknowns.add('observation-unavailable')
        finally:
            busy = False
        return event

    def observed(receiver, name, *default):
        event = observation(sys._getframe(1), receiver, name)
        try:
            value = original(receiver, name, *default)
        except BaseException as error:
            if event is not None:
                event['outcome'] = {'kind': 'raised', 'type': typename(type(error))}; record(event)
            raise
        if event is not None:
            event['outcome'] = {'kind': 'returned', 'type': typename(type(value))}; record(event)
        return value

    def observed_hasattr(receiver, name):
        event = observation(sys._getframe(1), receiver, name)
        try:
            value = original_hasattr(receiver, name)
        except BaseException as error:
            if event is not None:
                event['outcome'] = {'kind': 'raised', 'type': typename(type(error))}; record(event)
            raise
        if event is not None:
            # A missing follow-up ``getattr`` is not evidence that an attribute
            # was absent: the caller might simply have elected not to read it.
            # Preserve the boolean produced by hasattr so a finite capability
            # domain can be closed only from an exhaustive, source-bound run.
            event['presence'] = value
            event['outcome'] = {'kind': 'returned', 'type': typename(type(value))}; record(event)
        return value

    builtins.getattr = observed
    builtins.hasattr = observed_hasattr
    def finish():
        builtins.getattr = original
        builtins.hasattr = original_hasattr
        payload = {'kind': 'PythonAttributeResolutionObservation', 'version': 3, 'lifecycle': lifecycle, 'entrypointDigest': 'sha256:' + entry_digest, 'authority': 'repository-influenced-selected-execution', 'transitiveEffects': 'unproven', 'events': events, 'unknowns': sorted(unknowns)}
        print('\nWORLDS_ATTRIBUTES=' + json.dumps(payload, separators=(',', ':')), flush=True)
    atexit.register(finish)
