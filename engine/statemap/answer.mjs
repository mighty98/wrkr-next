// What an answer must be, said by the app itself: an error that names the kind of value it
// needed (map.mjs landing repairs the served value of that kind), and how a request asks to be
// answered (its address, its Accept header). Pure: the statemap test suite checks each rule.

export const LIST_M = /^(map|filter|forEach|find|findIndex|some|every|reduce|flatMap|sort|join|push|concat|findLast|at|entries|keys|values|indexOf)$/;
export const TEXT_M = /^(trim|trimStart|trimEnd|toLowerCase|toUpperCase|localeCompare|split|replace|replaceAll|startsWith|endsWith|padStart|padEnd|charAt|charCodeAt|match|normalize|substring|substr)$/;
// (A screen that prints "Invalid Date" was given text where it wanted a date.)
// (A schema check says the kind it expected outright: Zod's "Invalid input: expected array,
// received object". Portainer checks its answers so and announces the failure.)
// (A query that came back with nothing names itself, its key mirroring its data: React Query's
// '["system","nodes"] data is undefined' when Portainer's fetch returned data.nodes of {}.)
export const kindErr = (errs, screen = '') => { for (const e of errs) { const q = /\[((?:"[\w-]+",)*"([\w-]+)")\] data is undefined/.exec(String(e)); if (q && !/^\d+$/.test(q[2])) return { msg: q[0], want: 'field', name: q[2] }; }
  // (React says what it could not print, an object, and names its keys: "Objects are not valid as a
  // React child (found: object with keys {link, linkParams, label})", or minified, error #31 with the
  // same words in its address. The value of those keys was text. Portainer's user name, read by a
  // breadcrumb that takes text or a link object, was built as the link object.)
  for (const e of errs) { let s = String(e); try { s = decodeURIComponent(s.replace(/\+/g, ' ')); } catch {} const o = /object with keys \{([\w$, ]+)\}/.exec(s); if (o && /React|invariant=31|error #31/.test(s)) return { msg: /Minified React error #31/.test(String(e)) ? 'Minified React error #31' : 'Objects are not valid as a React child', want: 'text', keys: o[1].split(/,\s*/).filter(Boolean) }; }
  // (Babel's spread of what is no list: "Invalid attempt to spread non-iterable instance".)
  for (const e of errs) if (/Invalid attempt to (?:spread|destructure|iterate) non-iterable instance/.test(String(e))) return { msg: 'non-iterable instance', want: 'list' }; for (const e of errs) { const z = /expected (array|string|number|date), received (object|array|string|number|undefined|null)/.exec(String(e)); if (z) return { msg: z[0], want: { array: 'list', string: 'text', number: 'number', date: 'date' }[z[1]] }; } if (/Invalid Date/.test(screen)) return { msg: 'Invalid Date', want: 'date', screen: true }; { const d = errs.find((e) => /Invalid time value/.test(e)); if (d) return { msg: 'Invalid time value', want: 'date' }; } for (const e of errs) { const pa = /param "(\w+)" is an array/.exec(e); if (pa) return { msg: pa[0], want: 'one', name: pa[1] }; const mi = /\bmissing (?:an? |the )?(?:field )?["'`]?(\w+)/i.exec(e); if (mi && !/^(?:required|data|value|parameter|argument)$/i.test(mi[1])) return { msg: mi[0], want: 'field', name: mi[1] }; if (/is not iterable/.test(e)) return { msg: 'is not iterable', want: 'list' }; const m = /(\w+) is not a function/.exec(e); if (m && (LIST_M.test(m[1]) || TEXT_M.test(m[1]))) return { msg: m[0], want: LIST_M.test(m[1]) ? 'list' : 'text' }; }
  // (Last: a field read off nothing, "reading 'bots'" of undefined. The code names what holds it.)
  for (const e of errs) { const h = /Cannot read propert(?:y|ies) of (?:undefined|null) \(reading '([\w$]+)'\)|undefined is not an object \(evaluating '[^']*?\.([\w$]+)'\)|can't access property "([\w$]+)", \S+ is (?:undefined|null)/.exec(e); if (h && !/^\d+$/.test(h[1] ?? h[2] ?? h[3])) return { msg: h[0], want: 'holder', name: h[1] ?? h[2] ?? h[3] }; }
  // (A screen that prints NaN did arithmetic on text: Shlink's visit counts, read and
  // never used otherwise, were built as words.)
  if (/(?<![\w-])NaN(?![\w-])/.test(screen)) return { msg: 'NaN', want: 'number', screen: true };
  return null; };

// The text a request asks for when it asks for text of another kind, Accept: application/yaml or
// text/plain and no JSON (HTTP's own negotiation): { type, body }, else null. Portainer shows a
// Kubernetes resource's YAML in an editor that throws on anything but text.
export function textAnswer(accept) {
  const acc = String(accept ?? '').toLowerCase(), first = acc.split(',')[0].split(';')[0].trim();
  if (!acc || acc.includes('json') || !/^(?:application\/(?:x-)?yaml|text\/(?:x-)?yaml|text\/plain|text\/csv)$/.test(first)) return null;
  return { type: first, body: /yaml/.test(first) ? 'name: Sample\n' : first === 'text/csv' ? 'name\nSample\n' : 'Sample text' };
}

// The id of the record an address asks for, its last segment when that is a number: GET
// /api/endpoints/1 is environment 1. Else null.
export function selfId(pathname) {
  return /\/(\d{1,9})$/.exec(String(pathname).replace(/\/+$/, ''))?.[1] ?? null;
}

// The shape a framework's own check says a whole answer should have: AngularJS's $resource,
// "Expected response to contain an object but got an array" ('object') or "... an array but got
// an object" ('list'). Else null.
export function shapeWanted(msg) {
  const m = String(msg);
  if (/expected\b.{0,40}\bobject\b.{0,20}\bgot\b.{0,10}\barray/i.test(m)) return 'object';
  if (/expected\b.{0,40}\barray\b.{0,20}\bgot\b.{0,10}\bobject/i.test(m)) return 'list';
  return null;
}

// The values a field may take where the code looks it up in its own lists ("in:[1,2,4]" kinds,
// [Docker, Agent, EdgeAgent].includes(env.Type)): every listed value, then the numbers the code
// compares it with one at a time, 3 === env.Type, a kind no list holds. Portainer's Azure pages go
// home unless the environment is type 3, and its lists name only Docker's and Kubernetes' kinds.
// Fewer than two listed values: none (not a lookup).
export function inValues(kinds, compared = []) {
  const vals = [...new Set([...kinds].filter((k) => k.startsWith('in:')).flatMap((k) => JSON.parse(k.slice(3))))];
  if (vals.length < 2) return vals;
  if (vals.every((v) => typeof v === 'number')) for (const v of compared) if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 100 && !vals.includes(v)) vals.push(v);
  return vals;
}

// An endpoint's address as a template: a segment that names one record stands for any, ":n". A
// number does, and so does a value the engine made itself, served earlier and built into the
// address by the app: a "Sample" text (a recording value printed, or a built one, "Sample Id")
// or the sample uuid. Portainer's environment calls went to /api/endpoints/Sample/... while
// recording, /api/endpoints/Sample%20Id/... and /api/endpoints/1/... with data: one endpoint
// learned three times over, its answers never met.
export function pathKey(pathname) {
  return String(pathname).split('/').map((s) => {
    if (/^\d+$/.test(s)) return ':n';
    let d = s; try { d = decodeURIComponent(s); } catch {}
    return /^Sample(?:\s|$)/.test(d) || /^0{8}-0{4}-4000-8000-0{11}\d$/.test(d) ? ':n' : s;
  }).join('/');
}

// The field of a record that holds its own id, at its top or under data (Directus's {data: {...}}).
export const SELF_ID_PATH = /^(?:data\.)?(?:id|Id|ID)$/;

// The n sets of choices the most routes hold now (choices: each route's Map), ties in the order
// found. What landed many routes is tried first on the next.
export function mostUsedSets(sets, n, choices) {
  const held = [...choices].map((m) => JSON.stringify([...m]));
  const uses = (set) => { const j = JSON.stringify([...set]); return held.filter((h) => h === j).length; };
  return sets.map((s, i) => [s, uses(s), i]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).slice(0, n).map(([s]) => s);
}

// The names that answer from Object's prototype while learning (inpage.js CAND), off unless asked
// for (SM_CAND=1). A getter there holds for every object of the page: `name in x` is true for each,
// whatever the code. Portainer's ui-router, asked whether a rule "root" was registered, found one on
// every object, threw "Duplicated rule root" at boot, and every page was blank: 2 of 163 routes.
export function candNames(cand, env = {}) {
  return env.SM_CAND === '1' && !env.SM_NOCAND ? cand : [];
}
