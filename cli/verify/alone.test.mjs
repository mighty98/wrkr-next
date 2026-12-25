// A finding on a changed line, asked of both versions of the mug shop: its change writes the voucher into the SQL text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeMugShop } from './fixtures/mug-shop.mjs';
import { alone, somebodys } from './alone.js';

const quote = { kind: 'request', method: 'GET', path: `/api/voucher?voucher=${encodeURIComponent("' OR '1'='1")}`, must: 'A voucher nobody has gives nothing.', holds: 'result.body.length === 0' };

for (const [change, verdict, rows] of [['broken', 'broken', 2], ['same', 'cleared', 0]]) test(`mug shop, ${change}: a request with a quote in the voucher`, { timeout: 120_000 }, async () => {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-alone-')), shop = alone(makeMugShop(join(top, 'shop'), change, { readsSql: true }), { base: 'main' });
  try {
    assert.equal(shop.why, undefined);
    const [{ proof }] = await shop.ask([{ test: quote }]);
    assert.deepEqual([proof.verdict, proof.base.value.body.length, proof.head.value.body.length], [verdict, 0, rows]);
  } finally {
    await shop.stop();
    rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});

/** An app that keeps a connection to a server somebody else runs, from its start or from the first time something is saved. */
const NOTES = (port, late) => `const net = require('net'), http = require('http'); let db = null; const open = () => (db ??= net.connect(${port}, '127.0.0.1')); ${late ? '' : 'open();'}
http.createServer((rq, rs) => { if (rq.method === 'POST') open(); rs.end('{"ok":true}'); }).listen(process.env.PORT);`;
for (const late of [false, true]) test(`a project that talks to a server nobody here started ${late ? 'when it saves is asked nothing more' : 'is asked nothing'}`, { timeout: 120_000 }, async () => {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-alone-')), db = createServer(() => {}).listen(0, '127.0.0.1');
  await once(db, 'listening');
  writeFileSync(join(top, 'package.json'), JSON.stringify({ name: 'notes', scripts: { start: 'node server.js' }, dependencies: { express: '4' } }));
  writeFileSync(join(top, 'server.js'), NOTES(db.address().port, late));
  const app = alone(top), save = { test: { kind: 'request', method: 'POST', path: '/notes', body: '{}', must: 'It is saved.', holds: 'result.body.ok' } };
  try {
    const got = await app.ask([save, save]), why = new RegExp(`talks to localhost:${db.address().port}, which the wrkr did not start: a request could change or delete what is kept there, so ${late ? 'no more was sent. The first one may have changed something there' : 'none was sent'}`);
    assert.deepEqual(got.map((s) => !!s.proof), [late, false]);
    for (const s of got.slice(late ? 1 : 0)) assert.match(s.untested, why);
  } finally { await app.stop(); db.close(); rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
});

test('a folder that is no project, and a base that is not there, are told and not run', () => {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-alone-'));
  try {
    assert.match(alone(top).why, /does not say how/);
    assert.match(alone(top, { base: 'main' }).why, /not a git repository/);
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test('a file outside the copy that was there before it started is somebody\'s; one the copy made itself is not', { skip: process.platform === 'win32' && 'paths of files are only among them on Linux' }, async () => {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-alone-'));
  try {
    writeFileSync(join(top, 'shop.sqlite'), 'x');
    await new Promise((go) => setTimeout(go, 50));
    const began = Date.now();
    await new Promise((go) => setTimeout(go, 50));
    writeFileSync(join(top, 'npm.log'), 'x'); mkdirSync(join(top, 'copy')); writeFileSync(join(top, 'copy', 'shop.sqlite'), 'x');
    assert.deepEqual(somebodys([join(top, 'shop.sqlite'), join(top, 'npm.log'), join(top, 'copy', 'shop.sqlite'), join(top, 'gone'), 'localhost:5432'], [join(top, 'copy')], began), [join(top, 'shop.sqlite'), 'localhost:5432']);
  } finally { rmSync(top, { recursive: true, force: true }); }
});
