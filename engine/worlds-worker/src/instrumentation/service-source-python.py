"""Request-scoped entries in byte-identical committed Python; no request values emitted."""
import builtins
import contextvars
import functools
import hashlib
import http.client
import importlib.machinery
import json
import os
import re
import sys
import threading
import time
import types
import urllib.parse

_ROOT = os.path.dirname(__file__)
with open(os.path.join(_ROOT, 'manifest.json'), encoding='utf8') as _file:
    _manifest = json.load(_file)
with open(os.path.join(_ROOT, 'config.json'), encoding='utf8') as _file:
    _endpoint = urllib.parse.urlsplit(json.load(_file)['endpoint'])
_context = contextvars.ContextVar('worlds_request_source', default=None)
_codes = {}
_ordinal = 0
_lock = threading.Lock()
_trace = re.compile(r'^00-([a-fA-F0-9]{32})-([a-fA-F0-9]{16})-01$')


def _entry(code):
    filename = code.co_filename
    if filename not in _codes:
        if len(_codes) >= 2048:
            return None
        found = None
        try:
            with open(filename, 'rb') as source:
                data = source.read(1024 * 1024 + 1)
            item = _manifest.get(hashlib.sha256(data).hexdigest())
            if item:
                compiled = compile(data, filename, 'exec', dont_inherit=True, optimize=sys.flags.optimize)
                allowed = set()
                def visit(value):
                    allowed.add(value)
                    for constant in value.co_consts:
                        if isinstance(constant, types.CodeType):
                            visit(constant)
                visit(compiled)
                found = (item['path'], allowed)
        except (OSError, SyntaxError, ValueError):
            pass
        _codes[filename] = found
    found = _codes[filename]
    return found[0] if found and code in found[1] else None


def _profile(frame, event, arg):
    current = _context.get()
    if event == 'call' and current and not current['closed'] and len(current['paths']) < 256:
        entry = _entry(frame.f_code)
        if entry:
            current['paths'].add(entry)


def _begin(parent):
    global _ordinal
    match = _trace.fullmatch(parent or '')
    if not match or int(match[1], 16) == 0 or int(match[2], 16) == 0:
        return None
    with _lock:
        ordinal = _ordinal
        _ordinal += 1
    return {'trace': match[1].lower(), 'parent': match[2].lower(), 'ordinal': ordinal,
            'paths': set(), 'closed': False, 'start': time.time_ns()}


def _finish(current):
    if not current or current['closed']:
        return
    current['closed'] = True
    if not current['paths']:
        return
    token = _context.set(None)
    connection = None
    try:
        trace_id, parent = current['trace'], current['parent']
        def span_id(name):
            return hashlib.sha256(f"{trace_id}:{parent}:{current['ordinal']}:{name}".encode()).hexdigest()[:16]
        request_id = span_id('request')
        times = {'startTimeUnixNano': str(current['start']), 'endTimeUnixNano': str(time.time_ns())}
        spans = [{'traceId': trace_id, 'parentSpanId': parent, 'spanId': request_id,
                  'name': 'observed-http-request', 'kind': 2, **times}]
        for path in sorted(current['paths']):
            spans.append({'traceId': trace_id, 'parentSpanId': request_id, 'spanId': span_id(path),
                          'name': 'observed-source-entry', 'kind': 1, **times,
                          'attributes': [{'key': 'code.file.path', 'value': {'stringValue': path}}]})
        packet = {'resourceSpans': [{'resource': {'attributes': [{'key': 'service.name', 'value': {'stringValue': 'worlds-observed-python'}}]},
                                    'scopeSpans': [{'scope': {'name': 'worlds.request-source'}, 'spans': spans}]}]}
        connection = http.client.HTTPConnection(_endpoint.hostname, _endpoint.port, timeout=1)
        connection.request('POST', _endpoint.path, body=json.dumps(packet).encode(), headers={'content-type': 'application/json'})
        connection.getresponse().read(1024)
    except Exception:
        # Missing telemetry is a coverage gap, never an application exception.
        pass
    finally:
        if connection:
            connection.close()
        _context.reset(token)


def _asgi(original):
    @functools.wraps(original)
    async def observed(self, scope, receive, send):
        if scope.get('type') != 'http' or _context.get():
            return await original(self, scope, receive, send)
        parent = next((value.decode('ascii', 'ignore') for name, value in scope.get('headers', []) if name.lower() == b'traceparent'), '')
        current = _begin(parent)
        token = _context.set(current)
        async def response(message):
            await send(message)
            if message.get('type') == 'http.response.body' and not message.get('more_body', False):
                _finish(current)
        try:
            return await original(self, scope, receive, response)
        finally:
            _finish(current)
            _context.reset(token)
    observed._worlds_source = True
    return observed


def _wsgi(original):
    @functools.wraps(original)
    def observed(self, environ, start_response):
        if _context.get():
            return original(self, environ, start_response)
        current = _begin(environ.get('HTTP_TRACEPARENT', ''))
        def iterate():
            token = _context.set(current)
            result = None
            try:
                result = original(self, environ, start_response)
                yield from result
            finally:
                _finish(current)
                try:
                    if result is not None and hasattr(result, 'close'):
                        result.close()
                finally:
                    _context.reset(token)
        return iterate()
    observed._worlds_source = True
    return observed


def _patch():
    for module_name, class_name, wrapper in [('starlette.applications', 'Starlette', _asgi),
                                             ('django.core.handlers.asgi', 'ASGIHandler', _asgi),
                                             ('flask.app', 'Flask', _wsgi),
                                             ('django.core.handlers.wsgi', 'WSGIHandler', _wsgi)]:
        cls = getattr(sys.modules.get(module_name), class_name, None)
        if cls and not getattr(cls.__call__, '_worlds_source', False):
            cls.__call__ = wrapper(cls.__call__)


def install():
    # Do not replace a repository's profiler or an already installed observer.
    if not hasattr(threading, 'getprofile') or sys.getprofile() is not None or threading.getprofile() is not None:
        return
    original_import = builtins.__import__
    def importing(*args, **kwargs):
        result = original_import(*args, **kwargs)
        _patch()
        return result
    builtins.__import__ = importing
    sys.setprofile(_profile)
    threading.setprofile(_profile)
    _patch()
