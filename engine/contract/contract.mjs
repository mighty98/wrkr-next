// An app's data contract: what its code says each API payload holds, and the
// values its UI branches on. Built once per app from its source (extract.mjs
// over sources.mjs), then asked by the state engine, field by field, what a
// field it found the app reading is:
//
//   contract.field(endpoint, path, siblings) -> { type, value, alternatives, evidence } | null
//
// endpoint and path are the engine's own (explore.js): "GET host/api/v2/
// projects/:param/tasks" and "[].labels[].title"; siblings are the other
// properties the app read on the same object. A field is typed, best first:
//   1. by the endpoint's declared response type (a typed client call whose
//      URL template matches the request), walked down the path;
//   2. by the declared object types that have the field and every sibling
//      the app read, when they all agree on its type;
//   3. by how the code uses the property, when every use agrees.
// The values the UI compares a field with (=== 'done', switch cases, enum
// members, literal unions) are its alternatives: the states to reach.
// null means the code doesn't say: the engine searches as before.
import { sourceMaps, repository, bundle } from './sources.mjs';
import { VALUES } from '../state/infer.js';

// (Building a contract reads the app's types with the TypeScript compiler, a
// development dependency: using a built one, --contract <file.json>, needs
// nothing but the file.)
async function extractor() {
  try { return new (await import('./extract.mjs')).Extractor(); } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && /typescript/.test(String(e.message))) throw new Error('building a contract needs typescript: npm i typescript');
    throw e;
  }
}

export async function buildContract({ url = null, repo = null, minified = false, log = () => {} } = {}) {
  const ex = await extractor();
  let source;
  if (repo) {
    let n = 0;
    for (const f of repository(repo)) { ex.addFile(f.path, f.text); n++; }
    source = { kind: 'repository', path: repo, files: n };
  }
  if (url && !minified) {
    const s = await sourceMaps(url);
    const app = s.files.filter((f) => !f.library);
    if (app.length) {
      for (const f of app) ex.addFile(f.path, f.text);
      source = { ...(source ?? {}), kind: source ? 'repository+source maps' : 'source maps', chunks: s.chunks, maps: s.maps, mapFiles: app.length };
    }
  }
  // (Nothing better: the served bundle. Its property names, not its types.)
  if (url && (!source || minified)) {
    const b = await bundle(url);
    for (const f of b.files) ex.addFile(f.path, f.text);
    source = { kind: source ? `${source.kind}+bundle` : 'bundle', chunks: b.chunks };
  }
  ex.finish();
  const json = { app: url, source, built: new Date().toISOString(), ...ex.toJSON() };
  log(`  contract: ${json.files} files (${source?.kind}), ${Object.keys(json.types).length} types, ${Object.keys(json.enums).length} enums, ${json.endpoints.length} typed endpoints, ${Object.keys(json.usage).length} properties used, ${json.branches.length} branches on data`);
  return json;
}

// Values compared with a property, by its name, that are taken as its own
// (more is a name many unrelated objects share).
const MAX_NAMED_VALUES = 6;
// The one id every UUID field holds (a version-4 UUID: validators check
// its version and variant digits).
const UUID = '00000000-0000-4000-8000-000000000001';
// Neutral text that is also a name (an identifier, camelCase).
const GRAPHQL_NAME = 'loremIpsumDolor';
// A date the code names as when something expires (accessTokenExpireTime,
// expiresAt, validUntil): a time to come. The engine's dates are past ones,
// and a token that has always expired is refreshed before every request,
// forever (Memos: RefreshToken, ListSpaces, RefreshToken, ...).
const EXPIRY = /expir|validuntil|notafter/i;
const EXPIRY_DATE = '2099-01-15T10:30:00.000Z';
const expiry = (d, name) => (d?.type === 'date' && EXPIRY.test(name) ? { ...d, value: EXPIRY_DATE, evidence: `${d.evidence}; an expiry: a time to come` } : d);
// A list's token for its next page, or its flag that there is one
// (nextPageToken, nextCursor, hasMore): the last page, always. A page the
// engine answers is the same whatever it asks for, and code that fetches
// pages until there are none (`do { ... } while (pageToken)`) asks forever
// otherwise (Memos: ListSpaces, ListSpaces, ...).
const NEXT_TOKEN = /^next_?(page_?)?(token|cursor|key|marker)$|^(next_?)?cursor$|^continuation_?token$/i;
const MORE = /^has_?(more|next(_?page)?)$/i;
const last = (d, name) => (d?.type === 'string' && NEXT_TOKEN.test(name) ? { ...d, value: '', alternatives: [], evidence: `${d.evidence}; a next page's token: the last page` }
  : d?.type === 'boolean' && MORE.test(name) ? { ...d, value: false, alternatives: [], evidence: `${d.evidence}; whether a next page is: the last page` } : d);
// A string the code names as a URL (subdomainUrl, avatarUrl, href): an
// absolute one. Code hands it to new URL() through helpers the usage
// doesn't follow (Twenty: getWorkspaceUrl(urls) is customUrl ??
// subdomainUrl, and `new URL(lorem)` threw on the sign-in page).
const URL_NAME = /(url|uri|href)$/i;
const URL_VALUE = 'https://example.com/';
// A string named as a host (subdomain, domain, hostname, origin): a valid
// one. Code builds addresses from it (Twenty: `https://${subdomain}.…`), and
// "Lorem ipsum dolor 1" there is "Failed to construct 'URL'" (slot 49).
const HOST_NAME = /^(sub_?domain|domain(_?name)?|host(_?name)?)$/i;
const ORIGIN_NAME = /^(origin|base_?ur[il])$/i;
const url = (d, name) => (d?.type !== 'string' ? d
  : URL_NAME.test(name) || ORIGIN_NAME.test(name) ? { ...d, type: 'text', value: URL_VALUE, alternatives: [], evidence: `${d.evidence}; named as a URL: an absolute one` }
  : HOST_NAME.test(name) ? { ...d, type: 'text', value: /^sub/i.test(name) ? 'acme' : 'acme.example.com', alternatives: [], evidence: `${d.evidence}; named as a host: a valid one` } : d);
// A member of a union named as a settled state (COMPLETED, ACTIVE, done).
const SETTLED = /^(completed?|done|finished|active|ready|enabled|succe(ss|eded|ssful))$/i;
// A flag named as an exception (isImpersonating, hasReachedCurrentPeriodCap,
// isExpired, isSuspended, isLocked): false first, the usual view; true is a
// variant, its banner a state too. Typed true, Twenty's every signed-in page
// showed an impersonation banner and "Credit limit reached" (slot 46).
const EXCEPTION = /^(is|has|was|did)_?\w*?(impersonat|reached|exceed|expired|suspend|locked|blocked|banned|revoked|denied|overdue|failed|trial_?ended)/i;
const exception = (d, name) => (d?.type === 'boolean' && EXCEPTION.test(name) && d.value === true ? { ...d, value: false, alternatives: [true], evidence: `${d.evidence}; named as an exception: false first` } : d);
const ahead = (d, path) => { const name = path.split('.').pop().replace(/\[\]$/, ''); return exception(last(url(expiry(d, name), name), name), name); };

// A type with the type parameters `map` names replaced by their arguments.
const substitute = (t, map) => (Array.isArray(t) ? t.map((x) => substitute(x, map)) : t && typeof t === 'object' ? (t.kind === 'ref' && !t.args && Object.hasOwn(map, t.name) ? map[t.name] : Object.fromEntries(Object.entries(t).map(([k, v]) => [k, substitute(v, map)]))) : t);

export class Contract {
  constructor(json) {
    this.json = json;
    this.types = new Map(Object.entries(json.types ?? {}));
    this.enums = json.enums ?? {};
    this.usage = json.usage ?? {};
    this.stores = json.stores ?? {};
    // (Protobuf file descriptors the code embeds: answers to its RPCs are encoded by them.)
    this.protos = json.protos ?? [];
    this.endpoints = (json.endpoints ?? []).map((e) => ({ ...e, segs: e.path.split('?')[0].split('/').filter(Boolean) }));
    this.memo = new Map();
    this.objects = null;
    this.asked = 0;
    this.answered = { endpoint: 0, siblings: 0, usage: 0 };
  }

  // A declared type with references, intersections and enum members resolved
  // (one level: fields keep their own references until walked into).
  resolve(t, depth = 0) {
    if (!t || depth > 12) return { kind: 'unknown' };
    switch (t.kind) {
      case 'ref': {
        if (t.name in this.enums) return { kind: 'union', of: Object.values(this.enums[t.name]).map((value) => ({ kind: 'literal', value })) };
        const decls = this.types.get(t.name);
        if (!decls) return { kind: 'unknown' };
        // (Several declarations by one name: the one with the most fields.)
        // (A generic one, Page<T>, with its arguments in place of its parameters.)
        const best = decls.map((d) => this.resolve(d.params && t.args ? substitute(d.type, Object.fromEntries(d.params.map((p, i) => [p, t.args[i] ?? { kind: 'unknown' }]))) : d.type, depth + 1)).sort((a, b) => Object.keys(b.fields ?? {}).length - Object.keys(a.fields ?? {}).length)[0];
        return best;
      }
      case 'and': {
        const fields = {};
        for (const p of t.of) { const r = this.resolve(p, depth + 1); if (r.kind === 'object') for (const [k, v] of Object.entries(r.fields)) if (!(k in fields) || fields[k].type.kind === 'unknown') fields[k] = v; }
        return { kind: 'object', fields };
      }
      case 'member': {
        const o = this.resolve(t.of, depth + 1);
        // (T[keyof T]: of status codes, the success one; otherwise any member.)
        if (t.key === '*' && o.kind === 'object') {
          const keys = Object.keys(o.fields);
          const ok = keys.every((k) => /^\d{3}$/.test(k)) ? (keys.find((k) => k === '200') ?? keys.find((k) => k.startsWith('2'))) : null;
          if (ok) return this.resolve(o.fields[ok].type, depth + 1);
          return keys.length ? { kind: 'union', of: keys.map((k) => o.fields[k].type) } : { kind: 'unknown' };
        }
        return o.kind === 'object' && o.fields[t.key] ? this.resolve(o.fields[t.key].type, depth + 1) : { kind: 'unknown' };
      }
      case 'enumMember': {
        const v = this.enums[t.enum]?.[t.member];
        return v === undefined ? { kind: 'unknown' } : { kind: typeof v === 'number' ? 'number' : 'string', enumOf: t.enum };
      }
      default: return t;
    }
  }

  // A response type: a map of status codes ({200: T}) is the success member.
  #response(t) {
    const r = this.resolve(t);
    if (r.kind === 'object') {
      const codes = Object.keys(r.fields).filter((k) => /^\d{3}$/.test(k));
      if (codes.length && codes.length === Object.keys(r.fields).length) {
        const ok = codes.find((c) => c === '200') ?? codes.find((c) => c.startsWith('2'));
        return ok ? r.fields[ok].type : { kind: 'unknown' };
      }
    }
    return t;
  }

  // A GraphQL operation's response: { data: <the operation's generated result
  // type> } (codegen names it after the operation: GetUserQuery, AddTaskMutation).
  // (Not its errors or extensions: the protocol's, never synthesized, shape.js.)
  #operation(name) {
    // (Codegen names an operation's types in PascalCase: query listPlans is
    // ListPlansQuery. Twenty's listPlans was its one contract gap, slot 44.)
    const pascal = name.charAt(0).toUpperCase() + name.slice(1);
    for (const base of [...new Set([name, pascal])]) for (const suffix of ['Query', 'Mutation', 'Subscription', '']) {
      const decls = this.types.get(`${base}${suffix}`);
      if (decls && this.resolve({ kind: 'ref', name: `${base}${suffix}` }).kind === 'object') return { type: { kind: 'object', fields: { data: { type: { kind: 'ref', name: `${base}${suffix}` }, optional: false } } }, path: `${base}${suffix}`, file: decls[0].file };
    }
    return null;
  }

  // The declared response type of an engine endpoint, by URL template, or by
  // the GraphQL operation it was asked for (this.operationOf(endpoint), set by
  // the engine from the request bodies it saw).
  endpointType(endpoint) {
    const op = this.operationOf?.(endpoint);
    if (op) {
      const key = `${endpoint} op:${op}`;
      if (!this.memo.has(key)) this.memo.set(key, this.#operation(op));
      if (this.memo.get(key)) return this.memo.get(key);
    }
    if (this.memo.has(endpoint)) return this.memo.get(endpoint);
    const [method, rest = ''] = endpoint.replace(/ #\w+$/, '').split(' ');
    const segs = rest.split('/').slice(1).filter(Boolean);
    let best = null;
    for (const e of this.endpoints) {
      if (e.method !== method || e.segs.length > segs.length || !e.segs.length) continue;
      let literal = 0, ok = true;
      for (let i = 1; i <= e.segs.length; i++) {
        const t = e.segs[e.segs.length - i], s = segs[segs.length - i];
        if (/^\{.*\}$/.test(t)) { if (!s) ok = false; continue; }
        if (t !== s) { ok = false; break; }
        literal++;
      }
      // (A template matched by its parameters alone matches anything.)
      if (!ok || !literal) continue;
      if (!best || literal > best.literal || (literal === best.literal && e.segs.length > best.e.segs.length)) best = { e, literal };
    }
    const out = best ? { type: this.#response(best.e.response), path: best.e.path, file: best.e.file, rpc: !!best.e.rpc } : null;
    this.memo.set(endpoint, out);
    return out;
  }

  // The type at a field path ("[].labels[].title") inside a type.
  // The one declared type code casts property `key` to, if it names exactly one.
  #castType(key) {
    const names = (this.usage[key]?.declared ?? []).filter((n) => this.resolve({ kind: 'ref', name: n }).kind !== 'unknown');
    return names.length === 1 ? { kind: 'ref', name: names[0] } : null;
  }

  walk(t, path) {
    let cur = t;
    let optional = false;
    for (const seg of path ? path.split('.') : []) {
      const [key, ...arr] = seg.split('[]');
      if (key) {
        const o = this.#strip(this.resolve(cur));
        optional = o.optional;
        // (A payload declared unknown: the type code casts this property to.)
        const cast = o.t.kind === 'unknown' ? this.#castType(key) : null;
        if (cast) { optional = true; cur = cast; } else {
          if (o.t.kind !== 'object' || !o.t.fields[key]) return null;
          optional = !!o.t.fields[key].optional;
          cur = o.t.fields[key].type;
        }
      }
      for (let i = 0; i < arr.length; i++) {
        const l = this.#strip(this.resolve(cur)).t;
        if (l.kind !== 'list') return null;
        cur = l.of;
      }
    }
    const s = this.#strip(this.resolve(cur));
    return { t: s.t, optional: optional || s.optional };
  }

  // Null out of a union; a union of objects is one object with every field.
  #strip(t) {
    if (t.kind !== 'union') return { t, optional: false };
    const of = t.of.map((x) => this.resolve(x)).filter((x) => x.kind !== 'null' && x.kind !== 'unknown');
    const optional = of.length < t.of.length;
    if (!of.length) return { t: { kind: 'unknown' }, optional };
    if (of.every((x) => x.kind === 'literal')) return { t: { kind: 'union', of }, optional };
    if (of.length === 1) return { t: of[0], optional };
    if (of.every((x) => x.kind === 'object')) return { t: { kind: 'object', fields: Object.assign({}, ...of.map((x) => x.fields)) }, optional };
    if (of.every((x) => x.kind === 'string' || x.kind === 'date')) return { t: { kind: 'date' }, optional };
    return { t: { kind: 'union', of }, optional };
  }

  // Every declared object type, resolved (for sibling matching).
  #allObjects() {
    if (this.objects) return this.objects;
    this.objects = [];
    for (const [name] of this.types) {
      const r = this.resolve({ kind: 'ref', name });
      if (r.kind === 'object' && Object.keys(r.fields).length >= 2) this.objects.push({ name, fields: r.fields });
    }
    return this.objects;
  }

  // How the code uses the property at a path. (A list's element: the
  // constants code tests the list for holding, not how it uses the list.)
  #usageAt(path) {
    const prop = path.split('.').pop().replace(/\[\]/g, '');
    const read = prop ? this.usage[prop] : null;
    return read && path.endsWith('[]') ? { kinds: {}, literals: read.members ?? [], optional: 0, sites: read.sites } : read;
  }

  // A GraphQL operation's whole response, as a tree the engine fills at once:
  // { kind: 'object', fields } | { kind: 'list', of } | { kind: 'leaf', d } |
  // { kind: 'unknown' }. A GraphQL client reads (and checks) every field the
  // operation selected, in library code the engine doesn't follow, so the
  // response is declared whole rather than opened field by field. A nullable
  // field is present (null is a variant). An RPC method's output message
  // (proto.mjs) is the same: the protobuf runtime decodes it whole. Null for
  // any other endpoint.
  response(endpoint) {
    const op = this.operationOf?.(endpoint);
    const ep = this.endpointType(endpoint);
    if (!ep || !(ep.rpc || (op && ep.path.toLowerCase().startsWith(op.toLowerCase())))) return null;
    return this.#tree(ep.type, '', `declared response of ${ep.path} (${ep.file})`);
  }

  // The object a REST endpoint declares at a path, as the same tree: its
  // fields typed at once rather than opened one by one as the app's reads
  // are seen (a response a library reads whole first, Vikunja's
  // /admin/overview, never opened its counts, its instance id or its list
  // of features). Null when the endpoint declares no object there.
  object(endpoint, path) {
    const ep = this.endpointType(endpoint);
    const w = ep && this.walk(ep.type, path);
    if (!w || w.t.kind !== 'object') return null;
    return this.#tree(w.t, path, `declared response of ${ep.path} (${ep.file})`);
  }

  // (A type already being filled further up is not filled again: declared
  // types refer to each other, a task's project's tasks.)
  // (owner: the GraphQL type the object being filled names in its
  // __typename, whose schema type declares each field's scalar.)
  #tree(t, path, evidence, depth = 0, seen = new Set(), owner = null) {
    const refs = [t, ...(t.kind === 'union' ? t.of : [])].filter((x) => x?.kind === 'ref').map((x) => x.name);
    if (depth > 16 || refs.some((n) => seen.has(n))) return { kind: 'unknown' };
    const inner = new Set([...seen, ...refs]);
    const s = this.#strip(this.resolve(t)).t;
    if (s.kind === 'object') {
      const typename = s.fields.__typename ? this.resolve(s.fields.__typename.type) : null;
      const named = typename?.kind === 'literal' && typeof typename.value === 'string' ? typename.value : null;
      return { kind: 'object', fields: Object.fromEntries(Object.entries(s.fields).map(([k, f]) => [k, this.#tree(f.type, path ? `${path}.${k}` : k, evidence, depth + 1, inner, named)])) };
    }
    const d = ahead(this.#scalarValue(this.#decide(s, this.#usageAt(path), evidence), owner, path.split('.').pop()), path);
    // (A list of the constants code tests it for is a value of its own.)
    if (s.kind === 'list' && !Array.isArray(d?.value)) return { kind: 'list', of: this.#tree(s.of, `${path}[]`, evidence, depth + 1, inner, owner) };
    return d ? { kind: 'leaf', d } : { kind: 'unknown' };
  }

  // The GraphQL scalar a schema type declares a field as (codegen:
  // `id: Scalars['UUID']['output']`, `createdAt: Maybe<Scalars['DateTime']['output']>`),
  // or null. An operation's result type inlines its scalars as `string`;
  // the schema type its __typename names keeps them.
  #scalar(typename, field) {
    const key = `scalar ${typename}.${field}`;
    if (this.memo.has(key)) return this.memo.get(key);
    let found = null;
    for (const decl of this.types.get(typename) ?? []) {
      let t = decl.type.kind === 'object' ? decl.type.fields?.[field]?.type : null;
      for (let i = 0; t && i < 6 && !found; i++) {
        if (t.kind === 'member' && t.of?.kind === 'member' && t.of.of?.kind === 'ref' && t.of.of.name === 'Scalars') found = t.of.key;
        else if (t.kind === 'member' && t.of?.kind === 'ref' && t.of.name === 'Scalars') found = t.key;
        else if (t.kind === 'ref' && t.args?.length === 1) t = t.args[0]; // Maybe<T>, InputMaybe<T>
        else if (t.kind === 'union') t = t.of.find((x) => x.kind !== 'null');
        else if (t.kind === 'list') t = t.of;
        else t = null;
      }
      if (found) break;
    }
    this.memo.set(key, found);
    return found;
  }

  // A string a schema declares as a UUID or a date scalar is one: code
  // validates it (z.uuid().parse(id), z.iso.datetime()) and joins on it.
  // Every UUID is the same one, so each id one query answers is the id
  // every other query refers to it by (a view's objectMetadataId is the
  // object's id; an object's labelIdentifierFieldMetadataId, a field's).
  // (A String scalar is text, however code elsewhere uses a property of
  // its name: one `new Date(x.firstName)` among eighty reads.)
  #scalarValue(d, owner, field) {
    if (!owner || !['string', 'date'].includes(d?.type) || !field) return d;
    const scalar = this.#scalar(owner, field.replace(/\[\]$/, ''));
    if (!scalar) return d;
    if (scalar === 'String' && d.type === 'date') return { type: 'string', value: null, alternatives: [], evidence: `contract: string, the schema's ${owner}.${field}: a String` };
    if (d.type !== 'string') return d;
    if (/^uuid$/i.test(scalar)) return { ...d, type: 'text', value: UUID, alternatives: [], evidence: `${d.evidence}; the schema's ${owner}.${field}: a UUID, the world's one id` };
    if (/^(date|datetime|timestamp|time|instant)$/i.test(scalar)) return { ...d, type: 'date', value: VALUES.date(1), alternatives: [], evidence: `${d.evidence}; the schema's ${owner}.${field}: a ${scalar}` };
    return d;
  }

  // The values the code compares the property at a path with (status ===
  // 'blocked', priority >= Priority.HIGH), resolved.
  compared(path) {
    return this.#literals(this.#usageAt(path));
  }

  // What the contract says field (endpoint, path) is, as the engine registers it.
  field(endpoint, path, siblings = []) {
    this.asked++;
    const prop = path.split('.').pop().replace(/\[\]/g, '');
    const usage = this.#usageAt(path);
    // 1. The endpoint's declared response type.
    const ep = this.endpointType(endpoint);
    if (ep) {
      const w = this.walk(ep.type, path);
      // (Opened field by field, as the whole response is: the scalar the
      // schema type its object's __typename names declares.)
      const parent = path.includes('.') ? this.walk(ep.type, path.slice(0, path.lastIndexOf('.'))) : null;
      const p = parent && this.#strip(this.resolve(parent.t)).t;
      const typename = p?.kind === 'object' && p.fields.__typename ? this.resolve(p.fields.__typename.type) : null;
      const owner = typename?.kind === 'literal' && typeof typename.value === 'string' ? typename.value : null;
      const d = w && ahead(this.#scalarValue(this.#decide(w.t, usage, `declared response of ${ep.path} (${ep.file})`), owner, prop), path);
      if (d) { this.answered.endpoint++; return d; }
    }
    if (!prop) return null;
    // 2. Declared types that have this field and every sibling the app read.
    const keys = [...new Set([prop, ...siblings])];
    const matches = this.#allObjects().filter((o) => keys.every((k) => k in o.fields));
    if (matches.length && keys.length >= 2) {
      const kinds = matches.map((o) => this.#strip(this.resolve(o.fields[prop].type)).t);
      const agree = kinds.filter((k) => k.kind !== 'unknown');
      if (agree.length && agree.every((k) => k.kind === agree[0].kind || (k.kind === 'union' && agree[0].kind === 'union'))) {
        const d = this.#decide(agree[0], usage, `declared in ${matches.slice(0, 3).map((o) => o.name).join(', ')}${matches.length > 3 ? ` (+${matches.length - 3})` : ''} with ${keys.length - 1} sibling(s)`);
        if (d) { this.answered.siblings++; return d; }
      }
    }
    // 3. How the code uses the property, everywhere it reads it.
    const d = usage && this.#fromUsage(usage, prop);
    if (d) { this.answered.usage++; return d; }
    return null;
  }

  // A stored value (storage id "localStorage:<prefix>.<key>"): what the code
  // reading it by key declares, its default first. Keys match the id's last
  // segment or the whole name after the prefix ("products.datatable").
  // Every stored key the code reads, as a storage id (localStorage:<key>,
  // sessionStorage:<key> where it says so): known before any render reads it.
  storedIds() {
    return Object.entries(this.stores).map(([key, reads]) => `${reads.some((r) => r.session) ? 'sessionStorage' : 'localStorage'}:${key}`);
  }

  stored(id) {
    const name = id.slice(id.indexOf(':') + 1);
    const key = Object.keys(this.stores).filter((k) => name === k || name.endsWith(`.${k}`) || name.endsWith(`:${k}`)).sort((a, b) => b.length - a.length)[0];
    if (!key) return null;
    const reads = this.stores[key];
    const typed = reads.filter((r) => r.type).map((r) => this.#strip(this.resolve(r.type)).t).filter((t) => t.kind !== 'unknown');
    // (Undeclared, or declared where the build didn't ship it: the literals its default can be.)
    const defaults = [...new Set(reads.flatMap((r) => r.defaults ?? []))];
    const fromDefaults = defaults.length > 1 && defaults.every((v) => typeof v === typeof defaults[0]) ? { kind: 'union', of: defaults.map((value) => ({ kind: 'literal', value })) } : null;
    const t = typed.find((x) => x.kind === 'union') ?? fromDefaults ?? typed[0] ?? (typeof reads[0].default === 'boolean' ? { kind: 'boolean' } : typeof reads[0].default === 'number' ? { kind: 'number' } : typeof reads[0].default === 'string' ? { kind: 'string' } : null);
    if (!t) return null;
    const d = this.#decide(t, null, `stored as "${key}" (${reads[0].file})`);
    if (!d) return null;
    // (The default the code reads it with comes first: the app's own starting state.)
    const first = reads.map((r) => r.default).find((v) => v !== null && (v === d.value || d.alternatives.includes(v)));
    if (first !== undefined && first !== d.value) return { ...d, value: first, alternatives: [d.value, ...d.alternatives.filter((v) => v !== first)] };
    if (d.type === 'string' && typeof reads[0].default === 'string') return { ...d, type: 'text', value: reads[0].default };
    return d;
  }

  // Values the UI compares the property with, resolved (enum members by name).
  #literals(usage) {
    const out = [];
    for (const l of usage?.literals ?? []) {
      const v = l && typeof l === 'object' ? this.enums[l.enum]?.[l.member] : l;
      if (v !== undefined && !out.some((x) => Object.is(x, v))) out.push(v);
    }
    // (A member compared with names its enum: the other members too.)
    for (const l of usage?.literals ?? []) if (l && typeof l === 'object' && this.enums[l.enum]) for (const v of Object.values(this.enums[l.enum])) if (!out.some((x) => Object.is(x, v))) out.push(v);
    return out;
  }

  #decide(t, usage, evidence) {
    const lits = this.#literals(usage);
    const ofKind = (k) => lits.filter((v) => typeof v === k);
    const used = usage?.kinds ?? {};
    switch (t.kind) {
      case 'number': {
        const vs = ofKind('number').length <= MAX_NAMED_VALUES ? ofKind('number') : [];
        return { type: 'number', value: vs[0] ?? VALUES.number(1), alternatives: vs.slice(1), evidence: `contract: number, ${evidence}` };
      }
      case 'boolean': return { type: 'boolean', value: true, alternatives: [false], evidence: `contract: boolean, ${evidence}` };
      case 'date': return { type: 'date', value: VALUES.date(1), alternatives: [], evidence: `contract: date, ${evidence}` };
      case 'string': {
        // (A string the code parses as a date is a date: generated clients type timestamps as strings.)
        if (used.date && !used.number && !used.list) return { type: 'date', value: VALUES.date(1), alternatives: [], evidence: `contract: string used as a date, ${evidence}` };
        // (A string the code writes into a GraphQL document as a name is a
        // name: text with spaces there is a syntax error, every query built
        // with it fails.)
        if (used.name) return { type: 'text', value: GRAPHQL_NAME, alternatives: [], evidence: `contract: string used as a name in a GraphQL document, ${evidence}` };
        // (Plain text: where it lands on the page (text, image, link) is still
        // found by the engine's marker; it is not searched in logic. The
        // values code compares a property of this name with are its
        // alternatives, when they are few: a common name (`.name`, `.key`)
        // is compared with many unrelated values across an app.)
        const vs = ofKind('string');
        const alts = vs.length <= MAX_NAMED_VALUES ? vs : [];
        return { type: 'string', value: null, alternatives: alts, evidence: `contract: string${alts.length ? ` compared with ${alts.length} value(s)` : ''}, ${evidence}` };
      }
      case 'union': {
        const vs = t.of.filter((x) => x.kind === 'literal').map((x) => x.value);
        if (!vs.length) return null;
        const kind = typeof vs[0] === 'number' ? 'number' : typeof vs[0] === 'boolean' ? 'boolean' : 'text';
        // (A member named as a settled state comes first: the app as its
        // users mostly see it, past the steps before. Twenty's onboardingStatus
        // first member, PLAN_REQUIRED or BOOK_ONBOARDING, sent every signed-in
        // page to /book-call; COMPLETED lands on its real pages.)
        const settled = vs.find((v) => typeof v === 'string' && SETTLED.test(v));
        if (settled !== undefined && settled !== vs[0]) return { type: kind, value: settled, alternatives: vs.filter((v) => v !== settled), evidence: `contract: one of ${vs.length} values, ${evidence}; named as settled: first` };
        return { type: kind, value: vs[0], alternatives: vs.slice(1), evidence: `contract: one of ${vs.length} values, ${evidence}` };
      }
      case 'literal': return { type: typeof t.value === 'number' ? 'number' : typeof t.value === 'boolean' ? 'boolean' : 'text', value: t.value, alternatives: [], evidence: `contract: constant, ${evidence}` };
      case 'list': {
        // (A list the code tests for constants (features.includes(ADMIN))
        // holds them, so what each one gates runs; empty is its alternative.
        // Its plain elements are no fields to find.)
        const members = this.#literals({ literals: usage?.members ?? [] });
        if (members.length && members.length <= MAX_NAMED_VALUES && members.every((v) => typeof v === typeof members[0] && typeof v !== 'object')) {
          return { type: 'list', value: members, alternatives: [[]], evidence: `contract: list holding the ${members.length} constant(s) code tests it for, ${evidence}` };
        }
        return { type: 'list', value: 'list', alternatives: [], evidence: `contract: list, ${evidence}` };
      }
      case 'object': return { type: 'object', value: 'object', fields: Object.keys(t.fields ?? {}), alternatives: [], evidence: `contract: object, ${evidence}` };
      default: return null;
    }
  }

  #fromUsage(u, prop) {
    const k = Object.keys(u.kinds ?? {}).filter((x) => x !== 'flag' && x !== 'encoded');
    const lits = this.#literals(u);
    if (k.length === 1) {
      const [kind] = k;
      const ev = `contract: used as a ${kind} in app code (${u.kinds[kind]} use(s) of .${prop})`;
      if (kind === 'number') return { type: 'number', value: lits.find((v) => typeof v === 'number') ?? VALUES.number(1), alternatives: lits.filter((v) => typeof v === 'number').slice(1), evidence: ev };
      if (kind === 'list') return { type: 'list', value: 'list', alternatives: [], evidence: ev };
      if (kind === 'date') return { type: 'date', value: VALUES.date(1), alternatives: [], evidence: ev };
      if (kind === 'boolean') return { type: 'boolean', value: true, alternatives: [false], evidence: ev };
      if (kind === 'object') return { type: 'object', value: 'object', alternatives: [], evidence: ev };
      if (kind === 'text') { const vs = lits.filter((v) => typeof v === 'string'); return { type: 'string', value: null, alternatives: vs.length <= MAX_NAMED_VALUES ? vs : [], evidence: ev }; }
    }
    // Compared only with a few literals of one kind: a value of that kind.
    if (!k.length && lits.length && lits.length <= MAX_NAMED_VALUES) {
      const kinds = new Set(lits.map((v) => (v === null ? 'null' : typeof v)));
      kinds.delete('null');
      if (kinds.size === 1) {
        const [kind] = kinds;
        const vs = lits.filter((v) => typeof v === kind);
        const ev = `contract: compared with ${vs.length} ${kind} value(s) in app code`;
        if (kind === 'string') return { type: 'string', value: null, alternatives: vs, evidence: ev };
        if (kind === 'boolean') return { type: 'boolean', value: true, alternatives: [false], evidence: ev };
        return { type: 'number', value: vs[0], alternatives: vs.slice(1), evidence: ev };
      }
    }
    return null;
  }

  // The states the code says to reach: per component, each branch on data,
  // plus empty/missing/error for each list and record a typed endpoint returns.
  plan() {
    const byComponent = {};
    for (const b of this.json.branches ?? []) {
      const c = (byComponent[`${b.file}#${b.component}`] ??= new Map());
      const key = `${b.prop}|${b.kind}`;
      const prev = c.get(key);
      // (A comparison with another value, `id === task.project_id`, names no
      // state; with an enum's member, that member's value.)
      const values = (b.values ?? []).map((v) => (v && typeof v === 'object' ? this.enums[v.enum]?.[v.member] : v)).filter((v) => v !== undefined);
      c.set(key, { prop: b.prop, kind: values.length || b.kind === 'flag' ? b.kind : 'flag', values: [...new Set([...(prev?.values ?? []), ...values])] });
    }
    const components = Object.fromEntries(Object.entries(byComponent).map(([k, m]) => [k, [...m.values()]]));
    const records = this.endpoints.map((e) => {
      const r = this.#strip(this.resolve(this.#response(e.response))).t;
      const shape = r.kind === 'list' ? 'list' : r.kind === 'object' ? 'record' : r.kind;
      return { endpoint: `${e.method} ${e.path}`, shape, states: shape === 'list' ? ['empty', 'many', 'error', 'loading'] : shape === 'record' ? ['missing', 'error', 'loading'] : ['error', 'loading'] };
    });
    const branchStates = Object.values(components).reduce((n, bs) => n + bs.reduce((m, b) => m + (b.kind === 'equals' ? b.values.length : 2), 0), 0);
    return { components, records, counts: { components: Object.keys(components).length, branchStates, recordStates: records.reduce((n, r) => n + r.states.length, 0) } };
  }
}
