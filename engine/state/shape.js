// Response shapes learned from what the UI reads. A field starts as an
// unknown placeholder ({}); if the UI reads into it, it becomes an object (or
// an array); if it reads nothing, its type is inferred by observation
// (infer.js) and recorded in the field registry, once, for every route and
// world that uses the same endpoint.
import { VALUES } from './infer.js';

const UNKNOWN = Symbol('unknown');
export const MAX_LIST_NESTING = 4;

// A key that is the app's clock (a 10- or 13-digit number within a day of
// now, seconds or milliseconds) is not data: SvelteKit keys its stored scroll
// positions and snapshots by Date.now(), so every render read a key no render
// had, the world never settled, and each settle spent its whole budget (a
// searched field cost 167 renders signed in on realworld's /editor).
export function clockKey(k) {
  if (!/^\d{10}$|^\d{13}$/.test(k ?? '')) return false;
  const n = Number(k);
  return Math.abs((k.length === 10 ? n * 1000 : n) - Date.now()) < 86_400_000;
}

// A GraphQL response's errors and extensions are the protocol's, not data:
// a response that answers has none. Synthesized from how the app reads them
// (a list of messages), Apollo threw them on every render (Twenty:
// CombinedGraphQLErrors: zq); errors are an error variant's. explore.js sets
// which endpoints are GraphQL (render.js isGraphQL).
export const protocol = { graphql: (endpoint) => false };
const GRAPHQL_PROTOCOL = new Set(['errors', 'extensions']);
export const protocolField = (endpoint, path, prop) => !path && GRAPHQL_PROTOCOL.has(prop) && protocol.graphql(endpoint);

// The type a method call on a value says it has: one only strings have
// (startsWith, toUpperCase, padStart) makes it text; one only numbers have
// (toFixed) a number. Called on a value of another type it throws, or, the
// error caught and shown (Vue's errorHandler), the page shows the error:
// Vikunja's projects' hex_color, read with .startsWith, was typed object
// because "the app reads its fields", and 33 pages showed "e.hex_color.
// startsWith is not a function" (curve 136).
export function typeHint(prop) {
  if (typeof prop !== 'string' || prop in Object.prototype || prop in Array.prototype) return null;
  if (prop in String.prototype && !(prop in Number.prototype)) return 'string';
  if (prop in Number.prototype && !(prop in String.prototype)) return 'number';
  return null;
}

export class Shapes {
  constructor() {
    this.byEndpoint = new Map();
    this.hints = new Map(); // "<endpoint>|<path>" -> 'string' | 'number' (language methods called on it)
    this.fields = new Map(); // "<endpoint>|<path>" -> { type, value, evidence, alternatives, contexts }
    this.rejected = new Set(); // library reads tried as fields whose value never reached the page
    this.viaLibrary = new Set(); // fields a library read whose value reached the page
  }

  get(endpoint) {
    if (!this.byEndpoint.has(endpoint)) this.byEndpoint.set(endpoint, placeholder());
    return this.byEndpoint.get(endpoint);
  }

  // Record one read of a missing field: "<endpoint>|<path>|<prop>".
  // Returns true if the shape changed.
  record(entry) {
    const [endpoint, path, prop] = entry.split('|');
    // (A framework's protocol, recognised in any world, is never a field.
    // A type hint is no field either: a library calling startsWith on unknowns
    // at two paths (confirmLibraryReads) rejects "startsWith" as its protocol,
    // and the app's own call then typed nothing; Vikunja's hex_color stayed a
    // marker object on every page, slot 148.)
    if ((this.rejected.has(`*|${prop}`) && !typeHint(prop)) || protocolField(endpoint, path, prop)) return false;
    // (Nor a key that is the app's clock, clockKey.)
    if ([...path.split(/[.[\]]/), prop].some(clockKey)) return false;
    let node = this.get(endpoint);
    let parent = null;
    let parentKey = null;
    for (const seg of path ? path.split('.') : []) {
      const [key, ...arr] = seg.split('[]');
      if (key) { parent = node; parentKey = key; node = node?.[key]; }
      for (let i = 0; i < arr.length; i++) { parent = node; parentKey = 0; node = node?.[0]; }
      if (node === undefined || node === null) return false;
    }
    // A method of the language's own string or number prototype called on an
    // unknown is a hint about its type, not a data field.
    // (Typed by one only its own prototype has, typeHint: startsWith,
    // toUpperCase, toFixed. A method a list or any object shares, length,
    // slice, includes, toString, says nothing; it is no field either.)
    // (Typed now, in this world: a text, or a number. Left an unknown until
    // the search typed it, every render before that served the marker object,
    // and its call threw: on Vikunja the projects' hex_color stayed one
    // through the start page's learning (the field is read in logic, typed
    // last), so every base render of pass 0 showed "e.hex_color.startsWith
    // is not a function" and ~65 of a run's 201 states kept it (gate
    // 20261117-162705). Its evidence stays 'none': the search may still find
    // it a date, or absent (explore.js fits).)
    if (isPlaceholder(node) && prop !== '@array' && (prop in String.prototype || prop in Number.prototype)) {
      const hint = typeHint(prop);
      if (!hint) return false;
      const key = `${endpoint}|${path}`;
      this.hints.set(key, hint);
      const value = hint === 'string' ? VALUES.text(1) : VALUES.number(1);
      if (parent) parent[parentKey] = value; else this.byEndpoint.set(endpoint, value);
      if (!this.fields.has(key)) this.fields.set(key, { type: hint === 'string' ? 'text' : 'number', value, evidence: 'none', hint: `.${prop}() called on it, a method only ${hint}s have`, alternatives: [], contexts: [] });
      return true;
    }
    // (Run-time budget: lists nested in lists stop here. A value an app walks
    // character by character would otherwise open a list in every element.)
    if (prop === '@array' && path.endsWith('[]'.repeat(MAX_LIST_NESTING))) return false;
    if (prop === '@array') {
      // (An object whose only fields are a list's own, length: what an
      // unknown became when the app read its length first and iterated it
      // after (Mealie's sidebar: if (!Z.value?.length) return []; [...Z.value]).
      // Iterated, it is the list.)
      // (Or whose only fields are indexes: the app read items[0] before it
      // knew items, which recorded a field "0" (a string's first letter reads
      // the same way, so the read alone says nothing), then iterated it. Kept
      // an object, Vikunja's time entries were { "0": {...} } and every
      // signed-in page threw "(e.items ?? []).map is not a function", 35 of
      // 59 routes broken; read as a list on the index alone, Mealie's names
      // read for initials became lists, 22 -> 9 of 65. Iterated, it is the
      // list, its element what index 0 was learned to be.)
      const listLike = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k === 'length' || /^\d+$/.test(k));
      const asList = (v) => [v && typeof v === 'object' && !Array.isArray(v) && v['0'] !== undefined ? v['0'] : placeholder()];
      // (An empty object the app iterates is a list too: a contract's "any",
      // typed {}, holds nothing that says otherwise, and how the app uses it is
      // the truth for rendering. Twenty's objectRecordsPermissions, declared
      // any, mapped: "r.map is not a function" on every signed-in page, slot
      // 52. An object with fields of its own stays one: a library probing it
      // for .map or .forEach doesn't make it a list.)
      const empty = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && !isPlaceholder(v) && Object.keys(v).length === 0;
      const listable = (v) => isPlaceholder(v) || isObjectHypothesis(v) || listLike(v) || empty(v);
      if (!parent) { if (listable(node)) { this.byEndpoint.set(endpoint, asList(node)); return true; } return false; }
      if (Array.isArray(parent[parentKey]) || !listable(parent[parentKey])) return false;
      parent[parentKey] = asList(parent[parentKey]);
      return true;
    }
    if (node === null || typeof node !== 'object' || Array.isArray(node) || prop in node) return false;
    delete node[UNKNOWN];
    // Real fields replace the sentinel key of an "object" hypothesis.
    if (prop !== OBJECT_SENTINEL) delete node[OBJECT_SENTINEL];
    node[prop] = placeholder();
    return true;
  }

  // Fields whose type must be inferred in this render: placeholders the app
  // read, placeholders inside an object a library copied (reads of the copy
  // can't be seen), fields a library reads that were kept because their value
  // reached the page, plus fields typed without evidence elsewhere that the
  // app reads in a context not tried yet. A payload only a library touched
  // (a data library resolving a request) isn't needed by this page yet.
  open(m, context, { placeholdersOnly = false, declared = null } = {}) {
    const touched = new Set([...m.touched.app, ...m.touched.other]);
    // Payloads read for the first time (a stored value) exist from now on.
    for (const e of touched) if (e.endsWith('|') && e.indexOf('|') === e.length - 1) this.get(e.slice(0, -1));
    const appTouched = new Set(m.touched.app);
    const copied = new Set([...m.copied.app, ...m.copied.other]);
    const out = [];
    const handle = (endpoint, path, get, set) => ({ endpoint, path, key: `${endpoint}|${path}`, get, set: (v) => set(structural(v)) });
    const visit = (node, endpoint, path) => {
      for (const key of Object.keys(node)) {
        // (A property found to be a framework's protocol isn't a field.)
        if (!Array.isArray(node) && this.rejected.has(`*|${key}`)) continue;
        const child = node[key];
        const childPath = Array.isArray(node) ? `${path}[]` : path ? `${path}.${key}` : key;
        const id = `${endpoint}|${childPath}`;
        const f = handle(endpoint, childPath, () => node[key], (v) => { node[key] = v; });
        if (isPlaceholder(child)) {
          // (An element is read by the built-in the app iterated with.)
          const iterated = Array.isArray(node) && appTouched.has(`${endpoint}|${path}.@iterate`);
          if (appTouched.has(id) || iterated || copied.has(`${endpoint}|${path}`) || (this.viaLibrary.has(id) && touched.has(id))) out.push(f);
        } else if (child && typeof child === 'object') visit(child, endpoint, childPath);
        else if (!placeholdersOnly && this.fields.get(id)?.evidence === 'none' && appTouched.has(id) && !this.fields.get(id).contexts.includes(context)) out.push(f);
      }
    };
    for (const [endpoint, root] of [...this.byEndpoint].sort(([a], [b]) => (a < b ? -1 : 1))) {
      // The payload itself can be the unknown (e.g. a stored value the app
      // only checks for emptiness).
      if (isPlaceholder(root)) {
        // (A stored or decoded session is read by whatever decodes it, often
        // a library: its root is open as soon as anything has it.)
        const session = endpoint.startsWith('storage:') || endpoint.startsWith('decoded:');
        // (A response's body is not: parsing it is not reading it. Its root
        // stays the empty recording object, every read of it seen; opened,
        // it was given a text marker, and a read of its items on the string
        // was seen by no one. Mealie's /api/recipes, parsed by axios (app
        // code: no source maps) before u ? u.items : [] read it, was typed
        // text and every run threw on the items' length, slot 91. Turned
        // into text by the app, probe .@text, it is opened: a body that is text.)
        // (Nor one the contract declares whole, an RPC method's output
        // message or a GraphQL response: opened, it is filled from the
        // declaration, explore byContract (rpc-explore, gate-1111).)
        const response = /^[A-Z]+ /.test(endpoint);
        if ((response ? appTouched.has(`${endpoint}|.@text`) || (declared?.(endpoint) && touched.has(`${endpoint}|`)) : appTouched.has(`${endpoint}|`)) || (session && touched.has(`${endpoint}|`))) out.push(handle(endpoint, '', () => this.byEndpoint.get(endpoint), (v) => this.byEndpoint.set(endpoint, v)));
        continue;
      }
      if (root && typeof root === 'object') visit(root, endpoint, '');
    }
    // (In a fixed order: a payload's fields are in the order the app first
    // read them, which two responses arriving in another order change, and
    // a session's fields are decided one after another.)
    return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  // Concrete JSON for an endpoint (placeholders are sent as { __wrkrp: 1 }).
  // (A GraphQL response the engine decided is the protocol's envelope: an
  // object with data, null where nothing is known. A text marker or {} at
  // its root has neither data nor errors, which Apollo throws on: "Server
  // response was malformed for query 'ObjectMetadataItems'", Twenty signed
  // in, slot 38. Unknown, it stays a placeholder: its reads are learned.)
  body(endpoint) {
    const v = this.get(endpoint);
    const b = mark(v);
    if (!protocol.graphql(endpoint) || isPlaceholder(v)) return b;
    return b && typeof b === 'object' && !Array.isArray(b) && 'data' in b ? b : { data: null };
  }
  // Every body, for one render's world.
  bodies() { return Object.fromEntries([...this.byEndpoint.keys()].map((e) => [e, this.body(e)])); }

  // Independent copy (keeps unknown markers), for lookahead in a hypothetical world.
  clone() {
    const copy = new Shapes();
    for (const [k, v] of this.byEndpoint) copy.byEndpoint.set(k, deep(v));
    copy.hints = new Map(this.hints);
    copy.fields = new Map(this.fields);
    copy.rejected = new Set(this.rejected);
    copy.viaLibrary = new Set(this.viaLibrary);
    return copy;
  }

  // Become another world (one learned instead of this one), in place: what
  // holds this world holds that one's bodies and fields.
  replaceWith(other) {
    const copy = other.clone();
    // (Library reads this one rejected stay rejected: those are the app's,
    // whatever the world.)
    for (const r of this.rejected) copy.rejected.add(r);
    for (const k of ['byEndpoint', 'hints', 'fields', 'rejected', 'viaLibrary']) this[k] = copy[k];
  }

  // Node at a field path (undefined if the path isn't there).
  at(endpoint, path) {
    let node = this.byEndpoint.get(endpoint);
    for (const seg of path ? path.split('.') : []) {
      const [key, ...arr] = seg.split('[]');
      if (key) node = node?.[key];
      for (let i = 0; i < arr.length; i++) node = node?.[0];
    }
    return node;
  }

  // Put a value (or 'list' / 'object' hypothesis) at a field path.
  setAt(endpoint, path, v) {
    if (!path) { this.byEndpoint.set(endpoint, structural(v)); return; }
    let node = this.get(endpoint);
    const segs = path.split('.');
    // (A path through a parent this body doesn't have, a field a contract
    // types under a value not there: no change, as setPath does. Overnight
    // Vikunja's run died on one: "Cannot set properties of undefined
    // (setting 'email')".)
    const into = () => node !== null && typeof node === 'object';
    for (const [n, seg] of segs.entries()) {
      const [key, ...arr] = seg.split('[]');
      const last = n === segs.length - 1 && !arr.length;
      if (!into()) return;
      // (A list's own property, its length, is no field: set, it is the list's
      // size ("Invalid array length", main's metadata-explore suite).)
      if (key && Array.isArray(node) && !/^\d+$/.test(key)) return;
      if (key) { if (last) { node[key] = structural(v); return; } node = node[key]; }
      for (let i = 0; i < arr.length; i++) {
        if (!into()) return;
        if (n === segs.length - 1 && i === arr.length - 1) { node[0] = structural(v); return; }
        node = node[0];
      }
    }
  }

  // Take what another world learned beyond this one: wherever this world
  // still has an unknown (or nothing), the other world's value; fields typed
  // there and not here; library reads it rejected. Never overwrites.
  adopt(other) {
    for (const r of other.rejected) this.rejected.add(r);
    const merge = (mine, theirs) => {
      if (isPlaceholder(mine)) return isPlaceholder(theirs) ? mine : deep(theirs);
      if (Array.isArray(mine) && Array.isArray(theirs)) { if (mine.length && theirs.length) mine[0] = merge(mine[0], theirs[0]); return mine; }
      if (mine && typeof mine === 'object' && !Array.isArray(mine) && theirs && typeof theirs === 'object' && !Array.isArray(theirs)) {
        if (!isPlaceholder(theirs)) for (const [k, v] of Object.entries(theirs)) if (!this.rejected.has(`*|${k}`)) mine[k] = k in mine ? merge(mine[k], v) : deep(v);
        if (Object.keys(mine).some((k) => k !== OBJECT_SENTINEL)) delete mine[OBJECT_SENTINEL];
        return mine;
      }
      return mine;
    };
    for (const [e, v] of other.byEndpoint) this.byEndpoint.set(e, this.byEndpoint.has(e) ? merge(this.byEndpoint.get(e), v) : deep(v));
    for (const [k, f] of other.fields) if (!this.fields.has(k)) this.fields.set(k, f);
    for (const v of other.viaLibrary) this.viaLibrary.add(v);
    // (What the other world learned before it knew a protocol goes too.)
    for (const r of this.rejected) if (r.startsWith('*|')) this.prune(r.slice(2));
    for (const [k, h] of other.hints) if (!this.hints.has(k)) this.hints.set(k, h);
  }

  // Forget a property everywhere (a framework's protocol read, not a field):
  // an object left with no fields is unknown again.
  prune(prop) {
    let changed = false;
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach((x, i) => { node[i] = walk(x); }); return node; }
      if (!node || typeof node !== 'object' || isPlaceholder(node)) return node;
      if (prop in node) { delete node[prop]; changed = true; }
      for (const k of Object.keys(node)) node[k] = walk(node[k]);
      return Object.keys(node).length ? node : placeholder();
    };
    for (const [e, v] of this.byEndpoint) this.byEndpoint.set(e, walk(v));
    for (const k of [...this.fields.keys()]) if (k.split('|')[1]?.split(/\.|\[\]/).includes(prop)) { this.fields.delete(k); changed = true; }
    return changed;
  }

  toJSON() { return Object.fromEntries([...this.byEndpoint].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))])); }
}

const deep = (v) => {
  if (isPlaceholder(v)) return placeholder();
  if (Array.isArray(v)) return v.map(deep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]));
  return v;
};

// Serialize, sending unknown fields as { __wrkrp: 1 } so the probe can tell
// when the UI consumes something whose type isn't known yet.
function mark(node) {
  if (isPlaceholder(node)) return { __wrkrp: 1 };
  if (Array.isArray(node)) return node.map(mark);
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, mark(v)]));
  return node;
}

export function placeholder() { const o = {}; Object.defineProperty(o, UNKNOWN, { value: true, enumerable: false, configurable: true }); return o; }

// Structural hypotheses. An unknown looks empty, and apps often branch on
// emptiness, so "object" is tested as a non-empty object: one sentinel key
// holding an unknown. If the app then reads real fields, they're recorded and
// the sentinel key is dropped (see record()).
export const OBJECT_SENTINEL = 'zqk';
function structural(v) {
  if (v === 'list') return [placeholder()];
  if (v === 'object') return { [OBJECT_SENTINEL]: placeholder() };
  return v;
}
export function isPlaceholder(v) { return !!v && typeof v === 'object' && !Array.isArray(v) && v[UNKNOWN] === true && Object.keys(v).length === 0; }
const isObjectHypothesis = (v) => !!v && typeof v === 'object' && Object.keys(v).length === 1 && OBJECT_SENTINEL in v;

// HTTP error classes worth distinguishing in a UI: bad input, not signed in,
// forbidden, not found, conflict, validation, rate limited, server error.
export const ERROR_STATUSES = [400, 401, 403, 404, 409, 422, 429, 500];
// (The classes apps tell apart; the others are rendered only when the app's own code compares a
// status with them, explore.js statusesOf.)
export const DEFAULT_STATUSES = [400, 401, 404, 500];
// A long list to stress layout (scrolling, reflow) when the app's requests
// name no page size to cross.
const LONG_LIST = 50;
// (The largest page a request names that the engine makes: past it, the number is no page size.)
const MAX_PAGE = 1000;
// Long text: the same value repeated, to stress wrapping and truncation.
const LONG_TEXT_REPEAT = 30;

// Variants of a body, one change at a time, for coverage-guided exploration.
//   fields:  Map("<path>" -> registry entry) for leaves (list elements as
//            "[]"): its type decides the edge values tried, and every
//            alternative the app treats differently is tried too.
//   numbers: numeric values seen in this endpoint's requests (e.g. limit=10).
//            One more than each crosses the app's own thresholds (pagination).
//   rank:    each variant's rank (VARIANT_RANKS): the order explore.js renders
//            them in, so the ones most likely to show another screen come
//            before the ones most likely to repeat one. (Layout variants are
//            kept whatever code they run: all of them are rendered.)
export const VARIANT_RANKS = ['absent', 'layout', 'edge', 'more errors'];
//   statuses: the error statuses rendered (DEFAULT_STATUSES and those the app's code compares).
//   read:    paths (list elements as "[]") the page read in its base render; a leaf it didn't
//            read can't change the page: no variant of it (null when not known).
//   onSkip:  told of each leaf left out as not read.
export function* variants(body, endpoint, { fields = new Map(), numbers = [], errors = true, pending = true, statuses = ERROR_STATUSES, read = null, onSkip = () => {} } = {}) {
  if (errors) {
    // (The first error status is an error screen; the others most often show the same one.)
    for (const [i, status] of statuses.entries()) yield { name: `error ${status}`, status, key: `${endpoint} [${status}]`, rank: i ? 3 : 0 };
    if (pending) yield { name: 'never responds', pending: true, rank: 0 };
  }
  // (A number the request sent is a page size only if a page could hold it:
  // a timestamp or an id is no length, and over 2^32 elements is no list.
  // Mealie: "Invalid array length" ended a run.)
  const beyond = numbers.filter((n) => Number.isInteger(n) && n > 0 && n <= MAX_PAGE).map((n) => n + 1);
  const sizes = beyond.length ? beyond : [LONG_LIST];
  const paths = [];
  const walk = (node, path) => {
    if (Array.isArray(node)) { paths.push([path, node]); if (node[0] && typeof node[0] === 'object') walk(node[0], `${path}[0]`); return; }
    if (node && typeof node === 'object' && !node.__wrkrp) {
      // A nested object can be absent too (optional relations, not-loaded parts).
      if (path) paths.push([path, node]);
      for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
    }
    else paths.push([path, node]);
  };
  walk(body, '');
  for (const [path, value] of paths) {
    const set = (fn) => { const copy = JSON.parse(JSON.stringify(body)); return setPath(copy, path, fn) ?? copy; };
    if (Array.isArray(value)) {
      yield { name: `${path || 'root'} empty`, body: set(() => []), rank: 0 };
      // (layout: what a checker of reflow, spacing and target size needs to
      // see even when no new code runs; explore.js keeps one per list.)
      for (const n of sizes) yield { name: `${path || 'root'} x${n}`, body: listBody(body, path, n, fields), list: { path, n }, layout: { kind: 'many items', field: path.replace(/\[\d+\]/g, '[]'), n }, rank: 1 };
      continue;
    }
    if (value && typeof value === 'object') {
      if (!value.__wrkrp) yield { name: `${path} null`, body: set(() => null), rank: 0 };
      continue;
    }
    const field = fields.get(path.replace(/\[\d+\]/g, '[]'));
    // (A leaf no code of the page read can't change it.)
    if (read && !read.has(path.replace(/\[\d+\]/g, '[]'))) { onSkip(path); continue; }
    const type = field?.type ?? kindOf(value);
    const tried = new Set([JSON.stringify(value)]);
    const out = [];
    // (Absent values, null and empty text, rank first: a page often shows
    // another screen without the value, rarely with a longer one.)
    const add = (label, v, layout, alt = false) => { const k = JSON.stringify(v); if (!tried.has(k)) { tried.add(k); out.push({ name: `${path || 'root'} ${label}`, body: set(() => v), ...(layout && { layout }), ...(alt && { alt }), rank: v === null || v === '' ? 0 : layout ? 1 : 2 }); } };
    if (type === 'boolean') { add('= true', true); add('= false', false); }
    if (type === 'number') for (const n of [0, 1, ...beyond]) add(`= ${n}`, n);
    if (type === 'text' || type === 'segment' || type === 'link') {
      if (field?.evidence === 'none') continue; // the page doesn't depend on it
      // (An id is no text a page shows long: a longer one is no id.)
      if (typeof value === 'string' && UUID.test(value)) { add('null', null); continue; }
      add('long', `${value} `.repeat(LONG_TEXT_REPEAT).trim(), { kind: 'long text', field: path.replace(/\[\d+\]/g, '[]'), at: field?.at ?? null }); add('empty', '');
    }
    if (type === 'image') add('empty', '');
    if (type === 'date') { add('long ago', '1999-12-31T23:59:59.000Z'); add('future', '2099-01-01T00:00:00.000Z'); }
    // (alt: a value the app treats differently, one of its own modes.)
    for (const alt of field?.alternatives ?? []) add(`= ${JSON.stringify(alt).slice(0, 30)}`, alt, null, true);
    add('null', null);
    yield* out;
  }
}

function kindOf(v) {
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return 'number';
  return 'text';
}

// A list of n elements made from its first element. Elements differ where
// real elements differ in kind: values that label or identify an element
// (types text, segment, number). Images, dates and links keep the
// synthesized value (rewriting inside a data URL or a date breaks the value
// instead of making another one). A field the app was seen to use as the
// element's identity (registry `identity`, tested by explore.js) gets a
// distinct value of a kind the app treats the same. `distinct` adds fields
// to that set (to test them); `mark(element, field)` replaces labelling text
// with sentinels (to see which elements' values reach the page).
export function listBody(body, path, n, fields, { distinct = new Set(), mark = null } = {}) {
  const copy = JSON.parse(JSON.stringify(body));
  const elem = `${path.replace(/\[\d+\]/g, '[]')}[]`;
  return setPath(copy, path, (v) => Array.from({ length: n }, (_, i) => vary(v[0], i + 1, elem, fields, distinct, mark))) ?? copy;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Types whose values differ between list elements.
const VARIED = new Set(['text', 'segment', 'number']);

function vary(v, n, path, fields, distinct, mark) {
  if (Array.isArray(v)) return v.map((x) => vary(x, n, `${path}[]`, fields, distinct, mark));
  if (v && typeof v === 'object') {
    if (v.__wrkrp) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, vary(x, n, path ? `${path}.${k}` : k, fields, distinct, mark)]));
  }
  // (A UUID: an element's own id is the n-th, any other field a reference
  // to the one object every query refers to, kept: a view's
  // objectMetadataId still names an object the list holds.)
  if (typeof v === 'string' && UUID.test(v)) return /(^|\.)(_?id|uuid)$/i.test(path) && n > 1 ? `${v.slice(0, -12)}${n.toString(16).padStart(12, '0')}` : v;
  const f = fields.get(path);
  if (!f) return v;
  if (distinct.has(path) || f.identity) return distinctValue(f, v, n) ?? v;
  if (!VARIED.has(f.type)) return v;
  if (mark && f.type !== 'number' && typeof v === 'string') return mark(n, path);
  return labelValue(f.type, v, n);
}

// Element n's value of a labelling field: the synthesized value of that type
// for n, or (a value from elsewhere) the value with n appended.
function labelValue(type, v, n) {
  if (type === 'number') return typeof v === 'number' ? v + n - 1 : v;
  if (typeof v !== 'string') return v;
  if (v === VALUES[type](1)) return VALUES[type](n);
  return n === 1 ? v : `${v}${type === 'segment' ? '-' : ' '}${n}`;
}

// A value for element n of a field kept distinct per element, of a kind the
// app was seen to treat like the field's value: a boolean typed by
// truthiness only takes a truthy kind the app treated alike (infer.js
// `equivalent`), a date another date, a link another link. Null when the
// type has no such value (images, absent values).
function distinctValue(f, v, n) {
  if (VARIED.has(f.type)) return labelValue(f.type, v, n);
  if (f.type === 'date') return VALUES.date(n);
  if (f.type === 'link') return VALUES.link(n);
  if (f.type === 'boolean' && v !== false && v !== null) {
    const kind = (f.equivalent ?? []).find((k) => k in VALUES && k !== 'boolean');
    return kind ? VALUES[kind](n) : null;
  }
  return null;
}

// Leaves of a list's first element that every element shares (their type
// isn't varied) but that could be kept distinct per element: the candidates
// for the element's identity, tested by observation (explore.js).
export function identityFields(body, path, fields) {
  let node = body;
  for (const k of path ? path.replace(/\[(\d+)\]/g, '.$1').split('.') : []) node = node?.[k];
  const out = [];
  const walk = (v, p) => {
    if (Array.isArray(v)) return; // a nested list is a list of its own
    if (v && typeof v === 'object') { if (!v.__wrkrp) for (const [k, x] of Object.entries(v)) walk(x, `${p}.${k}`); return; }
    const f = fields.get(p);
    if (f && !VARIED.has(f.type) && !f.identity && distinctValue(f, v, 2) !== null) out.push(p);
  };
  if (Array.isArray(node) && node.length) walk(node[0], `${path.replace(/\[\d+\]/g, '[]')}[]`);
  return out;
}

function setPath(obj, path, fn) {
  if (!path) return fn(obj);
  const keys = path.replace(/\[(\d+)\]/g, '.$1').split('.');
  let node = obj;
  // (A path the JSON copy doesn't have, e.g. through a value JSON drops: no change.)
  for (const k of keys.slice(0, -1)) { node = node?.[k]; if (node === null || typeof node !== 'object') return null; }
  const last = keys.at(-1);
  node[last] = fn(node[last]);
  return null;
}
