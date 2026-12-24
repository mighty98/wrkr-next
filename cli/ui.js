// wrkr ui: the wrkr in your browser, on this computer only. Start checks, choose what they look at
// (the change, the whole project, a selection), watch them run, read what they found, fix it.
// Everything it starts is a background run (cli/jobs.js): close the tab, the run goes on; open the
// page again, it is still there. Nothing leaves this computer: the page reads .wrkr/ here.
//
// The page is cli/ui.html, one file, made from the same components as the Cloud's pages
// (cloud/web/local/build.mjs). This file is only its server.
//
// Safety: it listens on 127.0.0.1 only; every API call needs this session's token (in the address
// the command opens, never stored) and a Host of 127.0.0.1/localhost, so no other site, and no
// DNS-rebound name, can start a run or read a finding. The page may run its own script and nothing else.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, relative, extname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WRKR = fileURLToPath(new URL('./wrkr.js', import.meta.url));
const CHECKS = ['review', 'security', 'accessibility', 'agent_readiness', 'verify'];
const NAMES = { review: 'Review', verify: 'Verify', security: 'Security', accessibility: 'Accessibility', agent_readiness: 'AI agents' };
const SCOPES = { change: 'what changed', whole: 'the whole project' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.sarif': 'application/json', '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
const own = (file) => readFileSync(new URL(file, import.meta.url));

/** The wrkr command line a run from the page asks for. */
export function argsFor(body) {
  const checks = (Array.isArray(body.checks) ? body.checks : []).filter((c) => CHECKS.includes(c) || c === 'accessibility_deep');
  if (!checks.length) throw new Error('choose at least one check');
  const scope = ['change', 'whole', 'selected'].includes(body.scope) ? body.scope : null;
  const only = String(body.only ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (scope === 'selected' && !only.length) throw new Error('name the files, folders or routes (/cart) to check');
  const url = String(body.url ?? '').trim();
  if (url && !/^https?:\/\//i.test(url)) throw new Error(`not a web address: ${url}`);
  const runs = [];
  // Every screen and state of the app (signed in too): its own run, the long one.
  if (checks.includes('accessibility_deep')) {
    if (!url) throw new Error('every screen and state needs the address where your app runs');
    runs.push({ args: ['accessibility', '--app-url', url, '--explore', '--routes', String(Math.max(1, Math.min(500, Number(body.routes) || 60))), '--out', join('.wrkr', 'accessibility-app')], label: `Accessibility, on every screen and state of ${url}` });
  }
  const rest = checks.filter((c) => c !== 'accessibility_deep');
  if (rest.length) {
    const a = ['check', '--checks', rest.join(',')];
    if (scope === 'change' || scope === 'whole') a.push('--scope', scope);
    if (scope === 'selected') a.push('--only', only.join(','));
    if (url) a.push('--url', url);
    if (body.start && rest.includes('verify')) a.push('--start', String(body.start));
    if (body.ai && /^(auto|none|key|agent(:[\w-]+)?|endpoint(:\S+)?)$/.test(body.ai)) a.push('--ai', body.ai);
    runs.push({ args: a, label: `${rest.map((c) => NAMES[c]).join(', ').replace(/, ([^,]*)$/, ' and $1')}, on ${scope === 'selected' ? only.join(', ') : SCOPES[scope] ?? 'this project'}` });
  }
  return runs;
}

function send(res, code, body, type = 'application/json', more = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...more });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
const bodyOf = (req) => new Promise((ok, no) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(new Error('not JSON')); } }); });

/** The page, and what it may do: its own script, this server, nothing else. */
function page() {
  const html = own('./ui.html').toString('utf8').replace(/\r\n/g, '\n');
  const script = /<script type="module">([\s\S]*)<\/script>/.exec(html)[1];
  const policy = ["default-src 'none'", `script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`, "style-src 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"];
  return { html, headers: { 'Content-Security-Policy': policy.join('; ') } };
}

/** What a request asks for: "POST /api/jobs/:id/stop" to a function of (root, id, body). It answers with JSON. */
async function routes() {
  const [state, jobs, runs, learnings, fixes, settings] = await Promise.all([import('./ui-state.js'), import('./jobs.js'), import('./runs.js'), import('./learnings.js'), import('./fixes.js'), import('./ai/settings.js')]);
  const there = (x, what) => { if (!x) throw Object.assign(new Error(what), { code: 404 }); return x; };
  const start = (root, args, label) => ({ started: [jobs.startJob(root, args, { label })] });
  return {
    'GET state': (root) => state.state(root),
    'GET change': (root) => state.change(root),
    'GET jobs': (root) => state.jobs(root),
    'GET jobs/:id': (root, id) => there(state.job(root, id), 'no such run'),
    // (In a process of its own: it asks every coding agent here, and the page must not wait for that.)
    'GET ai': async (root) => {
      const { agents, keys, endpoint, choice } = JSON.parse(await new Promise((ok, no) => execFile(process.execPath, [WRKR, 'ai', '--json'], { cwd: root, windowsHide: true, maxBuffer: 1e7 }, (e, out) => (out.trim().startsWith('{') ? ok(out) : no(new Error(e?.message ?? 'no answer'))))));
      return { keys, endpoint, choice: { source: choice.source ?? null, label: choice.label ?? null, error: choice.error ?? null, agent: choice.agent ?? null }, agents: agents.filter((a) => a.installed).map(({ id, label, signedIn }) => ({ id, label, signedIn })) };
    },
    'POST diff': (root, _, { path }) => state.diffOf(root, String(path ?? '')),
    'POST run': (root, _, body) => ({ started: argsFor(body).map(({ args, label }) => jobs.startJob(root, args, { label })) }),
    'POST jobs/:id/stop': (root, id) => jobs.stopJob(root, id),
    'POST jobs/:id/resume': (root, id) => jobs.resumeJob(root, id),
    'POST findings/:id/fix': (root, id) => start(root, ['fix', id], `A fix for “${there(runs.latestFindings(root).find((f) => f.id === id), 'no such finding').title}”`),
    'POST findings/:id/take': async (root, id) => ({ files: await fixes.takeFix(root, id) }),
    'POST findings/:id/dismiss': (root, id, { reason }) => {
      const why = String(reason ?? '').trim();
      if (why.length < 3) throw new Error('say why it is not a problem here');
      return runs.dismiss(root, id, why);
    },
    'POST findings/:id/reopen': (root, id) => { runs.reopen(root, id); return {}; },
    'POST learnings/:id/forget': (root, id) => there(learnings.deleteLearning(root, id), 'no such learning'),
    'POST settings': (root, _, { name, value }) => { state.setSetting(root, name, value ?? null); return {}; },
    'POST ai': (_root, _, { agent }) => settings.writeSettings({ ai: { ...settings.readSettings().ai, agent: String(agent) } }),
  };
}

/** Start the page's server. Returns { url, server, token }. */
export async function serve(root, { port = 4517, token = randomBytes(18).toString('base64url'), log = () => {} } = {}) {
  const api = await routes();
  const server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return send(res, 403, { error: 'this page answers on 127.0.0.1 only' });
      if (u.pathname === '/' || u.pathname === '/index.html') { const { html, headers } = page(); return send(res, 200, html, 'text/html; charset=utf-8', headers); }
      // (The page's letters, like the page: no token, nothing of the project in them.)
      const font = /^\/fonts\/([\w-]+\.woff2?)$/.exec(u.pathname)?.[1];
      if (font) return existsSync(new URL(`./fonts/${font}`, import.meta.url)) ? send(res, 200, own(`./fonts/${font}`), `font/${font.split('.').pop()}`, { 'Cache-Control': 'max-age=86400' }) : send(res, 404, { error: 'no such font' });
      if ((req.headers['x-wrkr-token'] ?? u.searchParams.get('t')) !== token) return send(res, 401, { error: 'open the page from the address `wrkr ui` printed' });
      // Files the runs wrote (reports, screenshots, logs): inside .wrkr/ or wrkr-report/ only.
      if (u.pathname === '/file') {
        const p = resolve(root, u.searchParams.get('p') ?? '');
        const rel = relative(root, p).replace(/\\/g, '/');
        if (rel.startsWith('..') || !/^(\.wrkr|wrkr-report)\//.test(rel) || !existsSync(p) || !statSync(p).isFile()) return send(res, 404, { error: 'no such file here' });
        return send(res, 200, readFileSync(p), TYPES[extname(p).toLowerCase()] ?? 'application/octet-stream');
      }
      const [, what, given, act] = /^\/api\/([a-z]+)(?:\/([^/]+))?(?:\/([a-z]+))?$/.exec(u.pathname) ?? [], id = given && decodeURIComponent(given);
      const answer = api[`${req.method} ${[what, id && ':id', act].filter(Boolean).join('/')}`];
      if (!answer) return send(res, 404, { error: 'not here' });
      if (id && !/^\w[\w:.-]*$/.test(id)) return send(res, 400, { error: 'not an id' });
      return send(res, 200, await answer(root, id, req.method === 'POST' ? await bodyOf(req) : {}));
    } catch (e) {
      log(`ui: ${e.message}`);
      return send(res, e.code === 404 ? 404 : 400, { error: e.message });
    }
  });
  const listen = (p) => new Promise((ok, no) => { server.once('error', no); server.listen(p, '127.0.0.1', () => ok(server.address().port)); });
  let at;
  try { at = await listen(port); } catch { at = await listen(0); }
  return { url: `http://127.0.0.1:${at}/#t=${token}`, server, token, port: at };
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* the address is printed anyway */ }
}

export async function uiCommand(opts = {}) {
  const root = process.cwd();
  const { url } = await serve(root, { port: Number(opts.port) || 4517, log: (s) => process.stderr.write(`${s}\n`) });
  process.stdout.write(`The wrkr for ${basename(root)}: ${url}\nOn this computer only. Runs you start keep going if you close the page or stop this (Ctrl+C).\n`);
  if (!opts['no-open'] && !process.env.CI && !process.env.WRKR_NO_OPEN) openBrowser(url);
}
