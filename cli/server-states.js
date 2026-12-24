// State provider for a server app explored from its repository
// (engine/state/server-explore.mjs, states.json kind 'server'). A state is a
// route, signed in or out, under one database mode: open() sets the minted
// session cookie, switches the sandbox's database to the state's mode
// (builder/server-app.mjs), and loads the route from the app's own server.
//
// The database mode is one for the whole server, so states are checked one at
// a time (accessibility.js runs this provider with concurrency 1), grouped by mode.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { structureOf } from '../engine/state/render.js';

const NAV_BUDGET_MS = 30000;
const QUIET_BUDGET_MS = 5000;
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function serverExplored(reportOrPath) {
  const report = typeof reportOrPath === 'string' ? JSON.parse(readFileSync(reportOrPath, 'utf8')) : reportOrPath;
  const origin = new URL(report.app).origin;
  // (Only a boundary with a switchable database has modes.)
  const container = report.boundary?.db ? report.boundary.container : null;
  let mode = null;
  const setMode = async (want) => {
    if (!container || mode === want) return;
    const [{ sh }, { setDataMode }] = await Promise.all([import('../builder/build.js'), import('../builder/server-app.mjs')]);
    setDataMode(sh, container, want);
    mode = want;
  };
  // Grouped by mode, so the database switches as few times as possible.
  const order = { null: 0, empty: 1, down: 2 };
  const kept = [...report.states].sort((a, b) => (order[a.variant] ?? 3) - (order[b.variant] ?? 3));
  const all = kept.map((s) => ({
    id: `s${sha(JSON.stringify([s.route, s.auth, s.variant ?? 'data'])).slice(0, 12)}`,
    explored: s.id,
    route: s.route,
    url: new URL(origin + s.route).href,
    cls: s.variant === 'down' ? 'error' : s.variant === 'empty' ? 'empty' : s.auth ? 'signed in' : 'signed out',
    label: s.label,
    how: `${s.auth ? `signed in with a session minted by wrkr (${report.session?.how ?? 'cookie'})` : 'signed out (no session cookie)'}; database: ${s.variant ? report.variants?.[s.variant] ?? s.variant : `seeded by the app's own seed (${report.boundary?.seed?.how ?? 'seed'})`}; drawn by the app's own server, run from its repository`,
    async open(context) {
      await setMode(s.variant ?? 'data');
      if (s.auth && report.session) await context.addCookies([{ name: report.session.name, value: report.session.value, url: origin, httpOnly: true, sameSite: 'Lax' }]);
      else await context.clearCookies();
      const page = await context.newPage();
      page.on('dialog', (d) => d.dismiss().catch(() => {}));
      const response = await page.goto(origin + s.route, { waitUntil: 'load', timeout: NAV_BUDGET_MS });
      await page.waitForLoadState('networkidle', { timeout: QUIET_BUDGET_MS }).catch(() => {});
      const { signature } = await structureOf(page, s.route);
      // A database variant's error or not-found screen is the state itself
      // (the app's own error UI): checked when it answers as explored.
      const expected = s.variant && response && response.status() === s.status;
      return { page, response: expected ? null : response, replay: { idle: true, sameStructure: signature === s.signature, ...(expected ? { status: s.status } : {}) } };
    },
  }));
  return {
    name: 'server',
    spec: typeof reportOrPath === 'string' ? { module: import.meta.url, name: 'serverExplored', args: [reportOrPath] } : null,
    report,
    urls: () => [...new Set(all.map((s) => s.url))],
    all,
    async states(url) { return all.filter((s) => s.url === new URL(url).href); },
  };
}
