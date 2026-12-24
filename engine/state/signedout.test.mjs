// SvelteKit's server data is the engine's on every pass, against a real
// SvelteKit build (engine/state/fixtures/session-app), never signed in:
//   (cd engine/state/fixtures/session-app && npm i && npm run build)
//   node --test engine/state/signedout.test.mjs
// - Signed out, a page draws the world's data, not the server's: its
//   session field is null (what the real server answers with no one signed
//   in), the rest is mocked.
// - A page that decides in the browser from the layout's session (/me:
//   `await parent()`, then redirect; no server load, no __data.json of its
//   own) goes by the world's session, not the real server's inlined one:
//   signed in it lands on /u/<username>, signed out on /login.
// - Explored, the layout's session is learned as the object its code reads
//   (`user.username`), so /me lands on a user's page, not /u/undefined.
// (Without the build the test is skipped, and says so.)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { svelteKitSignedOut, bootFor } from './serverdata.js';
import { openInWorld } from './render.js';
import { showsSignIn } from './wall.js';

// (The explore test's route budget: a minute, as the other explore fixtures; read when explore.js loads.)
process.env.WRKR_ROUTE_BUDGET_MS ??= '30000';
// (Each test fails rather than hang: a hung one held its browser 8 h. The explore test's limit
// covers its two passes at the budget above.)
const LIMIT = 120_000;
const EXPLORE_LIMIT = 900_000;
const APP = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'session-app');
const built = existsSync(join(APP, 'build', 'index.js'));
const PORT = 4311;
const origin = `http://127.0.0.1:${PORT}`;
const host = `127.0.0.1:${PORT}`;
let server, browser;
before(async () => {
  if (!built) return;
  server = spawn(process.execPath, ['build'], { cwd: APP, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ORIGIN: origin }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { if (await fetch(origin).then(() => true, () => false)) break; await new Promise((r) => setTimeout(r, 200)); }
  browser = await chromium.launch();
}, { timeout: LIMIT });
after(async () => { await browser?.close(); server?.kill(); }, { timeout: LIMIT });

const layout = `SVELTEKIT ${host} #layout0`;
const home = `GET ${host}/__data.json`;
const world = (signedOut, bodies, route = '/') => ({ bodies, storage: null, override: null, serverData: { channel: 'sveltekit', keys: ['articles', 'profile', 'user'], boot: bootFor(route, '/'), ...(signedOut && { signedOut }) } });

test('the real server, signed out, names the session fields it answers null', { skip: !built && 'fixture not built', timeout: LIMIT }, async () => {
  assert.deepEqual(await svelteKitSignedOut(`${origin}/`), ['user']);
});

test('signed out, a page draws the world\'s data with no session', { skip: !built && 'fixture not built', timeout: LIMIT }, async () => {
  // The real server has no articles: drawn from it, the page says so.
  const cold = await openInWorld(await browser.newContext(), origin, '/', { bodies: {}, storage: null, override: null });
  assert.match(await cold.page.textContent('main'), /No articles are here yet/);
  const signedOut = await svelteKitSignedOut(`${origin}/`);
  const bodies = { [layout]: { user: { username: 'zq-user' } }, [home]: { articles: [{ title: 'zq-title', body: 'zq-body' }] } };
  const out = await openInWorld(await browser.newContext(), origin, '/', world(signedOut, bodies));
  const main = await out.page.textContent('main');
  assert.match(main, /zq-title/, 'the world\'s article, not the server\'s none');
  assert.doesNotMatch(main, /Your feed/, 'signed out: no signed-in tab');
  const nav = await out.page.textContent('nav');
  assert.match(nav, /Sign in/);
  assert.doesNotMatch(nav, /zq-user/, 'the session field is null signed out, whatever the world holds');
  // (The server's markup is cleared, not drawn twice.)
  assert.equal(await out.page.locator('nav').count(), 1);
  // Signed in, the same world: the session is the world's.
  const inn = await openInWorld(await browser.newContext(), origin, '/', world(null, bodies));
  assert.match(await inn.page.textContent('nav'), /zq-user/);
  assert.match(await inn.page.textContent('main'), /Your feed/);
});

test('a redirect decided in the browser from the layout\'s session follows the world\'s session', { skip: !built && 'fixture not built', timeout: LIMIT }, async () => {
  const bodies = { [layout]: { user: { username: 'zq-user' } }, [`GET ${host}/profile/__data.json`]: { profile: { username: 'zq-user', bio: 'zq-bio' } } };
  const inn = await openInWorld(await browser.newContext(), origin, '/me', world(null, bodies, '/me'));
  assert.equal(new URL(inn.page.url()).pathname, '/u/zq-user', 'signed in: /me redirects to the user\'s page');
  assert.match(await inn.page.textContent('main'), /Profile of zq-user/);
  assert.equal(await showsSignIn(inn.page), false);
  const out = await openInWorld(await browser.newContext(), origin, '/me', world(await svelteKitSignedOut(`${origin}/`), bodies, '/me'));
  assert.equal(new URL(out.page.url()).pathname, '/login', 'signed out: /me redirects to sign-in');
});

test('explored, the layout\'s session is learned as the object its code reads: the in-browser redirect lands on a user\'s page', { skip: !built && 'fixture not built', timeout: EXPLORE_LIMIT }, async () => {
  const { explore } = await import('./explore.js');
  const out = mkdtempSync(join(tmpdir(), 'wrkr-kit-'));
  try {
    const lines = [];
    await explore(`${origin}/me`, { maxRoutes: 1, outDir: out, log: (l) => lines.push(String(l)) });
    if (process.env.WRKR_TEST_LOG) writeFileSync(process.env.WRKR_TEST_LOG, lines.join('\n'));
    const run = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const me = run.states.filter((s) => s.route === '/me');
    assert.ok(me.length, `states: ${run.states.map((s) => s.route).join(' ')}`);
    const signedIn = me.filter((s) => s.auth);
    const base = signedIn.find((s) => !s.variant);
    assert.ok(base && /^\/u\/[^/]+$/.test(base.at), `signed in, /me landed on ${signedIn.map((s) => `${s.variant ?? 'base'} ${s.at}`).join(', ')}`);
    // (A variant that empties the user name builds that URL itself, /u/null: the app's, not the engine's.)
    assert.ok(!signedIn.filter((s) => !/ null$| empty$/.test(s.variant ?? '')).some((s) => /\/(undefined|null|NaN)$|object/.test(s.at)), signedIn.map((s) => s.at).join(' '));
    assert.equal(me.find((s) => !s.auth && !s.variant)?.at, '/login');
    // (No state threw the engine's boot page's "Not found".)
    assert.ok(!run.states.some((s) => /__wrkr-boot/.test(String(s.threw ?? ''))));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('the start page booted from a page that doesn\'t exist: its "Not found", the engine\'s own, is not the page\'s error', { skip: !built && 'fixture not built', timeout: LIMIT }, async () => {
  const { Renderer } = await import('./render.js');
  const r = await new Renderer(`${origin}/`, { log: () => {} }).start();
  try {
    const m = await r.render('/', world(await svelteKitSignedOut(`${origin}/`), {}));
    assert.equal(m.at, '/');
    assert.deepEqual(m.thrown, []);
    assert.ok(!m.errors.some((e) => /__wrkr-boot/.test(e)), m.errors.join(' | '));
  } finally { await r.close(); }
});

// (The app reads a top-level field through the page's merged data, the page's
// node winning, so the engine learns it in the page's node; a load's
// `await parent()` gets only the layouts'. realworld's header reads $page.data:
// `user` was learned in the page nodes, the layout's stayed an unknown marker,
// and /profile redirected to /profile/@undefined.)
test('a top-level field learned in one node is the same in every node of the request: parent() gets it too', { skip: !built && 'fixture not built', timeout: LIMIT }, async () => {
  const bodies = { [layout]: { user: 'zq123456x' }, [home]: { user: { username: 'zq-user' }, articles: [] } };
  const inn = await openInWorld(await browser.newContext(), origin, '/me', world(null, bodies, '/me'));
  assert.equal(new URL(inn.page.url()).pathname, '/u/zq-user');
});
