// Runs in the page before the app (addInitScript). Two modes, set by the
// engine through window.__SM_MODE before load:
//   'record': every API body the engine marks "__SM_HOLE__<endpoint>" becomes
//   a recording value: whatever the app does with it (reads a field, maps it
//   as a list, calls a string or number method, prints it) is logged to
//   window.__SM_READS as { ep, path, kind }. The value never throws, so the
//   page runs as far as its code goes, and the log is what the page needs.
//   'plain': nothing is patched beyond XHR json (bodies are real JSON).
export const INPAGE = String.raw`(() => {
  const MODE = window.__SM_MODE || 'plain';
  const reads = (window.__SM_READS = []);
  const seen = new Set();
  const note = (ep, path, kind) => { if (window.__SM_TRACE && (window.__SM_TRACE_AT || 'id|list') === path + '|' + kind) window.__SM_TRACE.push(String(new Error().stack).slice(0, 900)); const k = ep + '|' + path + '|' + kind; if (!seen.has(k)) { seen.add(k); reads.push({ ep, path, kind }); if (typeof window.__smNote === 'function') window.__smNote({ ep, path, kind }).catch(() => {}); } };
  const LIST = new Set(['map','filter','forEach','find','findIndex','some','every','reduce','flatMap','sort','entries','findLast','toSorted','push']);
  const STR = new Set(['startsWith','endsWith','toLowerCase','toUpperCase','trim','split','replace','replaceAll','substring','substr','charAt','padStart','padEnd','localeCompare','match','normalize','trimStart','trimEnd','codePointAt','charCodeAt','toLocaleLowerCase','toLocaleUpperCase','repeat','search']);
  const NUM = new Set(['toFixed','toPrecision','toExponential']);
  const DATE = new Set(['getTime','getFullYear','getMonth','getDate','getDay','getHours','getMinutes','toISOString','getTimezoneOffset','toLocaleDateString','toLocaleTimeString']);
  const BOTH = new Set(['at','slice','includes','indexOf','lastIndexOf','concat','join']);
  // (A field whose text the app rejected says what kind of text it wants: the
  // engine sets its format, window.__SM_FMT, and a string read of it gives that.)
  const FMT = window.__SM_FMT || {};
  const SAMPLE = { color: '#3b82f6', date: '2026-01-15T10:00:00Z', url: 'https://example.test/sample', email: 'sample@example.test', uuid: '00000000-0000-4000-8000-000000000001', digits: '1', json: '{}', version: '1.0.0', int: '1' };
  const conv = (window.__SM_CONV = []);
  const throws = (window.__SM_THROWS = []);
  // (Every Error the app's code makes, with the field it last turned into text.)
  for (const name of ['Error', 'TypeError', 'RangeError', 'SyntaxError']) {
    const E = window[name];
    window[name] = new Proxy(E, { construct(t, a, nt) { const e = Reflect.construct(t, a, nt === window[name] ? t : nt); throws.push({ msg: String(a[0] || '').slice(0, 300), at: conv.length ? conv[conv.length - 1] : null, stack: String(e.stack || '').split('\n').slice(1, 5).map((l) => l.trim()).join(' | ').slice(0, 400) }); return e; },
      apply(t, self, a) { const e = Reflect.apply(t, self, a); throws.push({ msg: String(a[0] || '').slice(0, 300), at: conv.length ? conv[conv.length - 1] : null, stack: String(e?.stack || '').split('\n').slice(1, 5).map((l) => l.trim()).join(' | ').slice(0, 400) }); return e; } });
  }
  const KEYS = window.__SM_KEYS || {};
  const LEAF = window.__SM_LEAF || {};
  const keysOf = (ep, path) => (KEYS[ep] && KEYS[ep][path]) || [];
  // (The target is an array: Array.isArray says yes, so a table or a v-for that
  // checks it renders its rows and the rows' reads are learned; read as an
  // object it is one, every field a recording value of its own.)
  // (One value per field path: a framework walking the data deeply, Vue's deep
  // watchers, meets the same value again and stops; and no path runs deeper
  // than real data does.)
  const made = new Map(), HOLES = new WeakSet(), HOLE_AT = new WeakMap();
  // (A copy made key by key, for (k in x) dst[k] = x[k], as AngularJS's ngResource makes of
  // every answer: the copy holds only the fields known so far, and what the app asks of it
  // next went unseen. Portainer's environment came back {} and every Docker page went home,
  // its Type never learned. So a recording value lists one key more, COPY; written onto the
  // copy, it puts under the copy's own prototype one that notes each field asked and lacking,
  // and answers it as the value itself would. Its text is empty: shown, it shows nothing.)
  const COPY = '__smCopy', LEARN = new WeakSet(), LEARNERS = new Map();
  let copyFrom = null;
  const learner = (base, ep, path) => {
    const id = ep + '|' + path; let byBase = LEARNERS.get(id); if (!byBase) LEARNERS.set(id, (byBase = new WeakMap()));
    const key = base || Object.prototype; if (byBase.has(key)) return byBase.get(key);
    // (Its target sits on the copy's prototype, so instanceof and the prototype's methods hold.)
    const px = new Proxy(Object.create(base || null), {
      get(t, k, rcv) {
        if (typeof k !== 'string' || k in t || k.startsWith('$') || k.startsWith('_') || k === 'then' || k === 'toJSON' || k === 'constructor' || k === 'nodeType' || k === 'prototype' || k === 'length' || /^[$_]+is[A-Z]/.test(k)) return Reflect.get(t, k, rcv);
        const q = path ? path + '.' + k : k; note(ep, q, 'read');
        const c = window.__SM_CHOICE && window.__SM_CHOICE[ep + '|' + q]; if (c) return c[0] === 1 ? undefined : c[1];
        if ((window.__SM_ABSENT || []).includes(k)) return undefined;
        const leaf = LEAF[ep] && LEAF[ep][q]; if (leaf !== undefined) return leaf;
        return hole(ep, q);
      },
    });
    LEARN.add(px); byBase.set(key, px); return px;
  };
  const copied = []; // the values copied lately, newest last: see CAND
  const copyGet = (ep, path) => {
    copyFrom = { ep, path };
    const i = copied.findIndex((c) => c.ep === ep && c.path === path); if (i >= 0) copied.splice(i, 1);
    copied.push({ ep, path }); if (copied.length > 40) copied.shift();
    return '';
  };
  try {
    Object.defineProperty(Object.prototype, COPY, { configurable: true, enumerable: false, get() { return undefined; }, set(v) {
      const o = copyFrom; copyFrom = null;
      if (!o || v !== '' || !this || typeof this !== 'object' || HOLES.has(this)) return;
      const base = Object.getPrototypeOf(this); if (base && LEARN.has(base)) return;
      try { Object.setPrototypeOf(this, learner(base, o.ep, o.path)); } catch {}
    } });
  } catch {}
  // (A copy made whole, {...x}: the spread writes COPY onto the copy as its own, no setter
  // runs, and a field the copy lacks is looked for on Object's prototype, unseen. Directus
  // copies each field, {...f, name}, and asks f.schema?.is_primary_key: never learned, and
  // every /files page threw. So while learning, each name the code reads as a record that
  // may be absent (code.mjs copyReadFacts) answers from Object's prototype: on a copy of a
  // recorded value, as that value would, the copy's source the latest copied value whose
  // known keys it holds; on anything else, nothing, as before. Written, it is the object's
  // own, as before. Never a name the browser's own objects carry.)
  const CAND = window.__SM_CAND || [];
  if (CAND.length) {
    const own = Object.prototype.hasOwnProperty;
    const probe = [Object.prototype, Function.prototype, Array.prototype, String.prototype, Promise.prototype, window, Document.prototype, HTMLElement.prototype, HTMLInputElement.prototype, SVGElement.prototype, Event.prototype, Error.prototype];
    const sourceOf = (o) => {
      if (!own.call(o, COPY) || o[COPY] !== '' || HOLES.has(o)) return null;
      let ks; try { ks = new Set(Object.keys(o)); } catch { return null; }
      for (let i = copied.length - 1; i >= 0; i--) { const c = copied[i]; if (keysOf(c.ep, c.path).every((k) => ks.has(k))) return c; }
      return null;
    };
    // Names the language itself asks of plain objects with "in" (a property descriptor's
    // fields): on Object.prototype they make every defineProperty(x, k, { get }) throw.
    const SPEC = new Set(['value', 'writable', 'get', 'set', 'enumerable', 'configurable']);
    for (const name of CAND) {
      if (SPEC.has(name)) continue;
      if (probe.some((p) => { try { return name in p; } catch { return true; } })) continue;
      try {
        Object.defineProperty(Object.prototype, name, { configurable: true, enumerable: false,
          get() {
            const c = this && typeof this === 'object' ? sourceOf(this) : null;
            if (!c) return undefined;
            const q = c.path ? c.path + '.' + name : name; note(c.ep, q, 'read');
            const ch = window.__SM_CHOICE && window.__SM_CHOICE[c.ep + '|' + q]; if (ch) return ch[0] === 1 ? undefined : ch[1];
            if ((window.__SM_ABSENT || []).includes(name)) return undefined;
            const leaf = LEAF[c.ep] && LEAF[c.ep][q]; if (leaf !== undefined) return leaf;
            return hole(c.ep, q);
          },
          set(v) { try { Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value: v }); } catch {} },
        });
      } catch {}
    }
  }
  function hole(ep, path) {
    const id = ep + '|' + path;
    if (made.has(id)) return made.get(id);
    if (path.split(/\.|\[\]/).length > 9) return undefined;
    // (A list, unless the app said this answer is a record: see OBJ_ROOTS in map.mjs.)
    const target = (window.__SM_OBJ || []).includes(id) ? {} : [];
    // (Frozen by the app, Object.freeze(x) as Redux Toolkit and immer do: the fields known so
    // far are written onto the target first, and from then on the target answers, as a
    // proxy of a frozen object must. Shlink's store froze its answers and every page threw
    // "'ownKeys' on proxy: trap returned extra keys".)
    const fixed = (t, p) => { const d = !Object.isExtensible(t) || typeof p !== 'string' ? Reflect.getOwnPropertyDescriptor(t, p) : null; return d && !d.configurable && !d.writable ? d : null; };
    // (Not a key the code throws on having: "errors" in an answer is its failure.)
    const hasLive = (p) => { if ((window.__SM_ABSENT || []).includes(p)) return false; { const c = window.__SM_CHOICE && typeof p === 'string' && window.__SM_CHOICE[ep + '|' + (path ? path + '.' + p : p)]; if (c && c[0] === 1) return false; } if (typeof p === 'string') note(ep, path ? path + '.' + p : p, 'read'); return true; };
    const h = new Proxy(target, {
      preventExtensions(t) {
        if (Object.isExtensible(t)) {
          const el = hole(ep, path + '[]');
          if (el !== undefined && Array.isArray(t)) t.push(el);
          for (const k of keysOf(ep, path)) if (!(k in t)) { const c = hole(ep, path ? path + '.' + k : k); try { Object.defineProperty(t, k, { configurable: true, enumerable: true, writable: true, value: c }); } catch {} }
        }
        return Reflect.preventExtensions(t);
      },
      get(t, p) {
        { const d = fixed(t, p); if (d) return d.value; }
        if (!Object.isExtensible(t) && typeof p === 'string' && Object.prototype.hasOwnProperty.call(t, p)) return t[p];
        // (x[0]: a list's item or a text's character; weak, like iteration.)
        if (typeof p === 'string' && /^\d+$/.test(p)) { note(ep, path, 'seq'); return hole(ep, path + '[]'); }
        if (p === Symbol.toPrimitive) return (hint) => {
          note(ep, path, hint === 'number' ? 'number' : 'string');
          // (A token's registered times, RFC 7519: expiry in the future, issued in the past.)
          if (hint === 'number') return /(^|\.)exp$/.test(path) ? 4102444800 : /(^|\.)(iat|nbf|auth_time)$/.test(path) ? 1700000000 : 1;
          conv.push({ ep, path }); if (conv.length > 20) conv.shift();
          const f = FMT[ep + '|' + path];
          // (No hint, "default", is new Date(x)'s ask (and +'s): a date's text serves both, and
          // a recording page reaches past its date formatting. "Sample" was an Invalid Date, and
          // Shlink's lists threw at their first date, before any row was read.)
          return f ? SAMPLE[f] : hint === 'default' ? '2026-01-15T10:00:00Z' : 'Sample';
        };
        if (p === Symbol.iterator) { note(ep, path, 'seq'); const el = hole(ep, path + '[]'); return function* () { yield el; }; }
        if (typeof p === 'symbol') return undefined;
        // (Printed, a value is serialized: JSON.stringify asks toJSON first. It is text.)
        if (p === 'toJSON') return () => { note(ep, path, 'string'); conv.push({ ep, path }); const f = FMT[ep + '|' + path]; return f ? SAMPLE[f] : 'Sample'; };
        // (A length alone says nothing: text has one too. It is one, not none: a loop
        // that counts before it reads (Vue's v-for, a for loop) reads an item, and the
        // item's fields say the value is a list. With none, a list is never learned.)
        if (p === 'length') return 1;
        // (A library's private marker, dayjs's $isDayjsObject, moment's _isAMomentObject,
        // Vue's _isVue: asked of anything, to see if it is the library's own. Data isn't.)
        if (p === COPY) return copyGet(ep, path);
        // (Object's own questions, x.hasOwnProperty(k) as ngResource's copy asks: Object's
        // answers, through this value's own keys. A field of that name read as data threw.)
        if (p === 'hasOwnProperty' || p === 'propertyIsEnumerable' || p === 'isPrototypeOf') return Object.prototype[p];
        if (p === 'then' || p === 'constructor' || p.startsWith('__') || p.startsWith('$$') || /^[$_]+is[A-Z]/.test(p) || p === 'nodeType' || p === 'prototype') return undefined;
        if (p === 'toString' || p === 'valueOf') return () => { note(ep, path, 'string'); conv.push({ ep, path }); const f = FMT[ep + '|' + path]; return f ? SAMPLE[f] : 'Sample'; };
        // (slice, includes, indexOf, concat, join: text has them too. 'seq' is weak: text wins.)
        // (A value looked for in it, list.includes('admin_panel'): what the code wants it to
        // hold. Vikunja's pro features gate the admin panel that way.)
        if (p === 'includes' || p === 'indexOf') return (x, ...rest) => { note(ep, path, 'seq'); if ((typeof x === 'string' && /^[A-Za-z_][\w.-]{2,79}$/.test(x)) || typeof x === 'number') note(ep, path, 'has:' + JSON.stringify(x)); const arr = [hole(ep, path + '[]')]; return arr[p](x, ...rest); };
        // (A list's method, or a field of that name: Vikunja's saved filter holds filters.filter,
        // its query text. Called, it is the method and the value a list; read as data, it is
        // the field, a recording value of its own.)
        if (LIST.has(p) || BOTH.has(p)) {
          const q = path ? path + '.' + p : p;
          return new Proxy(function () {}, {
            apply(_, self, args) { note(ep, path, LIST.has(p) ? 'list' : 'seq'); const arr = [hole(ep, path + '[]')]; return arr[p](...args); },
            get(_, k) { if (k === 'call' || k === 'apply' || k === 'bind') { const arr = [hole(ep, path + '[]')]; note(ep, path, LIST.has(p) ? 'list' : 'seq'); return Function.prototype[k].bind(arr[p]); } const c = hole(ep, q); if (!c) return undefined; if (typeof k === 'string') note(ep, q, 'read'); return Reflect.get(c, k, c); },
            has(_, k) { const c = hole(ep, q); return c ? k in c : false; },
          });
        }
        if (STR.has(p)) { note(ep, path, 'string'); conv.push({ ep, path }); const s = FMT[ep + '|' + path] ? SAMPLE[FMT[ep + '|' + path]] : 'Sample'; return s[p].bind(s); }
        if (NUM.has(p)) { note(ep, path, 'number'); return Number.prototype[p].bind(1); }
        if (DATE.has(p)) { note(ep, path, 'date'); const d = new Date('2026-01-15T10:00:00Z'); return d[p].bind(d); }
        const child = path ? path + '.' + p : p;
        note(ep, child, 'read');
        // (A value the session was found with, map.mjs CHOICE: held while recording too, or the
        // page signs itself out before anything is learned (Directus's /users/me data.share).)
        { const c = window.__SM_CHOICE && window.__SM_CHOICE[ep + '|' + child]; if (c) return c[0] === 1 ? undefined : c[1]; }
        // (A field already known to be a leaf is its real value: code that checks
        // typeof x === 'string', a color parser, gets a string. The last one read
        // is what an error made right after is about.)
        const leaf = LEAF[ep] && LEAF[ep][child];
        if (leaf !== undefined) { conv.push({ ep, path: child }); if (conv.length > 20) conv.shift(); const f = FMT[ep + '|' + child]; return f ? SAMPLE[f] : leaf; }
        // (A field the code needs false, map.mjs FALSY: false while recording too, or the
        // guard it feeds sends the page away before anything else is learned.)
        if ((window.__SM_FALSY || []).includes(p)) return false;
        return hole(ep, child);
      },
      // (A copy, {...x} or Object.assign(this, x), takes the fields known so far:
      // window.__SM_KEYS, what earlier renders learned this value holds.)
      ownKeys(t) { note(ep, path, 'object'); return Object.isExtensible(t) ? [...keysOf(ep, path), 'length', COPY] : Reflect.ownKeys(t); },
      getOwnPropertyDescriptor(t, p) {
        if (p === 'length' || !Object.isExtensible(t)) return Reflect.getOwnPropertyDescriptor(t, p);
        if (p === COPY) return { configurable: true, enumerable: true, writable: true, value: '' };
        if (typeof p !== 'string' || !keysOf(ep, path).includes(p)) return undefined;
        return { configurable: true, enumerable: true, writable: true, value: hole(ep, path ? path + '.' + p : p) };
      },
      set(t, p, v) { const d = fixed(t, p); return d ? d.value === v : Object.isExtensible(t) || Object.prototype.hasOwnProperty.call(t, p) ? true : false; },
      deleteProperty(t, p) { const d = Reflect.getOwnPropertyDescriptor(t, p); return !(d && !d.configurable); },
      has(t, p) { if (!Object.isExtensible(t) || Reflect.getOwnPropertyDescriptor(t, p)?.configurable === false) return Reflect.has(t, p) || hasLive(p); return hasLive(p); },
    });
    made.set(id, h); HOLES.add(h); HOLE_AT.set(h, [ep, path]);
    return h;
  }
  window.__SM_HOLE = hole;
  // (The session the engine is trying: window.__SM_SESS = { key: form }. A stored
  // value read as JSON is recorded like a response ("storage:<key>"); a JWT's
  // claims likewise ("jwt:<key>"); in plain mode both are the built values,
  // window.__SM_SESSVAL. Every key the app reads is noted: those are where a
  // session can be.)
  const SESS = window.__SM_SESS || {}, SESSVAL = window.__SM_SESSVAL || {};
  const skeys = (window.__SM_SKEYS = []);
  const b64 = (t) => btoa(unescape(encodeURIComponent(t))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const jwt = (k) => b64('{"alg":"HS256","typ":"JWT"}') + '.' + b64(MODE === 'record' ? JSON.stringify('__SM_HOLE__jwt:' + k) : (SESSVAL['jwt:' + k] || '{}')) + '.c2lnbmF0dXJl';
  const valueOf = (k) => {
    const form = SESS[k];
    if (form === 'json') return MODE === 'record' ? JSON.stringify('__SM_HOLE__storage:' + k) : (SESSVAL['storage:' + k] || '{}');
    if (form === 'jwt') return jwt(k);
    if (form === 'token') return 'sm-token-1';
    return undefined;
  };
  const getItem = Storage.prototype.getItem;
  Storage.prototype.getItem = function (k) { k = String(k); if (!skeys.includes(k)) skeys.push(k); const v = valueOf(k); return v !== undefined ? v : getItem.call(this, k); };
  // (Read as a property too, localStorage.jwtToken: each storage behind a proxy that
  // answers a key the way getItem does.)
  const REAL_STORE = new WeakMap();
  for (const name of ['localStorage', 'sessionStorage']) {
    let real; try { real = window[name]; } catch { continue; }
    const px = new Proxy(real, {
      get(t, p) {
        if (typeof p !== 'string' || p in Storage.prototype) { const v = Reflect.get(t, p, t); return typeof v === 'function' ? v.bind(t) : v; }
        if (!skeys.includes(p)) skeys.push(p);
        const v = valueOf(p); return v !== undefined ? v : (getItem.call(t, p) ?? undefined);
      },
      set(t, p, v) { t.setItem(p, v); return true; },
    });
    try { Object.defineProperty(window, name, { configurable: true, get: () => px }); } catch {}
    REAL_STORE.set(px, real);
  }
  // (A storage event names its storage: the browser takes only the real one. VueUse's
  // useStorage announces each write with storageArea: localStorage, the proxy, and Directus's
  // sign-in failed on "Failed to construct 'StorageEvent'".)
  if (typeof window.StorageEvent === 'function') {
    const SE = window.StorageEvent;
    const Wrapped = function StorageEvent(type, init) { if (init && REAL_STORE.has(init.storageArea)) init = { ...init, storageArea: REAL_STORE.get(init.storageArea) }; return Reflect.construct(SE, [type, init], new.target || SE); };
    Wrapped.prototype = SE.prototype;
    try { Object.defineProperty(window, 'StorageEvent', { configurable: true, writable: true, value: Wrapped }); } catch {}
  }
  // (A route parameter looked up among an object's keys, hasOwnProperty(map, params.service):
  // the keys it was looked for among are noted, the values the route takes.)
  const PV = Object.create(null); for (const [k, v] of Object.entries(window.__SM_PARAMS || {})) PV[String(v)] = k; const pvSize = Object.keys(PV).length;
  const pkeys = (window.__SM_PKEYS = []);
  const lookup = (obj, key) => {
    if (!(key in PV) || !obj || typeof obj !== "object" || HOLES.has(obj)) return;
    let ks; try { ks = obj instanceof Map ? [...obj.keys()] : Object.keys(obj); } catch { return; }
    ks = ks.filter((x) => typeof x === 'string');
    if (ks.length < 2 || ks.length > 200 || !ks.every((x) => /^[A-Za-z][\w-]*$/.test(x))) return;
    const name = PV[key];
    if (!pkeys.some((p) => p.name === name)) pkeys.push({ name, keys: ks.slice(0, 8) });
  };
  if (pvSize) {
    const hop = Object.prototype.hasOwnProperty;
    Object.prototype.hasOwnProperty = function (k) { if (typeof k === 'string') lookup(this, k); return hop.call(this, k); };
    if (Object.hasOwn) { const ho = Object.hasOwn; Object.hasOwn = (o, k) => { if (typeof k === 'string') lookup(o, k); return ho(o, k); }; }
    const mh = Map.prototype.has, mg = Map.prototype.get;
    Map.prototype.has = function (k) { if (typeof k === 'string') lookup(this, k); return mh.call(this, k); };
    Map.prototype.get = function (k) { if (typeof k === 'string') lookup(this, k); return mg.call(this, k); };
  }
  // (A headless browser refuses a screen wake lock; a user's grants it. Mealie's recipe page asks.)
  if (navigator.wakeLock) navigator.wakeLock.request = async () => ({ released: false, release: async () => {}, addEventListener() {}, removeEventListener() {} });
  const parse = JSON.parse;
  const fromText = (text) => {
    if (typeof text === 'string' && text.startsWith('"__SM_HOLE__')) return hole(parse(text).slice(11), '');
    return undefined;
  };
  // (Learning with data: a served list keeps its endpoint and path, and a value looked for in
  // it, includes or indexOf, is noted as a hole would note it. Vue's reactive store looks
  // into its raw array, the very one served.)
  // (A served sample text, "Sample enabled_pro_features", is known by its words: looked
  // into, it was a list the code wanted to hold something.)
  // (And a field the served data doesn't hold, read all the same, is noted: what the app
  // reads once its checks pass, a trashed task's title past "typeof id === 'number'", is
  // learned only with data in hand. It answers undefined, as the data would.)
  const TAGS = new WeakMap(), STAGS = new Map(), WR = new WeakMap(), PXS = new WeakSet();
  const PROBE = (k) => k === 'then' || k === 'toJSON' || k === 'constructor' || k.startsWith('__') || k.startsWith('$$') || /^[$_]+is[A-Z]/.test(k) || k === 'nodeType' || k === 'prototype' || k === 'length';
  const tag = (v, ep, path, d) => {
    if (typeof v === 'string') { if (v.startsWith('Sample ')) STAGS.set(v, { ep, path }); return v; }
    if (d > 9 || !v || typeof v !== 'object' || PXS.has(v)) return v;
    if (WR.has(v)) return WR.get(v);
    // (Already frozen when first seen: tagging its fields would break the rule that a frozen
    // field reads as itself, so it is served as it is.)
    if (!Object.isExtensible(v)) return v;
    const arr = Array.isArray(v);
    const px = new Proxy(v, {
      // (Frozen by the app, as Redux Toolkit and immer freeze what they store: each field is
      // replaced with its tagged value first, so a frozen field still reads as what it holds.)
      preventExtensions(t) {
        if (Object.isExtensible(t)) for (const k of Object.keys(t)) {
          const dsc = Object.getOwnPropertyDescriptor(t, k);
          if (dsc && 'value' in dsc && dsc.writable && dsc.value && typeof dsc.value === 'object') t[k] = tag(dsc.value, ep, arr ? path + '[]' : path ? path + '.' + k : k, d + 1);
        }
        return Reflect.preventExtensions(t);
      },
      // (The copy key too, as a recording value lists it: see COPY.)
      ownKeys(t) { const ks = Reflect.ownKeys(t); return !arr && Object.isExtensible(t) && !ks.includes(COPY) ? [...ks, COPY] : ks; },
      getOwnPropertyDescriptor(t, k) { if (k === COPY && !arr && Object.isExtensible(t) && !Object.prototype.hasOwnProperty.call(t, k)) return { configurable: true, enumerable: true, writable: true, value: '' }; return Reflect.getOwnPropertyDescriptor(t, k); },
      get(t, k, rcv) {
        if (k === COPY && !arr) return copyGet(ep, path);
        const val = Reflect.get(t, k, rcv);
        if (typeof k !== 'string') return val;
        { const dsc = Object.isExtensible(t) ? null : Reflect.getOwnPropertyDescriptor(t, k); if (dsc && !dsc.configurable && !dsc.writable) return val; }
        if (arr) return /^\d+$/.test(k) ? tag(val, ep, path + '[]', d + 1) : val;
        // (Answered with a recording value, as record mode would: what the app does next says
        // its kind. Vikunja's related_tasks, read only as "read", was built as text and its
        // Object.entries split into characters.)
        // (Unless it is chosen: a field the session or the route holds absent stays absent, or
        // Directus's share, a recording value, read truthy, signed its user out.)
        if (!(k in t)) {
          if (PROBE(k)) return val;
          // (An empty object served where the code asks a text's method of it was text: Shlink's
          // visits hand userAgent to Bowser, whose ua.search('\\(') read as a field kept it {}.)
          if (!Reflect.ownKeys(t).length && (STR.has(k) || NUM.has(k) || DATE.has(k))) {
            const kind = STR.has(k) ? 'string' : NUM.has(k) ? 'number' : 'date'; note(ep, path, kind);
            const s = kind === 'string' ? (FMT[ep + '|' + path] ? SAMPLE[FMT[ep + '|' + path]] : 'Sample') : kind === 'number' ? 1 : new Date('2026-01-15T10:00:00Z');
            return kind === 'number' ? Number.prototype[k].bind(s) : s[k].bind(s);
          }
          const q = path ? path + '.' + k : k; note(ep, q, 'read');
          const c = window.__SM_CHOICE && window.__SM_CHOICE[ep + '|' + q]; if (c) return c[0] === 1 ? undefined : c[1];
          if ((window.__SM_ABSENT || []).includes(k)) return undefined;
          return hole(ep, q);
        }
        return Object.prototype.hasOwnProperty.call(t, k) ? tag(val, ep, path ? path + '.' + k : k, d + 1) : val;
      },
    });
    WR.set(v, px); PXS.add(px);
    if (arr) { TAGS.set(v, { ep, path }); TAGS.set(px, { ep, path }); }
    return px;
  };
  // (A value looked for in the code's own list, [Docker, Agent, EdgeAgent].includes(endpoint.Type):
  // the field holds one of the list's values. Portainer sends every Docker page home unless the
  // environment's type is one of its three Docker kinds.)
  if (MODE === 'record' || MODE === 'mixed') {
    for (const m of ['includes', 'indexOf']) {
      const orig = Array.prototype[m];
      Array.prototype[m] = function (x, ...rest) {
        const s = typeof x === 'string' && STAGS.size && STAGS.get(x);
        const at = x && typeof x === 'object' ? HOLE_AT.get(x) : s ? [s.ep, s.path] : null;
        if (at && this.length && this.length <= 12) { const vals = []; for (let i = 0; i < this.length; i++) { const v = this[i]; if (typeof v === 'number' || (typeof v === 'string' && v.length < 60 && !v.startsWith('Sample ') && !STAGS.has(v))) vals.push(v); } if (vals.length === this.length) note(at[0], at[1], 'in:' + JSON.stringify(vals)); }
        return orig.call(this, x, ...rest);
      };
    }
  }
  if (MODE === 'mixed') {
    for (const m of ['includes', 'indexOf']) {
      const orig = Array.prototype[m];
      Array.prototype[m] = function (x, ...rest) { const t = TAGS.get(this); if (t && ((typeof x === 'string' && x.length < 80) || typeof x === 'number')) note(t.ep, t.path, 'has:' + JSON.stringify(x)); return orig.call(this, x, ...rest); };
      const sorig = String.prototype[m];
      String.prototype[m] = function (x, ...rest) { const t = STAGS.size && STAGS.get(String(this)); if (t && typeof x === 'string' && /^[A-Za-z_][\w.-]{2,79}$/.test(x)) note(t.ep, t.path, 'has:' + JSON.stringify(x)); return sorig.call(this, x, ...rest); };
    }
  }
  // (However the app parses a served body, text then JSON.parse or json(): the text is known
  // by its endpoint, and what JSON.parse makes of it is tagged.)
  const TEXT_EP = new Map();
  const knowText = (t, ep) => { if (MODE !== 'mixed' || !ep || typeof t !== 'string') return; TEXT_EP.set(t, ep); if (TEXT_EP.size > 300) TEXT_EP.delete(TEXT_EP.keys().next().value); };
  if (MODE === 'record' || MODE === 'mixed') {
    JSON.parse = function (text, rev) { const h = fromText(text); if (h !== undefined) return h; const v = parse.call(this, text, rev); return MODE === 'mixed' && TEXT_EP.has(text) ? tag(v, TEXT_EP.get(text), '', 0) : v; };
    const text = Response.prototype.text;
    Response.prototype.text = async function () { const t = await text.call(this); knowText(t, this.headers.get('x-sm-ep')); return t; };
    const json = Response.prototype.json;
    Response.prototype.json = async function () { const t = await this.clone().text(); const h = fromText(t); if (h !== undefined) return h; const v = await json.call(this); const ep = this.headers.get('x-sm-ep'); return ep && MODE === 'mixed' ? tag(v, ep, '', 0) : v; };
    const rt = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
    if (rt?.get) Object.defineProperty(XMLHttpRequest.prototype, 'responseText', { configurable: true, get() { const t = rt.get.call(this); if (this.readyState === 4) knowText(t, this.getResponseHeader('x-sm-ep')); return t; } });
  }
  // XHR responseType 'json' parses natively, out of JSON.parse's reach: keep it text, parse on read.
  const desc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseType');
  const resp = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
  Object.defineProperty(XMLHttpRequest.prototype, 'responseType', {
    get() { return this.__smJson ? 'json' : desc.get.call(this); },
    set(v) { if (v === 'json') { this.__smJson = true; desc.set.call(this, ''); } else desc.set.call(this, v); },
  });
  Object.defineProperty(XMLHttpRequest.prototype, 'response', {
    get() { if (!this.__smJson) return resp.get.call(this); const t = this.responseText; if (!t) return null; try { const v = JSON.parse(t); const ep = MODE === 'mixed' && fromText(t) === undefined ? this.getResponseHeader('x-sm-ep') : null; return ep ? tag(v, ep, '', 0) : v; } catch { return null; } },
  });
})();`;
