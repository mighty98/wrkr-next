// What the shipped code says about data, read once per build from the
// scripts the browser loads (property names survive minification):
//   types: a field the code tests with typeof, builds a Date from, or treats
//     as a list (Array.isArray) has that type wherever it's read;
//   guards: a field the code compares with a route parameter must equal that
//     parameter (Mealie's group-only middleware: params.groupSlug !== user.groupSlug
//     sends the user home).
import { collectChunks } from '../static/extract-routes.mjs';

export async function readCode(appUrl) {
  const got = await collectChunks(appUrl, { max: 2000 });
  return [...got.code.values()].filter(Boolean);
}

const ID = '[A-Za-z_$][\\w$]*';
export function typeFacts(chunks) {
  // (Every typed use of a field name across the code, counted; a name's type is the
  // majority. A name repeats across a bundle: one library's typeof x.version ===
  // "number" must not outvote the app's version.split(".").)
  const count = new Map(); // field -> Map(type -> n)
  const add = (f, t) => { if (!count.has(f)) count.set(f, new Map()); const m = count.get(f); m.set(t, (m.get(t) ?? 0) + 1); };
  const R = (src) => new RegExp(src, 'g');
  const re = [
    [R(String.raw`typeof\s+[\w$.?]*?\.(${ID})\s*[!=]==?\s*["'` + '`' + String.raw`](number|string|boolean|object)["'` + '`' + ']'), (m) => add(m[1], m[2])],
    [R(String.raw`["'` + '`' + String.raw`](number|string|boolean|object)["'` + '`' + String.raw`]\s*[!=]==?\s*typeof\s+[\w$.?]*?\.(${ID})`), (m) => add(m[2], m[1])],
    [R(String.raw`new Date\(\s*[\w$.?]*?\.(${ID})\s*\)`), (m) => add(m[1], 'date')],
    [R(String.raw`Array\.isArray\(\s*[\w$.?]*?\.(${ID})\s*\)`), (m) => add(m[1], 'list')],
    [R(String.raw`\.(${ID})\??\.(?:startsWith|endsWith|toLowerCase|toUpperCase|trim|split|replace|replaceAll|substring|padStart|localeCompare|charAt)\(`), (m) => add(m[1], 'string')],
    [R(String.raw`\.(${ID})\??\.(?:map|filter|forEach|find|some|every|reduce|flatMap|findIndex)\(`), (m) => add(m[1], 'list')],
    [R(String.raw`\.(${ID})\??\.(?:toFixed|toPrecision)\(`), (m) => add(m[1], 'number')],
  ];
  for (const c of chunks) for (const [r, f] of re) for (const m of c.matchAll(r)) f(m);
  const types = new Map();
  for (const [f, m] of count) { const top = [...m].sort((a, b) => b[1] - a[1]); types.set(f, new Set([top[0][0]])); }
  return types;
}

// A field a guard needs set: the code sends the user away (a navigation to
// an address, a redirect) when it's falsy. if(!t.value?.admin)return e(`/`)
// (Mealie's admin-only), if (!user.isAdmin) return next('/'), !x.canManage&&router.push(...).
export function truthyFacts(chunks) {
  const need = new Set();
  for (const c of chunks) {
    // (The away: a call whose first argument is an address, "/..." or {path|name: ...}.)
    const away = `[\\w$.]+\\(\\s*(?:["'\`]\\/|\\{\\s*(?:path|name)\\s*:)`;
    for (const m of c.matchAll(new RegExp(`!\\s*[\\w$.?]*?\\.(${ID})\\s*\\)\\s*(?:\\{\\s*)?(?:[\\w$.]+\\([^()]{0,80}\\)\\s*,\\s*)?return\\s+${away}`, 'g'))) need.add(m[1]);
    for (const m of c.matchAll(new RegExp(`!\\s*[\\w$.?]*?\\.(${ID})\\s*(?:&&|\\?)\\s*(?:\\(?\\s*)?${away}`, 'g'))) need.add(m[1]);
    // (A router guard returns the address itself: Directus's if(!info.setupCompleted)return
    // e.fullPath==="/setup"?void 0:"/setup", and every route went to its setup page.)
    for (const m of c.matchAll(new RegExp(`if\\s*\\(\\s*!\\s*[\\w$.?]*?\\.(${ID})\\s*\\)\\s*return\\s+[^;{}]{0,80}?["'\`]\\/[\\w-]`, 'g'))) need.add(m[1]);
    // (A guard returns the route object itself: Vikunja's admin pages, if(...||!e?.is_admin)
    // return{name:"not-found"}, and every one of them was its not-found page.)
    for (const m of c.matchAll(new RegExp(`!\\s*[\\w$.?]*?\\.(${ID})\\s*\\)\\s*return\\s*\\{\\s*(?:path|name)\\s*:`, 'g'))) need.add(m[1]);
  }
  // (A framework's reference cell, Vue's ref.value and React's ref.current, is the
  // reader's own wrapper, not a field of the data: !loggedIn.value is the session.)
  need.delete('value'); need.delete('current');
  return need;
}

// Fields that must be falsy: a field a guard needs truthy, set from another's negation
// (x.setupCompleted = !info.setup, or setupCompleted: !info.setup) needs that one false.
// Directus: setupCompleted = !e.setup, and a recording value's truthy "setup" sent every
// route to the setup page.
export function falsyFacts(chunks, need) {
  const out = new Set();
  for (const c of chunks) {
    for (const m of c.matchAll(new RegExp(`(?:\\.|[{,]\\s*)(${ID})\\s*[:=]\\s*!\\s*(?!!)[\\w$.?]*?\\.(${ID})\\b(?!\\s*\\()`, 'g'))) if (need.has(m[1]) && m[1] !== m[2]) out.add(m[2]);
  }
  return out;
}

// Keys that must be absent: the code throws when the answer has one ("errors" in body ->
// throw). Directus's SDK: if(!e.ok||`errors`in n)throw n, and a recording value that has
// every key made every answer an error, every page the sign-in page.
export function absentFacts(chunks) {
  const out = new Set();
  for (const c of chunks) {
    for (const m of c.matchAll(new RegExp(`["'\`](${ID})["'\`]\\s*in\\s*([\\w$]+)\\s*\\)\\s*(?:\\{\\s*)?throw\\s+\\2\\b`, 'g'))) out.add(m[1]);
  }
  return out;
}

export function guardFacts(chunks) {
  const eq = new Map(); // field -> route param name
  for (const c of chunks) {
    for (const m of c.matchAll(new RegExp(`params\\.(${ID})\\s*[!=]==?\\s*[\\w$.?]*?\\.(${ID})\\b`, 'g'))) eq.set(m[2], m[1]);
    for (const m of c.matchAll(new RegExp(`[\\w$.?]*?\\.(${ID})\\s*[!=]==?\\s*[\\w$]+\\.params\\.(${ID})\\b`, 'g'))) eq.set(m[1], m[2]);
  }
  return eq;
}

// Cookie names the app reads: a name handed to a cookie helper in its code
// (useCookie('x'), Cookies.get('x'), getCookie('x')), and a setting in the page's
// inline config whose name says token, auth or session (Mealie's Nuxt config:
// AUTH_TOKEN:"mealie.access_token").
export function cookieNames(chunks, html = '') {
  const out = new Set();
  const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{2,64}$/;
  for (const m of html.matchAll(/["']?([A-Za-z_$][\w$]*(?:token|auth|session|jwt|cookie)[\w$]*)["']?\s*:\s*["']([^"'\s]{2,64})["']/gi)) if (NAME.test(m[2]) && /[A-Za-z]/.test(m[2]) && !/^(https?|true|false|null|undefined)$/i.test(m[2])) out.add(m[2]);
  for (const c of chunks) for (const m of c.matchAll(/\b(?:useCookie|getCookie|readCookie|Cookies?\.get|cookies\.get|\$cookies\.get|cookie\.get)\(\s*["'`]([^"'`]{2,64})["'`]/g)) if (NAME.test(m[1])) out.add(m[1]);
  return [...out];
}

// The values the code compares a field with: x.type === 1, 'admin' == x.role,
// x.type === AUTH_TYPES.USER (a constant of an object literal or enum in the same
// script: {UNKNOWN:0,USER:1,LINK_SHARE:2}, e[e.USER=1]). Each is a branch of the
// page; the one compared most is the field's usual value.
const LIT = String.raw`(-?\d+(?:\.\d+)?|"[^"\n]{0,40}"|'[^'\n]{0,40}'|` + '`[^`$\\n]{0,40}`' + String.raw`|!0|!1|true|false)`;
const litValue = (t) => (t === '!0' || t === 'true' ? true : t === '!1' || t === 'false' ? false : /^-?\d/.test(t) ? Number(t) : t.slice(1, -1));
// (Not typeof x.version === 'number': a kind asked of the value, not a value it holds.)
const RE_FIELD_LIT = new RegExp(String.raw`(?<!typeof\s*[\w$.?()\[\]]*)\.(${ID})\s*[!=]==?\s*` + LIT, 'g');
const RE_LIT_FIELD = new RegExp(LIT + String.raw`\s*[!=]==?\s*[\w$.?]*\.(${ID})\b`, 'g');
const RE_FIELD_CONST = new RegExp(String.raw`\.(${ID})\s*[!=]==?\s*[\w$]+\.(${ID})\b(?!\s*\()`, 'g');
const RE_OBJ_CONST = new RegExp(String.raw`[{,]\s*(${ID})\s*:\s*` + LIT + String.raw`(?=\s*[,}])`, 'g');
const RE_ENUM_CONST = new RegExp(String.raw`\.(${ID})\s*=\s*` + LIT + String.raw`\]`, 'g');
export function compareFacts(chunks) {
  const out = new Map(); // field -> Map(JSON value -> count)
  const add = (f, v) => { if (!out.has(f)) out.set(f, new Map()); const k = JSON.stringify(v); out.get(f).set(k, (out.get(f).get(k) ?? 0) + 1); };
  for (const c of chunks) {
    for (const m of c.matchAll(RE_FIELD_LIT)) add(m[1], litValue(m[2]));
    for (const m of c.matchAll(RE_LIT_FIELD)) add(m[2], litValue(m[1]));
    const consts = new Map();
    for (const m of c.matchAll(RE_OBJ_CONST)) if (!consts.has(m[1])) consts.set(m[1], m[2]);
    for (const m of c.matchAll(RE_ENUM_CONST)) if (!consts.has(m[1])) consts.set(m[1], m[2]);
    for (const m of c.matchAll(RE_FIELD_CONST)) if (consts.has(m[2])) add(m[1], litValue(consts.get(m[2])));
  }
  return out;
}

// The fields the code compares with null outright, x.tfa_secret !== null, null === x.y: null is a
// branch of its own there (undefined !== null as much as a value does). Directus's /tfa-setup
// shows only while the user's tfa_secret === null.
export function nullFacts(chunks) {
  const out = new Set();
  for (const c of chunks) {
    for (const m of c.matchAll(new RegExp(`\\.(${ID})\\s*[!=]==\\s*null\\b`, 'g'))) out.add(m[1]);
    for (const m of c.matchAll(new RegExp(`\\bnull\\s*[!=]==\\s*[\\w$.?]*\\.(${ID})\\b(?!\\s*\\()`, 'g'))) out.add(m[1]);
  }
  return out;
}

// The value the code itself falls back to when a field has none: x.field ?? 'v', x.field || 'v'.
// A value the code supplies is one it works with. (Shlink: defaultInterval ?? 'last30Days';
// its only comparison with a constant is a migration of an old typo, 'last180days', which as
// a value broke every visits page with "Invalid time value".)
const RE_DEFAULT = new RegExp(String.raw`\.(${ID})\s*(?:\?\?|\|\|)\s*` + LIT, 'g');
export function defaultFacts(chunks) {
  const out = new Map(); // field -> Map(JSON value -> count)
  for (const c of chunks) for (const m of c.matchAll(RE_DEFAULT)) {
    const v = litValue(m[2]);
    if (!out.has(m[1])) out.set(m[1], new Map());
    const k = JSON.stringify(v); out.get(m[1]).set(k, (out.get(m[1]).get(k) ?? 0) + 1);
  }
  return out;
}

// The fields a screen's branch tests: the screen's words found in the code (as written, or as a
// translation's value whose key the code asks for), the definition that holds them, and where
// that definition is used: the fields tested there decide whether the screen shows. Directus's
// "No App Access": $t(`no_app_access`) in private-view-no-app-access, drawn where
// r.value===!1, r = !currentUser || currentUser?.app_access || false.
const NOT_FIELD = new Set(['value', 'current', 'length', 'prototype', 'constructor', 'then', 'call', 'apply', 'bind', 'push', 'map', 'filter', 'includes', 'get', 'set', 'has', 'query', 'params', 'meta', 'props', 'emit', 'slots', 'attrs']);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// (Line by line, top first: the first line whose drawing code tests fields decides. All lines at
// once, Directus's gate drowned under its project-owner notice and "Switch User".)
export function screenFields(chunks, screen) {
  const lines = String(screen ?? '').split(/\n+/).map((l) => l.trim()).filter((l) => l.length >= 6 && l.length <= 80);
  for (const l of lines.slice(0, 6)) { const f = screenFieldsOf(chunks, [l]); if (f.length) return f; }
  return [];
}
function screenFieldsOf(chunks, lines) {
  if (!lines.length) return [];
  const keys = new Set(); const spots = [];
  for (const c of chunks) for (const l of lines) {
    if (!c.includes(l)) continue;
    for (const m of c.matchAll(new RegExp(`([\\w$]+)\\s*:\\s*["'\`]${esc(l)}["'\`]`, 'g'))) keys.add(m[1]);
    // (Not a translation's own value, key:`text`: its key is found above, and the values, many
    // lines a screen, filled the spots before the code that draws it. Directus's project-owner
    // notice under "No App Access" left no field found at all.)
    for (const m of c.matchAll(new RegExp(`(?<![\\w$]\\s*:\\s*)["'\`]${esc(l)}["'\`](?!\\s*:)`, 'g'))) spots.push([c, m.index]);
  }
  for (const c of chunks) for (const k of keys) { if (!c.includes(k)) continue; for (const m of c.matchAll(new RegExp(`\\(\\s*["'\`]${esc(k)}["'\`]`, 'g'))) spots.push([c, m.index]); }
  const wins = [];
  for (const [c, at] of spots.slice(0, 20)) {
    wins.push(c.slice(Math.max(0, at - 1500), at));
    const defs = [...c.slice(Math.max(0, at - 4000), at).matchAll(/(?:\bvar|\blet|\bconst)\s+([\w$]{2,})\s*=/g)];
    const name = defs.at(-1)?.[1];
    if (!name) continue;
    for (const c2 of chunks) { if (!c2.includes(name)) continue; for (const m of c2.matchAll(new RegExp(`[^\\w$.]${esc(name)}(?![\\w$]|\\s*=[^=])`, 'g'))) if (wins.length < 40) wins.push(c2.slice(Math.max(0, m.index - 1500), m.index)); }
  }
  const out = new Map();
  const TESTED = new RegExp(`(?:!\\s*[\\w$.?]*?\\.(${ID})\\b(?!\\s*\\()|\\.(${ID})\\s*(?=\\|\\||&&|\\?[^.?]|\\)|===|!==|==|!=))`, 'g');
  for (const w of wins) for (const m of w.matchAll(TESTED)) {
    const f = m[1] ?? m[2];
    if (!f || f.length < 3 || NOT_FIELD.has(f) || f.startsWith('$') || f.startsWith('_')) continue;
    out.set(f, (out.get(f) ?? 0) + 1);
  }
  return [...out].sort((a, b) => b[1] - a[1]).map(([f]) => f);
}


// The objects the code says hold a field: object literals and patterns naming it inside a
// named member, `nonOrphanVisits:{total:…,bots:…,nonBots:…}` or `{visits:{bots:r}}`. When a page
// reads "bots" of undefined, the missing value is one of these members, with these siblings.
// (Shlink's reducer copied its answer with {...payload}: a copy takes only the fields known,
// so nonOrphanVisits was never read off the answer, only off the copy.)
export function holderFacts(chunks, name) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return [];
  const re = new RegExp(`(?<![\\w$.])(${ID})\\s*:\\s*\\{([^{}]{0,400}?(?<![\\w$.])${esc(name)}\\s*[:,}][^{}]{0,400}?)?\\}`, 'g');
  const out = new Map();
  for (const c of chunks) {
    if (!c.includes(name)) continue;
    for (const m of c.matchAll(re)) {
      if (m[2] == null || NOT_FIELD.has(m[1]) || m[1] === name) continue;
      const keys = new Set([...`,${m[2]}`.matchAll(new RegExp(`,\\s*(?:\\.\\.\\.[^,]*|(${ID})\\s*(?=[:,]|$))`, 'g'))].map((k) => k[1]).filter(Boolean));
      if (!keys.has(name)) continue;
      const o = out.get(m[1]) ?? { parent: m[1], n: 0, keys: new Set() };
      o.n++; for (const k of keys) o.keys.add(k);
      out.set(m[1], o);
    }
  }
  return [...out.values()].sort((a, b) => b.n - a.n).slice(0, 8).map((o) => ({ parent: o.parent, keys: [...o.keys] }));
}

// The names the code reads as a record that may be absent, x.schema?.is_primary_key: what a
// copy made whole, {...x}, is asked and may lack. Directus copies each field, {...f, name},
// and asks the copy f.schema?.is_primary_key; the copy is a plain object, its reads unseen,
// so schema was never learned and every /files page threw. (inpage.js answers these names
// from Object's prototype while learning: see CAND there.) The most read first; never a
// name the browser's own objects carry, or one too short to be a field's.
export function copyReadFacts(chunks, cap = 400) {
  const count = new Map();
  const re = new RegExp(`\\.(${ID})\\?\\.(?:${ID}|\\[)`, 'g');
  for (const c of chunks) for (const m of c.matchAll(re)) if (m[1].length >= 3 && !m[1].startsWith('$') && !m[1].startsWith('_')) count.set(m[1], (count.get(m[1]) ?? 0) + 1);
  // (Never a name the code tests with in, "errors" in answer: answered from Object's prototype,
  // every object holds it. Directus's SDK throws an answer that has "errors", and every request
  // of a learning render failed, every page signed out: 40 of 66 fell to 4.)
  for (const c of chunks) for (const m of c.matchAll(new RegExp(`["'\`](${ID})["'\`]\\s*in\\s`, 'g'))) count.delete(m[1]);
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, cap).map(([n]) => n);
}

// The values the code looks for in a list field: list.includes("x") as written, or through a
// function that only asks the list, called with a constant. Vikunja's router lets /admin open
// when isProFeatureEnabled(ProFeature.ADMIN_PANEL): function a(t){return
// e.enabled_pro_features?.includes(t)??!1}, exported as isProFeatureEnabled:a, and
// ADMIN_PANEL:`admin_panel`. A recording reaches that check only if nothing fails before it.
export function hasFacts(chunks) {
  // (out.lists: the fields asked through such a function, a list for certain; a bare
  // x.includes("y") may be text's own includes.)
  const out = new Map(), LISTS = new Set(); // field -> Set(values)
  out.lists = LISTS;
  const add = (f, v, strong) => { if (!out.has(f)) out.set(f, new Set()); out.get(f).add(v); if (strong) LISTS.add(f); };
  const STR = `["'\`]([A-Za-z_][\\w.-]{1,79})["'\`]`;
  const consts = new Map();
  const constOf = (key) => {
    if (consts.has(key)) return consts.get(key);
    let v = null;
    for (const c of chunks) { if (!c.includes(key)) continue; const m = new RegExp(`(?<![\\w$])${esc(key)}\\s*:\\s*${STR}`).exec(c); if (m) { v = m[1]; break; } }
    consts.set(key, v);
    return v;
  };
  const wrappers = []; // { names: Set, field }
  for (const c of chunks) {
    if (!c.includes('includes')) continue;
    for (const m of c.matchAll(new RegExp(`[\\w$.?]*?\\.(${ID})\\??\\.includes\\(\\s*${STR}\\s*\\)`, 'g'))) add(m[1], m[2]);
    const W = new RegExp(`(?:function\\s+(${ID})\\s*\\(\\s*(${ID})\\s*\\)\\s*\\{\\s*return\\s+|(?<![\\w$.])(${ID})\\s*=\\s*\\(?\\s*(${ID})\\s*\\)?\\s*=>\\s*\\{?\\s*(?:return\\s+)?)!*[\\w$.?]*?\\.(${ID})\\??\\.includes\\(\\s*(${ID})\\s*\\)`, 'g');
    for (const m of c.matchAll(W)) {
      const name = m[1] ?? m[3], arg = m[2] ?? m[4];
      if (arg !== m[6]) continue;
      const names = new Set([name]);
      for (const a of c.matchAll(new RegExp(`(?<![\\w$.])(${ID})\\s*:\\s*${esc(name)}(?![\\w$])`, 'g'))) names.add(a[1]);
      wrappers.push({ names, field: m[5] });
    }
  }
  for (const w of wrappers) for (const n of w.names) {
    if (n.length < 3) continue; // (a minified one-letter name is called all over the bundle)
    for (const c of chunks) {
      if (!c.includes(n)) continue;
      for (const m of c.matchAll(new RegExp(`(?<![\\w$])${esc(n)}\\(\\s*(?:${STR}|[\\w$]+\\.(${ID}))\\s*\\)`, 'g'))) {
        const v = m[1] ?? constOf(m[2]);
        if (v) add(w.field, v, true);
      }
    }
  }
  return out;
}
