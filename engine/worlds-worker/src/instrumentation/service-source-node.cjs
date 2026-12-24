'use strict';
// Only source paths are emitted; request values and source text stay local.
const {registerHooks} = require('node:module');
const {AsyncLocalStorage} = require('node:async_hooks');
const {isMainThread} = require('node:worker_threads');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const context = new AsyncLocalStorage();
const key = Symbol.for('worlds.request.source.entry.v1');
const hash = value => createHash('sha256').update(value).digest('hex');

if (isMainThread && typeof registerHooks === 'function' && !globalThis[key]) {
  const manifest = JSON.parse(fs.readFileSync(__dirname + '/manifest.json', 'utf8'));
  // Product environment cuts must not redirect the observer's owned receiver.
  const {endpoint} = JSON.parse(fs.readFileSync(__dirname + '/config.json', 'utf8'));
  Object.defineProperty(globalThis, key, {value: file => {
    const request = context.getStore();
    if (request && !request.closed && request.paths.size < 256) request.paths.add(file);
  }});
  registerHooks({load(url, options, nextLoad) {
    const loaded = nextLoad(url, options);
    // Node can leave an untyped .js entry's format unset until source parsing.
    const format = loaded.format ?? options.format;
    if (!url.startsWith('file:') || format !== undefined && !['module', 'commonjs'].includes(format) || loaded.source == null) return loaded;
    const original = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
    const entry = manifest[hash(original)];
    if (!entry) return loaded;
    const call = `;globalThis[Symbol.for("worlds.request.source.entry.v1")](${JSON.stringify(entry.path)});`;
    let source = original;
    for (const offset of entry.offsets) source = source.slice(0, offset) + call + source.slice(offset);
    return {...loaded, source};
  }});
  let ordinal = 0;
  const emit = http.Server.prototype.emit;
  http.Server.prototype.emit = function(event, ...args) {
    if (event !== 'request') return Reflect.apply(emit, this, [event, ...args]);
    const [request, response] = args;
    const trace = /^00-([a-f0-9]{32})-([a-f0-9]{16})-01$/i.exec(request.headers?.traceparent ?? '');
    if (!trace || /^0+$/.test(trace[1]) || /^0+$/.test(trace[2])) return Reflect.apply(emit, this, [event, ...args]);
    const observed = {paths: new Set(), closed: false, ordinal: ordinal++, start: Date.now()};
    const finish = () => {
      if (observed.closed) return;
      observed.closed = true;
      if (!observed.paths.size) return;
      const traceId = trace[1].toLowerCase(), parentSpanId = trace[2].toLowerCase();
      const requestSpanId = hash(`${traceId}:${parentSpanId}:${observed.ordinal}:request`).slice(0, 16);
      const times = {startTimeUnixNano: String(BigInt(observed.start) * 1000000n), endTimeUnixNano: String(BigInt(Date.now()) * 1000000n)};
      const spans = [{traceId, parentSpanId, spanId: requestSpanId, name: 'observed-http-request', kind: 2, ...times}, ...[...observed.paths].sort().map(file => ({traceId, parentSpanId: requestSpanId,
        spanId: hash(`${traceId}:${parentSpanId}:${observed.ordinal}:${file}`).slice(0, 16),
        name: 'observed-source-entry', kind: 1, ...times,
        attributes: [{key: 'code.file.path', value: {stringValue: file}}]}))];
      const body = JSON.stringify({resourceSpans: [{resource: {attributes: [{key: 'service.name', value: {stringValue: 'worlds-observed-node'}}]}, scopeSpans: [{scope: {name: 'worlds.request-source'}, spans}]}]});
      context.exit(() => {
        try {
          const outgoing = http.request(endpoint, {method: 'POST', headers: {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)}, timeout: 1000}, reply => reply.resume());
          outgoing.on('error', () => {});
          outgoing.on('timeout', () => outgoing.destroy());
          outgoing.end(body);
        } catch { /* Missing telemetry is an observation gap, never an application failure. */ }
      });
    };
    response.once('finish', finish);
    response.once('close', finish);
    return context.run(observed, () => Reflect.apply(emit, this, [event, ...args]));
  };
}
