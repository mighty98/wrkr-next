"""Bounded observation of finite Python type-keyed mappings.

This is deliberately evidence, not a closure authority.  A mapping observed
at one return site may have been populated by arbitrary code, loaders, or
mutable state.  Resolve must separately prove lifecycle and lookup semantics
before it can use this packet to close a dynamic frontier.
"""
import atexit
import ast
import hashlib
import inspect
import json
import os
import sys
import textwrap
import types
import warnings


def install_registry_observer(root, entry_digest):
    root = os.path.realpath(root)
    prior = sys.getprofile()
    files, events, unknowns, seen = {}, [], set(), set()
    registry_frames, native_frames, registries = {}, {}, {}

    def members(value):
        if not isinstance(value, list) or len(value) > 256:
            return None
        result = [identity(item) for item in value]
        return result if all(item is not None for item in result) else None

    def registry_state(value):
        snapshot = members(value)
        if snapshot is None:
            return None
        key = id(value)
        state = registries.get(key)
        if state is None:
            state = {'object': value, 'mutations': 0, 'native_calls': 0, 'members': snapshot}
            registries[key] = state
        return state

    def runtime_profile():
        try:
            import importlib.metadata as metadata
            paths = [os.path.realpath(item) for item in sys.path if isinstance(item, str)]
            records = []
            # Python 3.10 exposes a transitional object supporting both the
            # mapping and selector APIs. Its compatibility warning is an
            # implementation detail of this collector, never CLI output.
            with warnings.catch_warnings():
                warnings.simplefilter('ignore', DeprecationWarning)
                points = metadata.entry_points()
                if isinstance(points, dict):
                    for group, values in points.items():
                        for point in values:
                            records.append((group, point.name, point.value, getattr(getattr(point, 'dist', None), 'name', None)))
                elif hasattr(points, 'select'):
                    groups = sorted({point.group for point in points if isinstance(getattr(point, 'group', None), str)})
                    for group in groups:
                        for point in points.select(group=group):
                            records.append((group, point.name, point.value, getattr(getattr(point, 'dist', None), 'name', None)))
                else:
                    unknowns.add('runtime-profile-unavailable')
            if len(records) > 512:
                unknowns.add('entry-point-budget')
                records = records[:512]
            records = sorted(set(records))
            canonical = json.dumps(records, separators=(',', ':'), ensure_ascii=True)
            entries = [{'group': group, 'name': name, 'value': value, 'distribution': distribution} for group, name, value, distribution in records]
            return {'interpreter': sys.implementation.name + ':' + '.'.join(map(str, sys.version_info[:3])),
                    'sysPathSha256': 'sha256:' + hashlib.sha256(json.dumps(paths, separators=(',', ':'), ensure_ascii=True).encode()).hexdigest(),
                    'entryPointsSha256': 'sha256:' + hashlib.sha256(canonical.encode()).hexdigest(),
                    'entryPointCount': len(records), 'entryPoints': entries}
        except Exception:
            unknowns.add('runtime-profile-unavailable')
            return None
    busy = False

    def source(frame):
        filename = frame.f_code.co_filename
        if filename.startswith('<'):
            return None
        filename = os.path.realpath(filename)
        if os.path.commonpath([root, filename]) != root:
            return None
        if filename not in files:
            if len(files) >= 64:
                unknowns.add('source-file-budget')
                return None
            with open(filename, 'rb') as stream:
                raw = stream.read(1048577)
            if len(raw) > 1048576:
                unknowns.add('source-byte-budget')
                return None
            files[filename] = hashlib.sha256(raw).hexdigest()
        return {'path': os.path.relpath(filename, root).replace(os.sep, '/'),
                'fileDigest': 'sha256:' + files[filename],
                'line': frame.f_code.co_firstlineno,
                'function': frame.f_code.co_name}

    def identity(value):
        if not isinstance(value, type):
            return None
        module = type.__getattribute__(value, '__module__')
        name = type.__getattribute__(value, '__qualname__')
        if not isinstance(module, str) or not isinstance(name, str) or not module or not name:
            return None
        return module + '.' + name

    def lookup_methods(receiver, mapping_name):
        """Recognize only a no-side-effect mapping-indexing envelope.

        The returned descriptor is still not closure authority: it tells a
        later verifier which source method made the selected lookup, while
        leaving registration and loader completeness explicit.
        """
        if receiver is None or not isinstance(mapping_name, str):
            return []
        found = []
        try:
            cls = type(receiver)
            for name, method in type.__getattribute__(cls, '__dict__').items():
                if not isinstance(method, types.FunctionType):
                    continue
                tree = ast.parse(textwrap.dedent(inspect.getsource(method)))
                definition = next((node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))), None)
                if not definition or len(definition.body) != 1 or not isinstance(definition.body[0], ast.Return):
                    continue
                returned = definition.body[0].value
                if not isinstance(returned, ast.Subscript) or not isinstance(returned.value, ast.Call):
                    continue
                call = returned.value
                if not isinstance(call.func, ast.Attribute) or not isinstance(call.func.value, ast.Name) or call.func.value.id != 'self' or call.func.attr != mapping_name or call.args or call.keywords:
                    continue
                selector = returned.slice
                if isinstance(selector, ast.Name) and any(arg.arg == selector.id for arg in definition.args.args[1:]):
                    found.append(name)
        except Exception:
            unknowns.add('lookup-shape-unavailable')
        return sorted(set(found))[:16]

    def profile(frame, event, value):
        nonlocal busy
        if prior:
            prior(frame, event, value)
        # Track only Python-frame methods on bounded list-backed objects. C
        # extensions and direct mutation escape this lens and therefore remain
        # explicitly unsupported for future closure.
        if event == 'call':
            receiver = frame.f_locals.get('self')
            state = registry_state(receiver)
            if state is not None and source(frame):
                registry_frames[id(frame)] = (state, list(state['members']))
            return
        # CPython exposes a c_call/c_return pair for ordinary built-in list
        # operations invoked from Python. Track those when the receiver is a
        # bounded observed registry, including direct `list.append(registry,
        # value)` calls that bypass a repository `register` wrapper.
        if event == 'c_call':
            try:
                pending = native_frames.setdefault(id(frame), [])
                pending.append(None)
                receiver = getattr(value, '__self__', None)
                state = registries.get(id(receiver))
                if state is not None and receiver is state['object']:
                    pending[-1] = (state, list(state['members']))
            except Exception:
                unknowns.add('registry-inspection-unavailable')
            return
        if event in ('c_return', 'c_exception'):
            pending = native_frames.get(id(frame))
            if pending:
                tracked = pending.pop()
                if not pending:
                    native_frames.pop(id(frame), None)
                if tracked is None:
                    return
                state, before = tracked
                after = members(state['object'])
                if after is None:
                    unknowns.add('registry-inspection-unavailable')
                elif after != before:
                    state['mutations'] += 1
                    state['native_calls'] += 1
                    state['members'] = after
            return
        if event == 'return':
            tracked = registry_frames.pop(id(frame), None)
            if tracked:
                state, before = tracked
                after = members(state['object'])
                if after is None:
                    unknowns.add('registry-members-unavailable')
                elif after != before:
                    state['mutations'] += 1
                    state['members'] = after
        if busy or event != 'return' or not isinstance(value, dict):
            return
        if len(events) >= 128:
            unknowns.add('registry-event-budget')
            return
        if len(value) < 2 or len(value) > 64:
            return
        busy = True
        try:
            site = source(frame)
            if not site:
                return
            keys = list(value.keys())
            if any(not isinstance(key, str) or not key or len(key) > 1024 or '\x00' in key for key in keys):
                return
            values = [identity(item) for item in value.values()]
            if any(item is None for item in values):
                return
            pairs = sorted(({'key': key, 'value': item} for key, item in zip(keys, values)), key=lambda item: item['key'])
            if len({item['key'] for item in pairs}) != len(pairs):
                return
            receiver_object = frame.f_locals.get('self') if 'self' in frame.f_locals else None
            receiver = type(receiver_object).__module__ + '.' + type(receiver_object).__qualname__ if receiver_object is not None else None
            lookups = lookup_methods(receiver_object, site['function'])
            fingerprint = repr((site, pairs, receiver, lookups))
            if fingerprint not in seen:
                seen.add(fingerprint)
                state = registry_state(receiver_object)
                lifecycle = None if state is None else {'membersSha256': 'sha256:' + hashlib.sha256(json.dumps(state['members'], separators=(',', ':')).encode()).hexdigest(), 'mutationCountAtObservation': state['mutations'], 'mutationCountAtExit': None, 'nativeCallCountAtObservation': state['native_calls'], 'nativeCallCountAtExit': None, 'unchangedAfterObservation': None}
                events.append({'site': site, 'entries': pairs, 'receiverType': receiver, 'lookupMethods': lookups, 'lookupResults': [], 'lifecycle': lifecycle, '_registry': state})
        except Exception:
            unknowns.add('registry-inspection-unavailable')
        finally:
            busy = False

    sys.setprofile(profile)

    def finish():
        sys.setprofile(prior)
        for event in events:
            state = event.pop('_registry', None)
            if state is None:
                continue
            # A finite mapping alone says nothing about future registrations.
            # This observer does not yet seal all import, plugin-directory, or
            # configuration loader paths, so expose the missing authority in
            # the packet itself. A future complete loader verifier may replace
            # this axis with its own signed proof; callers may never infer it
            # from a quiet selected execution.
            unknowns.add('unverified-registry-loader-completeness')
            # Python profiling now accounts for normal C-method calls made
            # from Python frames. A native extension can still mutate a list
            # through the C API without emitting that pair, and may even
            # mutate-and-restore between callbacks. Keep that distinct open
            # axis visible to a future native watcher.
            unknowns.add('unobserved-native-extension-mutation-channel')
            current = members(state['object'])
            lifecycle = event['lifecycle']
            if current is None:
                unknowns.add('registry-members-unavailable')
                lifecycle['mutationCountAtExit'] = state['mutations']
                lifecycle['nativeCallCountAtExit'] = state['native_calls']
                lifecycle['unchangedAfterObservation'] = False
            else:
                lifecycle['mutationCountAtExit'] = state['mutations']
                lifecycle['nativeCallCountAtExit'] = state['native_calls']
                lifecycle['unchangedAfterObservation'] = lifecycle['mutationCountAtObservation'] == state['mutations'] and current == state['members']
            # A source-recognized lookup has a deliberately tiny AST envelope:
            # a direct call to this mapping function followed by an index with
            # its selector parameter.  At process end, exercise that exact
            # bound method for every admitted key and bind the result back to
            # the observed mapping.  This is still observation, not closure
            # authority: lifecycle and loader completeness are independent.
            if state is not None:
                expected = {item['key']: item['value'] for item in event['entries']}
                for method_name in event['lookupMethods']:
                    if len(event['lookupResults']) + len(expected) > 256:
                        unknowns.add('lookup-result-budget')
                        break
                    try:
                        method = type.__getattribute__(type(state['object']), method_name)
                        if not isinstance(method, types.FunctionType):
                            raise TypeError('recognized lookup changed at runtime')
                        for key in sorted(expected):
                            value = identity(method(state['object'], key))
                            if value != expected[key]:
                                unknowns.add('lookup-result-mismatch')
                                break
                            event['lookupResults'].append({'method': method_name, 'key': key, 'value': value})
                    except Exception:
                        unknowns.add('lookup-invocation-unavailable')
        payload = {'kind': 'PythonFiniteRegistryObservation', 'version': 1,
                   'entrypointDigest': 'sha256:' + entry_digest,
                   'authority': 'repository-influenced-selected-execution',
                   'transitiveEffects': 'unproven', 'events': events,
                   'runtimeProfile': runtime_profile(), 'unknowns': sorted(unknowns)}
        print('\nWORLDS_REGISTRIES=' + json.dumps(payload, separators=(',', ':')), flush=True)
    atexit.register(finish)
