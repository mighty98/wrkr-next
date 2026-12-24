// Routes whose address is the place of their file: what these frameworks lay down in their manuals.
//   Next.js     pages/api/orders/[id].ts    any method, the default export
//               app/orders/[id]/route.ts    one export per method
//   SvelteKit   src/routes/orders/[id]/+server.ts, the same
// An address handed on by the project's settings (`rewrites` in next.config) is served too, by somebody else.
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const FORMS = [
  { framework: 'next', needs: 'next', file: /(?:^|\/)pages(\/api(?:\/.+)?)\.[cm]?[jt]sx?$/, whole: true },
  { framework: 'next app', needs: 'next', file: /(?:^|\/)app((?:\/.+)?)\/route\.[jt]s$/ },
  { framework: 'sveltekit', needs: '@sveltejs/kit', file: /(?:^|\/)src\/routes((?:\/.+)?)\/\+server\.[jt]s$/ },
];

/** [{ method, path, rest, file, line, fn, framework }] */
export function filedRoutes(r, trace) {
  const out = [], users = [...(r.packages || [])];
  for (const m of r.modules()) {
    if (m.lang !== 'ecma') continue;
    const form = FORMS.find((x) => x.file.test(m.path) && users.some((p) => p.needs?.has(x.needs) && (p.dir === '.' || m.path.startsWith(`${p.dir}/`))));
    if (form) {
      const { path, rest } = addressOf(form.file.exec(m.path)[1]), at = (x) => ({ path, rest, file: m.path, line: x?.f && r.owners.get(x.f).mod === m ? x.f.start : 1, fn: x?.f || null, closure: x?.frame, framework: form.framework });
      const fnOf = (n) => (trace.ask(() => trace.exported(m, n, false, new Set())) || []).find((x) => x.k === 'function' && x.f.params) || null;
      if (form.whole) out.push({ method: null, ...at(fnOf('default')) });
      else for (const method of METHODS) if (m.exports.has(method) || r.table(m).has(method)) out.push({ method, ...at(fnOf(method)) });
    }
    if (/(?:^|\/)next\.config\.[cm]?[jt]s$/.test(m.path)) for (const { source, line } of handedOn(m)) { const { path, rest } = colons(source); out.push({ method: null, path, rest, file: m.path, line, fn: null, framework: 'next' }); }
  }
  return out;
}

/** `/orders/[id]`, `/files/[...rest]`, `/(shop)/cart`, `/index`: pieces of an address from the names of folders. */
function addressOf(text) {
  let rest = false;
  const pieces = text.split('/').filter((p) => p && p !== 'index' && !/^\(.*\)$/.test(p) && !p.startsWith('@')).map((p) => {
    const m = /^\[?\[(\.\.\.)?([\w-]+)(?:=\w+)?\]\]?$/.exec(p);
    if (m?.[1]) rest = true;
    return m ? `{${m[2]}}` : p;
  });
  return { path: `/${pieces.join('/')}`, rest };
}
/** `/v2/:path*` */
function colons(source) { return { path: source.replace(/:(\w+)(?:\([^)]*\))?[*+?]?/g, '{$1}'), rest: /[*+]$/.test(source) }; }

/** The objects of a settings file that say where an address is handed on to. */
function handedOn(m) {
  const out = [], seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (v.k === 'obj') { const text = (n) => v.p.find(([k]) => k === n)?.[1]; if (text('destination') && text('source')?.v !== undefined) out.push({ source: text('source').v, line: 1 }); }
    if (v instanceof Map || v instanceof Set) return;
    for (const k in v) walk(v[k]);
  };
  walk(m);
  return out;
}
