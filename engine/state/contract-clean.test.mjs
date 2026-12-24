// A contract never costs a render the run learns clean without it (a browser:
// run it under the heavy-job lock):
//   node --test engine/state/contract-clean.test.mjs
// The app's declarations say its config's version is a number; its code
// slices it as text (slice: a method lists have too, so no type hint). Typed by the contract, the page throws; learned by how
// the app uses it, the page renders. Explored with the contract, the run
// keeps the world learned without it: what renders clean without a contract
// renders clean with one (Mealie: [NUXT_E1005] on every state with the
// contract, 0/62 against 14/62 without).
// A method only strings have (split) is a type hint: the field is text from
// the read on, before the contract types it, and nothing is set aside
// (shape.js record, 4827a59). (A text split on '.' may be typed an encoded
// token, engine decoding: a string all the same.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS ??= '60000';

// (The app's declarations, as the contract reads them: not its code, which
// the contract never sees here.)
const TYPES = `export type Config = { version: number; name: string }
export type GetConfigResponses = { 200: Config }
`;
const API = `import { client } from './client'
export const getConfig = () => client.get<GetConfigResponses>({ url: '/config' })
`;
const appOf = (use) => `fetch('/api/config').then((r) => r.json()).then((cfg) => {
  const major = cfg.version.${use};
  document.body.innerHTML = '<main><h1>' + cfg.name + '</h1><p>Version ' + major + '</p></main>';
});`;

async function run(contract, APP = appOf("slice(0, 1)")) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>c</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-clean-'));
  const { explore } = await import('./explore.js');
  try {
    const lines = [];
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => { lines.push(l); if (process.env.SHOW) console.log(l); }, contract });
    return { ...JSON.parse(readFileSync(join(out, 'states.json'), 'utf8')), lines };
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}

const { buildContract, Contract } = await import('../contract/contract.mjs');
const repo = mkdtempSync(join(tmpdir(), 'wrkr-clean-repo-'));
mkdirSync(join(repo, 'src'));
writeFileSync(join(repo, 'src/types.ts'), TYPES);
writeFileSync(join(repo, 'src/api.ts'), API);
const contract = new Contract(await buildContract({ repo }));
rmSync(repo, { recursive: true, force: true });

const clean = (r) => r.states.filter((s) => !s.errors?.length && /Version/.test(s.text ?? ''));

test('the contract declares the version a number (no browser)', () => {
  const d = contract.field('GET 127.0.0.1:1/api/config', 'version', ['name']);
  assert.equal(d?.type, 'number');
});

test('explored with the contract, the page renders clean as it does without it', { timeout: 600_000 }, async () => {
  const plain = await run(null);
  assert.ok(clean(plain).length, 'without the contract: the version, no errors');
  const typed = await run(contract);
  assert.ok(clean(typed).length, 'with the contract: the version, no errors');
  assert.ok(typed.lines.some((l) => /the contract's world threw what the one learned without it doesn't .*kept the learned one/.test(l)), 'the contract\'s world was set aside');
  // (Recorded, not hidden: the contract's field read where the page threw.)
  assert.ok(typed.contractFaults?.some((f) => f.fields.some((x) => x.field.endsWith('/api/config|version'))), 'the version, the contract field where it threw');
});

test('a method only strings have types the field before the contract does: nothing thrown, nothing set aside', { timeout: 600_000 }, async () => {
  const typed = await run(contract, appOf("split('.')[0]"));
  assert.ok(clean(typed).length, 'with the contract: the version, no errors');
  assert.ok(!typed.lines.some((l) => /the contract's world threw/.test(l)), typed.lines.filter((l) => /contract/.test(l)).join(' | '));
  const key = Object.keys(typed.types ?? {}).find((k) => k.endsWith('/api/config|version'));
  assert.ok(!key || ['text', 'date', 'encoded'].includes(typed.types[key].type), JSON.stringify(key && typed.types[key]));
});
