// Runs in the page before app code (addInitScript, named wrkr-probe so its
// own stack frames can be told apart). Wraps every JSON payload the app
// receives in a recording Proxy and records storage reads, so the engine
// learns which fields and keys the UI actually uses. What is still pending is
// counted by pending.js, which runs right before it.
import { installPending } from './pending.js';

export function installProbe() {
  const S = Object.assign((window.__wrkrState ??= {}), {
    missing: new Map(), touched: new Map(), storage: new Set(), errors: [], unknownConsumed: 0, encoded: new Set(),
  });
  // Who made a read: the first frame below the probe's own frames. A built-in
  // there (Array.prototype.join behind a template literal, Array.prototype.map
  // walking elements) is the language doing the reading, not the app: it is
  // recorded as "native". For enumeration (copies) the code that asked for it
  // counts, so built-ins are skipped. The engine maps script locations through
  // source maps to tell app code from library code.
  const MAX_CALLERS = 3; // per entry: enough to find one app caller among framework ones
  // A read forwarded by another proxy (a framework's reactive wrapper: its
  // get trap calls Reflect.get with the outer proxy as receiver) was made by
  // whoever read the outer proxy: the frame past Reflect.get and the trap.
  // (Once the trap is optimized, V8 inlines Reflect.get and its frame is
  // gone from the stack: on a page that runs long, a live session's, the
  // trap's frame comes first.)
  const note = (map, entry, skipNative = false, forwarded = false) => {
    let callers = map.get(entry);
    if (!callers) map.set(entry, (callers = new Set()));
    if (callers.size >= MAX_CALLERS) return;
    let skip = 0, first = true;
    for (const line of new Error().stack.split('\n').slice(2)) {
      if (line.includes('wrkr-probe')) continue;
      if (forwarded && first) skip = /at Reflect\.get \(/.test(line) ? 2 : 1;
      first = false;
      if (skip && skip--) continue;
      const m = line.match(/(https?:\/\/[^\s()]+):(\d+):(\d+)/);
      if (m) { callers.add(`${m[1]}|${m[2]}|${m[3]}`); return; }
      if (!skipNative && /\(<anonymous>\)$|\(native\)$/.test(line.trim())) { callers.add('native'); return; }
    }
  };
  // Calling one of these on a value means the reader treats it as a list
  // (strings share .length/.slice/.includes/.indexOf/.concat, so those don't count).
  const ARRAY_HINTS = new Set(['map', 'forEach', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'findLast', 'flatMap', 'flat', 'join', 'sort', 'reverse', 'push', 'entries', 'keys', 'values']);
  S.unknownReads = new Map();
  S.printedUnknowns = new Set(); // unknowns turned into text: printed where text goes
  S.copied = new Map();
  // Properties ECMAScript reads on any object as part of its own protocols.
  const PROTOCOL = new Set(['then', 'toJSON', 'valueOf', 'toString', 'toLocaleString', 'constructor']);
  const MARK = '__wrkrp'; // unknown field (type not inferred yet)
  const cache = new WeakMap();
  const targets = new WeakMap(); // recorder -> the object it records
  const origins = new WeakMap(); // recorder -> [endpoint, path]
  const markerField = new Map();

  // Copies that keep the prototype (valtio's proxy and snapshots,
  // Object.create(Object.getPrototypeOf(x))) inherit from a recorder: a read of
  // a field the copy lacks falls through to it and is recorded like any read.
  // Fields the copy has are read from the copy itself and stay invisible; the
  // engine treats children of a copied object as reached.
  const protos = new Map();
  const protoFor = (endpoint, path, unknown) => {
    const id = `${endpoint}|${path}`;
    if (protos.has(id)) return protos.get(id);
    const base = Object.prototype;
    const p = new Proxy(Object.create(base), {
      get(t, prop, recv) {
        if (typeof prop === 'symbol' || prop in base || PROTOCOL.has(prop)) return Reflect.get(base, prop, recv);
        if (unknown) note(S.unknownReads, `${id}|${prop}`);
        if (prop !== MARK) note(S.missing, `${id}|${ARRAY_HINTS.has(prop) ? '@array' : prop}`);
        return undefined;
      },
    });
    protos.set(id, p);
    return p;
  };
  // The constructor a recorder reports (see the get trap): copies a library
  // makes with `new value.constructor()` (klona, Nuxt's useCookie) inherit
  // from the same recorder, like copies that keep the prototype.
  const ctors = new Map();
  const ctorFor = (endpoint, path, unknown) => {
    const id = `${endpoint}|${path}`;
    if (!ctors.has(id)) {
      const C = function WrkrData() {};
      C.prototype = protoFor(endpoint, path, unknown);
      ctors.set(id, C);
    }
    return ctors.get(id);
  };

  const wrap = (value, endpoint, path) => {
    if (value === null || typeof value !== 'object') return value;
    if (cache.has(value)) return cache.get(value);
    const unknown = Object.prototype.hasOwnProperty.call(value, MARK);
    const childOf = (t, prop) => (Array.isArray(t) && /^\d+$/.test(prop) ? `${path}[]` : path ? `${path}.${prop}` : prop);
    const p = new Proxy(value, {
      // Enumerating keys is how libraries copy objects (valtio, immer, spreads).
      // Recorded with the caller: reads on a library's copy are invisible to us.
      ownKeys: (t) => { note(S.copied, `${endpoint}|${path}`, true); return Reflect.ownKeys(t).filter((k) => k !== MARK); },
      has: (t, k) => k !== MARK && Reflect.has(t, k),
      // Copies read values through descriptors: hand out recorders there too,
      // so a library's copy of a nested object stays observable.
      getOwnPropertyDescriptor: (t, k) => {
        if (k === MARK) return undefined;
        const d = Reflect.getOwnPropertyDescriptor(t, k);
        // (Frozen properties must report their real value.)
        if (d?.configurable && 'value' in d && typeof k === 'string') d.value = wrap(d.value, endpoint, childOf(t, k));
        return d;
      },
      getPrototypeOf: (t) => (Array.isArray(t) || !Object.isExtensible(t) ? Reflect.getPrototypeOf(t) : protoFor(endpoint, path, unknown)),
      get(t, prop, recv) {
        // Any read of an unknown field, with its caller. The engine decides whether
        // it was consumed as a value by framework code (errors then belong to the
        // unknown) or read into by the app (evidence of structure).
        if (unknown) note(S.unknownReads, `${endpoint}|${path}|${String(prop)}`);
        // Data libraries (react-query structural sharing, immer, lodash) copy plain
        // objects but keep references to anything else. Reporting a non-plain
        // constructor keeps the app reading through this recorder.
        if (prop === 'constructor' && !Array.isArray(t)) return ctorFor(endpoint, path, unknown);
        if (prop === MARK) return undefined;
        // An unknown compared as a number (n >= total_pages, i < count) is a
        // small count: 1. As an object it is NaN there, every comparison is
        // false, and a loop such as "fetch pages until n >= total_pages"
        // (Vikunja's fetchAllPages) never ends. As text it stays an object.
        // (Turned into text, it is printed where text goes: noted, the field is text.
        // A body's root turned into text is noted |.@text: shape.js opens a
        // response's root only then, parsing being no read.)
        if (unknown && prop === Symbol.toPrimitive) return (hint) => { if (hint === 'number') return 1; S.printedUnknowns.add(`${endpoint}|${path}`); if (!path) note(S.touched, `${endpoint}|.@text`); return Object.prototype.toString.call(t); };
        // Iterating (for-of, spread) reads Symbol.iterator: a list use when the app does it.
        if (prop === Symbol.iterator || ARRAY_HINTS.has(prop)) {
          if (Array.isArray(t)) note(S.touched, `${endpoint}|${path}.@iterate`);
          else if (prop === Symbol.iterator && !(prop in t)) note(S.missing, `${endpoint}|${path}|@array`);
        }
        // Symbols aren't data fields, and neither are the properties the language
        // itself reads on any object (thenable check on await, JSON.stringify,
        // type coercion). Every other read is recorded with its caller; reads made
        // by framework code are filtered out by attribution, not by name.
        // (JSON.stringify asks an unknown for toJSON: it is about to print it, as "{}". Counted:
        // on the page, that "{}" is garbage, measure.)
        if (unknown && prop === 'toJSON') { S.jsonUnknown = (S.jsonUnknown ?? 0) + 1; S.printedUnknowns.add(`${endpoint}|${path}`); }
        if (typeof prop === 'symbol' || PROTOCOL.has(prop)) return Reflect.get(t, prop, recv);
        const fwd = recv !== p;
        if (!(prop in t)) {
          note(S.missing, `${endpoint}|${path}|${ARRAY_HINTS.has(prop) && !Array.isArray(t) ? '@array' : prop}`, false, fwd);
          return undefined;
        }
        const childPath = childOf(t, prop);
        note(S.touched, `${endpoint}|${childPath}`, false, fwd);
        const v = Reflect.get(t, prop, recv);
        // A field's marker, remembered with its field: if the app decodes
        // it (a JWT inside a payload), the field holds an encoded payload.
        if (typeof v === 'string' && /^zq\d+x$/.test(v)) markerField.set(v, `${endpoint}|${childPath}`);
        return wrap(v, endpoint, childPath);
      },
    });
    cache.set(value, p);
    targets.set(p, value);
    origins.set(p, [endpoint, path]);
    return p;
  };

  // Server data a framework decodes with devalue (SvelteKit's __data.json
  // nodes, Nuxt's payload, serverdata.js): devalue rebuilds objects, which
  // would drop the recorder, but hands back any value that isn't an object
  // as it is. So the recorder goes through it inside a callable proxy that
  // reads, enumerates and describes like the object.
  const callable = (inner) => (inner === null || typeof inner !== 'object' ? inner : new Proxy(() => {}, {
    get: (t, k) => inner[k],
    has: (t, k) => k in inner,
    ownKeys: () => Reflect.ownKeys(inner),
    getOwnPropertyDescriptor: (t, k) => { const d = Reflect.getOwnPropertyDescriptor(inner, k); return d && { ...d, configurable: true }; },
    getPrototypeOf: () => Reflect.getPrototypeOf(inner),
    set: (t, k, v) => Reflect.set(inner, k, v),
  }));
  const flat = (endpoint, body) => { note(S.touched, `${endpoint}|`); return callable(wrap(body, endpoint, '')); };
  // Payloads carry their endpoint id in a marker key, added by the engine.
  const tag = (obj) => {
    if (obj && typeof obj === 'object' && '__wrkrNodes' in obj) {
      return { type: 'data', nodes: obj.__wrkrNodes.map((n) => (n.status ? { type: 'error', error: { message: `${n.status}` }, status: n.status } : { type: 'data', uses: {}, data: [flat(n.key, n.body)] })) };
    }
    if (obj && typeof obj === 'object' && '__wrkrDevalue' in obj) return [flat(obj.__wrkrDevalue, obj.__wrkrBody)];
    if (obj && typeof obj === 'object' && '__wrkr' in obj) {
      const { __wrkr: endpoint, __wrkrBody: body } = obj;
      note(S.touched, `${endpoint}|`);
      return wrap(body, endpoint, '');
    }
    return obj;
  };
  const parse = JSON.parse;
  JSON.parse = function (text, reviver) {
    // A storage sentinel being parsed: the stored value is JSON. Hand back the
    // engine's current shape for it (from __wrkrStorageBodies) to record reads.
    const s = sentinelOf(text);
    if (s) {
      const id = layer(s, 'json');
      note(S.touched, `${id}|`);
      return wrap(structuredClone(window.__wrkrStorageBodies?.[id] ?? { [MARK]: 1 }), id, '');
    }
    return tag(parse.call(this, text, reviver));
  };
  const json = Response.prototype.json;
  Response.prototype.json = async function () { return tag(await json.call(this)); };

  // Storage format tracing. For keys the engine is learning, getItem returns a
  // sentinel; decoders the app applies to it (atob, JWT split, JSON.parse) are
  // recorded in order, and whatever JSON.parse yields becomes a recorded
  // payload under "storage:<store>:<key>".
  // A service worker the app registers that can't be (none served there, a
  // host without one: a local copy of Vikunja threw "Failed to register a
  // ServiceWorker" on every page and scored 0) is a registration that never
  // activates, not a throw: the app's own worker never decides a page. One
  // that registers (react-admin's data, MSW) is left as it is.
  if (navigator.serviceWorker?.register) {
    const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    const idle = (scope) => ({ installing: null, waiting: null, active: null, scope: new URL(scope ?? './', location.href).href, updateViaCache: 'imports', navigationPreload: { enable: async () => {}, disable: async () => {}, getState: async () => ({ enabled: false }), setHeaderValue: async () => {} },
      update: async () => {}, unregister: async () => true, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, onupdatefound: null });
    navigator.serviceWorker.register = (url, options) => register(url, options).catch(() => idle(options?.scope));
  }
  S.storageLayers = {};
  const sentinels = new Map(); // sentinel string -> storage id
  S.sentinels = sentinels;
  const sentinelFor = (id) => { const s = `zqs${sentinels.size}x`; sentinels.set(s, id); return s; };
  // Session cookies (render.js) carry their sentinel as JSON text holding it.
  const sentinelOf = (x) => {
    if (typeof x !== 'string') return null;
    if (sentinels.has(x)) return x;
    if (window.__wrkrSentinels?.[x]) { sentinels.set(x, window.__wrkrSentinels[x]); return x; }
    const m = x.match(/^\{"(zqs\d+x)":1\}$/);
    const id = m && window.__wrkrSentinels?.[m[1]];
    if (id && !sentinels.has(m[1])) sentinels.set(m[1], id);
    return id ? m[1] : null;
  };
  const layer = (s, kind) => { const id = sentinels.get(s); (S.storageLayers[id] ??= []).push(kind); return id; };
  const _atob = window.atob;
  // (A field's marker being decoded: the field is an encoded payload.)
  const decodedField = (x) => { if (typeof x === 'string' && markerField.has(x)) S.encoded.add(markerField.get(x)); };
  window.atob = function (x) { const s = sentinelOf(x); if (s) return sentinelFor(layer(s, 'base64')); decodedField(x); return _atob.call(window, x); };
  const _split = String.prototype.split;
  String.prototype.split = function (sep, limit) {
    const self = String(this);
    const s = sep === '.' && sentinelOf(self);
    if (s) { const id = layer(s, 'jwt'); return ['eyJhbGciOiJub25lIn0', sentinelFor(id), 'c2ln']; }
    if (sep === '.') decodedField(self);
    return _split.call(this, sep, limit);
  };
  const _decode = window.decodeURIComponent;
  window.decodeURIComponent = function (x) { return sentinels.has(x) ? sentinelFor(layer(x, 'uri')) : _decode(x); };
  // (Events about storage name the real Storage, not the recording proxy.)
  const real = new Map();
  const _StorageEvent = window.StorageEvent;
  window.StorageEvent = function StorageEvent(type, init) { return new _StorageEvent(type, init?.storageArea && real.has(init.storageArea) ? { ...init, storageArea: real.get(init.storageArea) } : init); };
  window.StorageEvent.prototype = _StorageEvent.prototype;
  for (const store of ['localStorage', 'sessionStorage']) {
    try {
      const s = window[store];
      const getItem = (key) => {
        const id = `${store}:${key}`;
        S.storage.add(id);
        if (window.__wrkrStorage?.includes(id)) return sentinelFor(`storage:${id}`);
        return s.getItem(key);
      };
      // Storage exposes stored keys as named properties too
      // (localStorage.token, localStorage['token']): a read of a name that
      // isn't part of the Storage interface is a getItem that answers
      // undefined instead of null when nothing is stored.
      const own = (k) => typeof k !== 'string' || k in Storage.prototype;
      let proxy;
      Object.defineProperty(window, store, {
        value: proxy = new Proxy(s, {
          get: (t, k) => {
            if (k === 'getItem') return getItem;
            if (own(k)) return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
            return getItem(k) ?? undefined;
          },
          has: (t, k) => (own(k) ? k in t : getItem(k) !== null),
          set: (t, k, v) => { if (own(k)) t[k] = v; else t.setItem(k, v); return true; },
          deleteProperty: (t, k) => { t.removeItem(k); return true; },
        }),
        configurable: true,
      });
      real.set(proxy, s);
    } catch {}
  }
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  Object.defineProperty(document, 'cookie', {
    get() {
      S.storage.add('cookie:*');
      // (When the engine asks, its debugger stops here to see who asked: render.js inspect.)
      if (window.__wrkrCookiePause) debugger; // eslint-disable-line no-debugger
      return cookie.get.call(document);
    },
    set(v) { cookie.set.call(document, v); },
    configurable: true,
  });

  // Data the app clones (structuredClone, postMessage: Twenty broadcasts its
  // metadata store on a BroadcastChannel; IndexedDB) goes as plain data: a
  // recorder is a Proxy, and the browser clones no Proxy ("DataCloneError:
  // #<Object> could not be cloned", slot 44). Arrays and plain objects are
  // copied with recorders replaced by what they record; anything else
  // (dates, buffers, blobs) goes as it is. Read on the objects, not the
  // recorders: a clone is no read by the app.)
  const plain = (v, ctx, seen = new Map()) => {
    if (v === null || typeof v !== 'object') return v;
    const t = targets.get(v) ?? v;
    if (t !== v) ctx.hit = true;
    if (seen.has(t)) return seen.get(t);
    const proto = Object.getPrototypeOf(t);
    if (!Array.isArray(t) && proto !== Object.prototype && proto !== null) return t;
    const out = Array.isArray(t) ? [] : {};
    seen.set(t, out);
    for (const k of Object.keys(t)) if (k !== MARK) out[k] = plain(t[k], ctx, seen);
    return out;
  };
  // (Each sink a recorder reached, counted: reads on the copy aren't
  // traced, and the engine logs "cloned at <sink>" so that isn't silent.)
  S.cloned = {};
  // (Untouched when it holds no recorder: the app's own objects keep their identity.)
  const plainAt = (sink, v) => {
    const ctx = { hit: false };
    const out = plain(v, ctx);
    if (!ctx.hit) return v;
    S.cloned[sink] = (S.cloned[sink] ?? 0) + 1;
    return out;
  };
  const plainArgs = (sink, a) => (a.length ? [plainAt(sink, a[0]), ...a.slice(1)] : a);
  const _structuredClone = window.structuredClone;
  // (A clone the app keeps is read here: of a recorder, it is a recorder
  // of the same field, so its reads are traced as the original's.)
  if (_structuredClone) window.structuredClone = function structuredClone(v, ...rest) {
    const out = _structuredClone.call(this, plainAt('structuredClone', v), ...rest);
    const o = origins.get(v);
    return o ? wrap(out, o[0], o[1]) : out;
  };
  for (const [name, C] of [['BroadcastChannel', window.BroadcastChannel], ['Worker', window.Worker]]) {
    const _p = C?.prototype.postMessage;
    if (_p) C.prototype.postMessage = function (...a) { return _p.apply(this, plainArgs(`${name}.postMessage`, a)); };
  }
  const _winPost = window.postMessage;
  window.postMessage = function (...a) { return _winPost.apply(this, plainArgs('window.postMessage', a)); };
  const _portPost = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (...a) { return _portPost.apply(this, plainArgs('MessagePort.postMessage', a)); };
  if (window.IDBObjectStore) for (const m of ['put', 'add']) {
    const _m = IDBObjectStore.prototype[m];
    IDBObjectStore.prototype[m] = function (...a) { return _m.apply(this, plainArgs(`IDBObjectStore.${m}`, a)); };
  }
  // (A history entry's state is cloned too: a router keeping fetched data in it.)
  for (const m of ['pushState', 'replaceState']) {
    const _h = History.prototype[m];
    History.prototype[m] = function (...a) { return _h.apply(this, plainArgs(`history.${m}`, a)); };
  }
  if (window.Notification) {
    const _N = window.Notification;
    window.Notification = function Notification(title, options) { return new _N(title, options && 'data' in options ? { ...options, data: plainAt('Notification.data', options.data) } : options); };
    Object.setPrototypeOf(window.Notification, _N);
    window.Notification.prototype = _N.prototype;
  }
  // A field's marker in an address the app builds (new URL(), Twenty's
  // `https://${subdomain}.…`): where it sits says what it holds, the whole
  // address (url), its host (host), or a path segment (segment). Noted before
  // the constructor runs: a marker there throws "Failed to construct 'URL'"
  // and shows on no page, so no other sink would type it.
  S.urlSinks = {};
  const _URL = window.URL;
  const URL_MARKER = /zq\d+x/g;
  window.URL = new Proxy(_URL, {
    construct(T, args, nt) {
      const u = typeof args[0] === 'string' ? args[0] : null;
      if (u) for (const m of u.matchAll(URL_MARKER)) {
        const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(u);
        S.urlSinks[m[0]] = m.index === 0 && args.length < 2 ? 'url'
          : authority && m.index < authority[0].length ? 'host' : 'segment';
      }
      return Reflect.construct(T, args, nt);
    },
  });
  // (thrown: exceptions, uncaught or caught by an error boundary that logs
  // the Error itself, as React's do: the page threw, whatever it shows.)
  S.thrown = [];
  // (Where each throw happened, its stack's top frame in a served script,
  // url|line|col: repair looks first at the fields the app read just before
  // that place, explore.js.)
  S.thrownAt = [];
  const topFrame = (stack) => { const m = String(stack ?? '').match(/(https?:\/\/[^\s()]+):(\d+):(\d+)/); return m ? `${m[1]}|${m[2]}|${m[3]}` : null; };
  const thrownAt = (message, at) => { if (at && S.thrownAt.length < 20) S.thrownAt.push({ message, at }); };
  // (Not a browser notice, nor a script of another site's: "Script error.")
  // (An error that holds others, AggregateError's errors or Apollo's
  // CombinedGraphQLErrors', is told with them: its own message says
  // nothing ("AggregateError").)
  const told = (x, depth = 0) => {
    const inner = depth < 2 && Array.isArray(x?.errors) ? x.errors.slice(0, 4).map((i) => told(i, depth + 1)) : [];
    const self = x instanceof Error ? String(x) : String(x?.message ?? x);
    return inner.length && !inner.every((i) => self.includes(i)) ? `${self} [${inner.join('; ')}]` : self;
  };
  addEventListener('error', (e) => {
    const t = (Array.isArray(e.error?.errors) ? told(e.error) : String(e.message)).slice(0, 600);
    S.errors.push(t);
    if (!/ResizeObserver loop|^Script error\.?$/.test(t) && (!e.filename || e.filename.startsWith(location.origin))) {
      S.thrown.push(t);
      thrownAt(t, topFrame(e.error?.stack) ?? (e.filename ? `${e.filename}|${e.lineno}|${e.colno}` : null));
    }
  });
  addEventListener('unhandledrejection', (e) => { const t = (Array.isArray(e.reason?.errors) ? told(e.reason) : String(e.reason?.message ?? e.reason)).slice(0, 600); S.errors.push(t); if (e.reason instanceof Error) { S.thrown.push(t); thrownAt(t, topFrame(e.reason.stack)); } });
  const ce = console.error;
  console.error = (...a) => {
    S.errors.push(a.map(String).join(' ').slice(0, 300));
    for (const x of a) if (x instanceof Error) { const t = (Array.isArray(x.errors) ? told(x) : String(x)).slice(0, 600); S.thrown.push(t); thrownAt(t, topFrame(x.stack)); }
    ce.apply(console, a);
  };
}

// The probe as an init script whose frames carry a recognisable name.
export const PROBE_SCRIPT = `(${installPending})();(${installProbe})();\n//# sourceURL=wrkr-probe`;
