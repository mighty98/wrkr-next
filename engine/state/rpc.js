// RPC protocols over HTTP: Connect (unary and streaming, binary or JSON),
// gRPC-web (binary, JSON or base64 text) and Connect's GET form. Their
// clients reject an answer in another codec or without the protocol's
// framing (Memos: "ConnectError: [internal] unsupported content type
// application/json"), so the engine answers each request in the codec and
// framing it was asked in:
//
//   rpcCodec(req)                      -> the request's protocol and codec, or null
//   rpcAnswer(codec, url, body, status) -> what to fulfill the request with
//
// A binary message is encoded by its schema: the file descriptors the app's
// code embeds (protobuf-es fileDesc("Ch..."), serialized FileDescriptorProto
// in base64), found in its sources (descriptorsIn) and set by the engine
// from its contract (setRpcSchemas). The method is the request's path,
// /<package>.<Service>/<Method>; its output message is what is answered.
// Without a schema the answer is the empty message, valid in every codec.
import { fromBinary, fromJson, toBinary, createFileRegistry, create } from '@bufbuild/protobuf';
import { base64Decode, base64Encode } from '@bufbuild/protobuf/wire';
import * as wkt from '@bufbuild/protobuf/wkt';

const { FileDescriptorProtoSchema, FileDescriptorSetSchema } = wkt;
// (Well-known types' files, for code that imports them from the runtime
// rather than embedding them: protobuf-es's own, as its generated code uses.)
const WKT_FILES = [wkt.file_google_protobuf_any, wkt.file_google_protobuf_duration, wkt.file_google_protobuf_empty, wkt.file_google_protobuf_field_mask, wkt.file_google_protobuf_struct, wkt.file_google_protobuf_timestamp, wkt.file_google_protobuf_wrappers, wkt.file_google_protobuf_descriptor].map((f) => f.proto);

// A base64 string literal that may be a serialized FileDescriptorProto
// (field 1, the file name, comes first: 0x0A, so "C" then the length).
const B64 = /["'`](C[A-Za-z0-9+/]{38,}={0,2})["'`]/g;
const PROTO_NAME = /^[\w./-]+\.proto$/;

// One file descriptor from base64, or null when it isn't one.
export function decodeDescriptor(b64) {
  try {
    const f = fromBinary(FileDescriptorProtoSchema, base64Decode(b64));
    return PROTO_NAME.test(f.name) && (f.messageType.length || f.service.length || f.enumType.length) ? f : null;
  } catch { return null; }
}

// The file descriptors a source text embeds, as base64.
export function descriptorsIn(text) {
  const out = [];
  for (const [, b64] of text.matchAll(B64)) if (decodeDescriptor(b64)) out.push(b64);
  return out;
}

const camel = (s) => s.replace(/_+([a-z0-9])/g, (_, c) => c.toUpperCase());
// (Embedded descriptors drop JSON names equal to the default, as protobuf-es
// fileDesc restores them.)
const restoreJsonNames = (m) => { for (const f of m.field) if (!f.jsonName) f.jsonName = camel(f.name); m.nestedType.forEach(restoreJsonNames); };

// Decoded descriptors, each file's imports restored: an embedded descriptor
// lists none (the generated code passes them as arguments), so a file
// imports the files that declare the types it names. Files whose types
// can't all be found are left out, as are the files that import them.
export function descriptorFiles(b64s) {
  const files = new Map();
  for (const b of new Set(b64s)) { const f = decodeDescriptor(b); if (f && !files.has(f.name)) { f.messageType.forEach(restoreJsonNames); files.set(f.name, f); } }
  if (!files.size) return [];
  for (const f of WKT_FILES) if (!files.has(f.name)) files.set(f.name, f);
  const declaredIn = new Map();
  const declare = (prefix, f, ms, es) => {
    for (const e of es) declaredIn.set(`${prefix}${e.name}`, f.name);
    for (const m of ms) { declaredIn.set(`${prefix}${m.name}`, f.name); declare(`${prefix}${m.name}.`, f, m.nestedType, m.enumType); }
  };
  for (const f of files.values()) declare(f.package ? `${f.package}.` : '', f, f.messageType, f.enumType);
  const named = (f) => {
    const out = [];
    const walk = (ms) => { for (const m of ms) { for (const x of m.field) if (x.typeName) out.push(x.typeName); walk(m.nestedType); } };
    walk(f.messageType);
    for (const s of f.service) for (const m of s.method) out.push(m.inputType, m.outputType);
    for (const x of f.extension) out.push(x.typeName, x.extendee);
    return out.filter(Boolean).map((n) => n.replace(/^\./, ''));
  };
  const missing = new Set();
  for (const f of files.values()) {
    const deps = new Set();
    for (const n of named(f)) { const at = declaredIn.get(n); if (!at) { missing.add(f.name); break; } if (at !== f.name) deps.add(at); }
    f.dependency = [...deps];
  }
  // (Imports first, as a registry adds them.)
  const out = [], done = new Set(), bad = new Set(missing);
  const visit = (name, stack = new Set()) => {
    if (done.has(name) || stack.has(name)) return !bad.has(name);
    stack.add(name);
    const f = files.get(name);
    const ok = !bad.has(name) && f.dependency.every((d) => visit(d, stack));
    done.add(name);
    if (ok) out.push(f); else bad.add(name);
    return ok;
  };
  for (const name of files.keys()) visit(name);
  return out;
}

// The schemas answers are encoded with (set by the engine from its contract),
// and the endpoints answered by one (render.js: their message is read whole).
let registry = null;
export const rpcAnswered = new Set();
export function setRpcSchemas(b64s) {
  const files = descriptorFiles(b64s ?? []);
  registry = files.length ? createFileRegistry(create(FileDescriptorSetSchema, { file: files })) : null;
}
// The method a request path names, /<package>.<Service>/<Method>, if a schema declares it.
export function rpcMethod(url) {
  const segs = new URL(url).pathname.split('/').filter(Boolean);
  if (!registry || segs.length < 2) return null;
  return registry.getService(segs[segs.length - 2])?.methods.find((m) => m.name === segs[segs.length - 1]) ?? null;
}

// The request's protocol and codec, by its content type (Connect's GET
// form: by its query).
export function rpcCodec(req) {
  const h = req.headers();
  if (req.method() === 'GET') {
    const q = new URL(req.url()).searchParams;
    return q.get('connect') === 'v1' && q.has('encoding') ? { protocol: 'connect', stream: false, binary: q.get('encoding') === 'proto', text: false } : null;
  }
  const ct = (h['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (ct === 'application/proto') return { protocol: 'connect', stream: false, binary: true, text: false };
  // (Plain JSON is any API's: Connect's carries its protocol version.)
  if (ct === 'application/json' && h['connect-protocol-version']) return { protocol: 'connect', stream: false, binary: false, text: false };
  const m = /^application\/(connect|grpc-web(-text)?)(?:\+(proto|json))?$/.exec(ct);
  if (!m) return null;
  if (m[1] === 'connect' && !m[3]) return null;
  return { protocol: m[1] === 'connect' ? 'connect' : 'grpc-web', stream: m[1] === 'connect', binary: m[3] !== 'json', text: !!m[2], contentType: ct };
}

// HTTP statuses the engine answers errors with, as the protocols' codes.
const CODES = { 400: ['invalid_argument', 3], 401: ['unauthenticated', 16], 403: ['permission_denied', 7], 404: ['not_found', 5], 408: ['deadline_exceeded', 4], 409: ['already_exists', 6], 412: ['failed_precondition', 9], 429: ['resource_exhausted', 8], 499: ['canceled', 1], 500: ['internal', 13], 501: ['unimplemented', 12], 503: ['unavailable', 14], 504: ['deadline_exceeded', 4] };
const codeOf = (status) => CODES[status] ?? (status >= 500 ? ['unknown', 2] : ['invalid_argument', 3]);

// Connect's and gRPC-web's frame: a flags byte, a big-endian length, the bytes.
const frame = (flags, bytes) => {
  const b = Buffer.alloc(5 + bytes.length);
  b[0] = flags;
  b.writeUInt32BE(bytes.length, 1);
  Buffer.from(bytes).copy(b, 5);
  return b;
};

// What to fulfill an RPC request with: a body from the world (or none, for
// the empty message), or an error status.
export function rpcAnswer(codec, url, body, status = null) {
  const error = status && status >= 400 ? codeOf(status) : null;
  const method = rpcMethod(url);
  const message = error ? null : encode(method?.output ?? null, body, codec.binary);
  if (codec.protocol === 'connect' && !codec.stream) {
    if (error) return { status, contentType: 'application/json', body: JSON.stringify({ code: error[0], message: `${status}` }) };
    return { status: 200, contentType: codec.binary ? 'application/proto' : 'application/json', body: message };
  }
  if (codec.protocol === 'connect') {
    const end = frame(2, Buffer.from(JSON.stringify(error ? { error: { code: error[0], message: `${status}` } } : {})));
    return { status: 200, contentType: `application/connect+${codec.binary ? 'proto' : 'json'}`, body: error ? end : Buffer.concat([frame(0, message), end]) };
  }
  // gRPC-web: the message, then its trailers as a frame of their own.
  const trailers = frame(0x80, Buffer.from(`grpc-status: ${error ? error[1] : 0}\r\ngrpc-message: ${error ? status : ''}\r\n`));
  const bytes = error ? trailers : Buffer.concat([frame(0, message), trailers]);
  const headers = error ? { 'grpc-status': String(error[1]), 'grpc-message': String(status) } : {};
  return { status: 200, contentType: codec.contentType, headers, body: codec.text ? base64Encode(bytes) : bytes };
}

// A world body as the output message, in the codec: the fields the schema
// declares, values of the field's kind (the engine's unknowns and markers of
// another kind are left out, as absent fields are), one member of a oneof.
function encode(desc, body, binary) {
  if (!desc) {
    if (binary) return Buffer.alloc(0);
    return JSON.stringify(strip(body) ?? {});
  }
  let msg;
  try { msg = fromJson(desc, clean(desc, body) ?? {}, { ignoreUnknownFields: true }); } catch { msg = create(desc); }
  if (binary) return Buffer.from(toBinary(desc, msg));
  return JSON.stringify(clean(desc, body) ?? {});
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// (The engine's unknowns, { __wrkrp: 1 }, and its other keys, without a schema.)
const strip = (v) => {
  if (Array.isArray(v)) return v.map(strip).filter((x) => x !== undefined);
  if (!isObj(v)) return v;
  if ('__wrkrp' in v) return undefined;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('__wrkr')).map(([k, x]) => [k, strip(x)]).filter(([, x]) => x !== undefined));
};

// Scalar types (protobuf-es ScalarType).
const INT32 = new Set([5, 7, 13, 15, 17]), INT64 = new Set([3, 4, 6, 16, 18]), UNSIGNED = new Set([4, 6, 7, 13]);
function scalar(t, v) {
  if (t === 9) return typeof v === 'string' ? v : undefined;
  if (t === 8) return typeof v === 'boolean' ? v : undefined;
  if (t === 12) return typeof v === 'string' && /^[A-Za-z0-9+/_-]*={0,2}$/.test(v) && v.length % 4 !== 1 ? v : undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) return typeof v === 'string' && /^-?\d+$/.test(v) && INT64.has(t) ? v : undefined;
  if (t === 1 || t === 2) return v;
  let n = Math.round(v);
  if (UNSIGNED.has(t)) n = Math.abs(n);
  if (INT32.has(t)) n = Math.max(UNSIGNED.has(t) ? 0 : -(2 ** 31), Math.min(UNSIGNED.has(t) ? 2 ** 32 - 1 : 2 ** 31 - 1, n));
  return n;
}
const enumValue = (e, v) => (typeof v === 'number' ? (Number.isInteger(v) ? v : undefined) : typeof v === 'string' && e.values.some((x) => x.name === v) ? v : undefined);
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const WRAPPERS = { 'google.protobuf.DoubleValue': 1, 'google.protobuf.FloatValue': 2, 'google.protobuf.Int64Value': 3, 'google.protobuf.UInt64Value': 4, 'google.protobuf.Int32Value': 5, 'google.protobuf.UInt32Value': 13, 'google.protobuf.BoolValue': 8, 'google.protobuf.StringValue': 9, 'google.protobuf.BytesValue': 12 };

function message(desc, v) {
  switch (desc.typeName) {
    case 'google.protobuf.Timestamp': return typeof v === 'string' && DATE.test(v) ? v : undefined;
    case 'google.protobuf.Duration': return typeof v === 'string' && /^-?\d+(\.\d+)?s$/.test(v) ? v : undefined;
    case 'google.protobuf.FieldMask': return typeof v === 'string' ? v : undefined;
    case 'google.protobuf.Struct': return isObj(v) ? strip(v) : undefined;
    case 'google.protobuf.Value': return strip(v) ?? undefined;
    case 'google.protobuf.ListValue': return Array.isArray(v) ? strip(v) : undefined;
    case 'google.protobuf.Any': return undefined;
    default: if (desc.typeName in WRAPPERS) return scalar(WRAPPERS[desc.typeName], v);
  }
  return clean(desc, v);
}

function clean(desc, v) {
  if (!isObj(v)) return undefined;
  const out = {};
  const oneofs = new Set();
  for (const f of desc.fields) {
    const x = f.jsonName in v ? v[f.jsonName] : v[f.name];
    if (x === undefined || x === null) continue;
    if (f.oneof && oneofs.has(f.oneof)) continue;
    const one = (kind, y) => (kind === 'scalar' ? scalar(f.scalar, y) : kind === 'enum' ? enumValue(f.enum, y) : message(f.message, y));
    let c;
    if (f.fieldKind === 'list') c = Array.isArray(x) ? x.map((y) => one(f.listKind, y)).filter((y) => y !== undefined) : undefined;
    else if (f.fieldKind === 'map') {
      c = isObj(x) ? Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith('__wrkr') && (f.mapKey === 9 || (f.mapKey === 8 ? /^(true|false)$/ : /^-?\d+$/).test(k))).map(([k, y]) => [k, one(f.mapKind, y)]).filter(([, y]) => y !== undefined)) : undefined;
    } else c = one(f.fieldKind, x);
    if (c === undefined) continue;
    if (f.oneof) oneofs.add(f.oneof);
    out[f.jsonName] = c;
  }
  return out;
}
