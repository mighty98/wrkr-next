// Protobuf schemas as contract types. An app that talks Connect or gRPC-web
// embeds its schema in its code: the file descriptors its generated code
// carries (protobuf-es fileDesc("Ch...")), found in any source the contract
// reads, served bundles included (rpc.js descriptorsIn). Each message is a
// declared object type, each enum an enum, and each service method an
// endpoint, POST /<package>.<Service>/<Method>, whose response is the
// method's output message: the same declared types the contract reads from
// TypeScript, so a field is typed, and its alternatives found, as any other.
import { descriptorFiles } from '../state/rpc.js';

// Field types (FieldDescriptorProto.Type).
const NUMBER = new Set([1, 2, 3, 4, 5, 6, 7, 13, 15, 16, 17, 18]);
const BOOL = 8, STRING = 9, MESSAGE = 11, BYTES = 12, ENUM = 14, REPEATED = 3;
// Well-known types, as their JSON form is: a timestamp is a date string, a
// wrapper its value; what holds any value at all is unknown.
const WKT = {
  'google.protobuf.Timestamp': { kind: 'date' },
  'google.protobuf.Duration': { kind: 'literal', value: '60s' },
  'google.protobuf.FieldMask': { kind: 'literal', value: '' },
  'google.protobuf.Empty': { kind: 'object', fields: {} },
  'google.protobuf.Struct': { kind: 'unknown' },
  'google.protobuf.Value': { kind: 'unknown' },
  'google.protobuf.ListValue': { kind: 'unknown' },
  'google.protobuf.Any': { kind: 'unknown' },
  'google.protobuf.BoolValue': { kind: 'boolean' },
  'google.protobuf.StringValue': { kind: 'string' },
  'google.protobuf.BytesValue': { kind: 'literal', value: '' },
  ...Object.fromEntries(['Double', 'Float', 'Int64', 'UInt64', 'Int32', 'UInt32'].map((n) => [`google.protobuf.${n}Value`, { kind: 'number' }])),
};
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// { types: name -> [{ file, type }], enums: name -> { member: number }, endpoints }
export function protoContract(b64s) {
  const types = new Map(), enums = new Map(), endpoints = [];
  const files = descriptorFiles(b64s);
  // (Map fields are repeated entries of a nested message marked as one.)
  const entries = new Map();
  const index = (prefix, ms) => { for (const m of ms) { if (m.options?.mapEntry) entries.set(`${prefix}${m.name}`, m); index(`${prefix}${m.name}.`, m.nestedType); } };
  for (const f of files) index(f.package ? `${f.package}.` : '', f.messageType);
  const one = (x) => {
    if (NUMBER.has(x.type)) return { kind: 'number' };
    if (x.type === BOOL) return { kind: 'boolean' };
    if (x.type === STRING) return { kind: 'string' };
    if (x.type === BYTES) return { kind: 'literal', value: '' };
    const name = x.typeName.replace(/^\./, '');
    if (x.type === ENUM) return { kind: 'ref', name };
    if (x.type === MESSAGE) return WKT[name] ?? { kind: 'ref', name };
    return { kind: 'unknown' };
  };
  const fieldType = (x) => {
    const entry = x.label === REPEATED && x.type === MESSAGE && entries.get(x.typeName.replace(/^\./, ''));
    if (entry) {
      // (A map is an object: one entry, under a key of the key's type.)
      const [k, v] = [entry.field.find((y) => y.number === 1), entry.field.find((y) => y.number === 2)];
      return { kind: 'object', fields: { [k?.type === STRING ? 'key' : '1']: { type: one(v), optional: false } } };
    }
    return x.label === REPEATED ? { kind: 'list', of: one(x) } : one(x);
  };
  const declare = (prefix, file, ms, es) => {
    for (const e of es) {
      // (The zero value is "unspecified" by convention: the others first.)
      const vs = [...e.value].sort((a, b) => (a.number === 0) - (b.number === 0));
      enums.set(`${prefix}${e.name}`, Object.fromEntries(vs.map((v) => [v.name, v.number])));
    }
    for (const m of ms) {
      const name = `${prefix}${m.name}`;
      declare(`${name}.`, file, m.nestedType, m.enumType);
      if (m.options?.mapEntry) continue;
      const fields = {};
      // (A oneof holds one member: its first, as rpc.js encodes it. The others are a choice the
      // request makes, not fields the answer has.)
      const oneofs = new Set();
      for (const x of m.field) {
        const oneof = own(x, 'oneofIndex') && !x.proto3Optional ? x.oneofIndex : null;
        if (oneof !== null && oneofs.has(oneof)) continue;
        if (oneof !== null) oneofs.add(oneof);
        fields[x.jsonName || x.name] = { type: fieldType(x), optional: x.proto3Optional || oneof !== null || x.type === MESSAGE };
      }
      types.set(name, [{ file: file.name, type: { kind: 'object', fields } }]);
    }
  };
  for (const f of files) {
    const prefix = f.package ? `${f.package}.` : '';
    declare(prefix, f, f.messageType, f.enumType);
    for (const s of f.service) {
      for (const m of s.method) endpoints.push({ method: 'POST', path: `/${prefix}${s.name}/${m.name}`, response: { kind: 'ref', name: m.outputType.replace(/^\./, '') }, file: f.name, rpc: true });
    }
  }
  return { types, enums, endpoints, files: files.length };
}
