// An app signed in by a stored atom, explored (a browser: run it under the
// heavy-job lock):
//   node --test engine/state/atom-session.test.mjs
// The app keeps its session flag as Twenty does: an atom kept in
// localStorage under its key (createAtomState({ key, defaultValue: false,
// useLocalStorage: true })), read as JSON and compared with true. False, or
// anything but true, is signed out: the page goes to /welcome. The contract
// built from the app's code knows the key holds a boolean, false by
// default; signed in, the engine sets it, and the signed-in page renders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS ??= '30000';

// (The app's source, as the contract reads it.)
const STATE = `import { createAtomState } from './createAtomState';
export const IS_COOKIE_AUTH_ACTIVE_LOCAL_STORAGE_KEY = 'isCookieAuthActiveState';
export const isCookieAuthActiveState = createAtomState<boolean>({
  key: IS_COOKIE_AUTH_ACTIVE_LOCAL_STORAGE_KEY,
  defaultValue: false,
  useLocalStorage: true,
  localStorageOptions: { getOnInit: true },
});
`;
const APP = `const read = (key, fallback) => { try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } };
const signedIn = read('isCookieAuthActiveState', false) === true;
// (As a router does: the address changes, the page doesn't reload.)
if (!signedIn && location.pathname !== '/welcome') history.replaceState(null, '', '/welcome');
// (Signed in reaches code of its own: the workspace and its records.)
function records() { return ['Acme', 'Globex'].map((r) => '<li>' + r + '</li>').join(''); }
function workspace() { return '<main><h1>Workspace</h1><p>Signed in: your records.</p><ul>' + records() + '</ul></main>'; }
function welcome() { return '<main><h1>Welcome</h1><p>Continue with email to sign in.</p></main>'; }
document.body.innerHTML = signedIn ? workspace() : welcome();`;
// (As Twenty's redirect does: signed in is the flag AND the workspace the
// current user is in, from GetCurrentUser. The flag alone is signed out.)
const USER = `export type GetCurrentUserQuery = { currentUser: { __typename: 'User', id: string, email: string, currentWorkspace: { __typename: 'Workspace', id: string, displayName: string } | null } }
`;
const APP_USER = `const read = (key, fallback) => { try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } };
const isLogged = read('isCookieAuthActiveState', false) === true;
function workspace(w) { return '<main><h1>Workspace ' + w.displayName + '</h1><p>Signed in: your records.</p><ul>' + ['Acme', 'Globex'].map((r) => '<li>' + r + '</li>').join('') + '</ul></main>'; }
function welcome() { return '<main><h1>Welcome</h1><p>Continue with email to sign in.</p></main>'; }
const out = () => { if (location.pathname !== '/welcome') history.replaceState(null, '', '/welcome'); document.body.innerHTML = welcome(); };
if (!isLogged) out();
else fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationName: 'GetCurrentUser', query: 'query GetCurrentUser { currentUser { id email currentWorkspace { id displayName } } }' }) })
  .then((r) => r.json()).then((r) => { const w = r?.data?.currentUser?.currentWorkspace; if (w && w.id) document.body.innerHTML = workspace(w); else out(); }, out);`;

async function run(contract, app = APP) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(app);
    if (path === '/graphql') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>a</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-atom-'));
  const { explore } = await import('./explore.js');
  try {
    const lines = [];
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => { lines.push(l); if (process.env.SHOW) console.log(l); }, contract });
    return { ...JSON.parse(readFileSync(join(out, 'states.json'), 'utf8')), lines };
  } finally {
    server.close();
    if (process.env.KEEP) console.log(`  kept ${out}`); else rmSync(out, { recursive: true, force: true });
  }
}

const { buildContract, Contract } = await import('../contract/contract.mjs');
const repo = mkdtempSync(join(tmpdir(), 'wrkr-atom-repo-'));
mkdirSync(join(repo, 'src/auth/states'), { recursive: true });
writeFileSync(join(repo, 'src/auth/states/isCookieAuthActiveState.ts'), STATE);
writeFileSync(join(repo, 'src/app.js'), APP);
const contract = new Contract(await buildContract({ repo }));
writeFileSync(join(repo, 'src/graphql.ts'), USER);
const withUser = new Contract(await buildContract({ repo }));
rmSync(repo, { recursive: true, force: true });

test('the contract: the atom\'s key is a stored boolean, false by default', () => {
  const d = contract.stored('localStorage:isCookieAuthActiveState');
  assert.deepEqual([d?.type, d?.value], ['boolean', false]);
});

test('explored with the contract: signed in, the flag is set and the signed-in page renders', { timeout: 600_000 }, async () => {
  const r = await run(contract);
  if (process.env.SHOW) for (const s of r.states) console.log(`  ${s.variant ?? 'base'} ${s.world?.storage ? 'in' : 'out'} ${s.at} | ${(s.text ?? '').slice(0, 60)}`);
  assert.ok(r.states.some((s) => s.world?.storage && /Workspace/.test(s.text ?? '')), 'a signed-in state shows the workspace');
  assert.ok(r.states.some((s) => !s.world?.storage && /Welcome/.test(s.text ?? '')), 'signed out, the welcome page');
  assert.deepEqual(r.session, ['localStorage:isCookieAuthActiveState'], 'the session is the atom\'s key');
  // (Named as signing in, the key is decided from the contract, not searched for.)
  assert.ok(r.lines.some((l) => /session decided from the contract: localStorage:isCookieAuthActiveState/.test(l)), 'decided from the contract');
});

test('the flag and the workspace of the current user: the user is learned, typed by the contract, before the session is judged', { timeout: 600_000 }, async () => {
  const r = await run(withUser, APP_USER);
  if (process.env.SHOW) for (const s of r.states) console.log(`  ${s.variant ?? 'base'} ${s.world?.storage ? 'in' : 'out'} ${s.at} | ${(s.text ?? '').slice(0, 60)}`);
  assert.ok(r.states.some((s) => s.world?.storage && /Workspace/.test(s.text ?? '')), 'a signed-in state shows the workspace');
  assert.ok(r.lines.some((l) => /session decided from the contract: localStorage:isCookieAuthActiveState/.test(l)), 'decided from the contract');
  assert.deepEqual(r.contractGaps, [], 'every GraphQL operation the app asked for, the contract declares (GetCurrentUser)');
});
