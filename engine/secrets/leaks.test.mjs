// Nothing secret leaves: a whole review of a change with secrets planted in the change, in a file that is looked up, in
// a commit message and in a .env that is not in git, against a model that writes down everything it is sent.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hide, proving, ready, restore } from './index.js';
import { QUESTION } from './judge.js';
import { texts } from './stand-in.mjs';
import { AcpAgent } from '../review/src/model/acp.js';
import { makeRepo } from '../review/test/helpers.js';

const CLI = fileURLToPath(new URL('../review/bin/wrkr-review.js', import.meta.url));
// (put together here: no whole secret stands in this file)
const made = (n) => Array.from({ length: n }, (_, i) => 'a7Kd2Rm9Xq4Vb8Tn3Ws6Yh1Zc5Lf0Pg'[(i * 7 + n) % 31]).join('');
const PLANTED = {
  aws: 'AKIA' + '2E0A8F3B244C9986', github: 'ghp' + '_' + made(36), slack: 'xoxb' + '-123456789012-' + made(14), stripe: 'sk_live' + '_' + made(24), npm: 'npm' + '_' + made(36),
  password: 'q8Vt' + '2LmZr9xW4pKd', address: 'hunter2' + 'Zk81', weak: 'tiger' + '77', bare: 'Jd83' + 'kfLw02mXq71v',
};
const KEY = Array.from({ length: 6 }, (_, i) => made(64 - i)), PEM = `-----BEGIN RSA PRIVATE${' '}KEY-----\n${KEY.join('\n')}\n-----END RSA PRIVATE${' '}KEY-----\n`;
const LINE = `const pass = "${PLANTED.password}"; if (!user) return null;`;

const BASE = {
  'pay.js': "const { keys } = require('./keys');\nfunction pay(user) {\n  return charge(keys, user);\n}\nmodule.exports = { pay };\n",
  'keys.js': `const keys = {\n  slack: '${PLANTED.slack}',\n  npm: '${PLANTED.npm}',\n};\nmodule.exports = { keys };\n`,
  'certs/shop.pem': PEM, 'check.js': `function check(user) {\n  ${LINE}\n}\n`, '.gitignore': '.env\n',
};
const HEAD = {
  'pay.js': `const { keys } = require('./keys');\nconst AWS = '${PLANTED.aws}';\nconst DB = 'mysql://shop:${PLANTED.address}@db.shop.io/shop';\nfunction pay(user) {\n  // was ${PLANTED.bare} before\n  return charge(keys, user, AWS, DB);\n}\nmodule.exports = { pay };\n`,
  'deploy/.env.prod': `STRIPE_KEY=${PLANTED.stripe}\nDB_PASSWORD=${PLANTED.weak}\nPORT=3000\n`,
};

/** A model: first it looks up every file with something in it, then it answers, and quotes a line as it was shown. */
function model(seen) {
  const blank = (s) => { if (s.anyOf) return s.anyOf.some((x) => x.type === 'null') ? null : blank(s.anyOf[0]); if (s.enum) return s.enum[0]; if (s.type === 'object') return Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, blank(v)])); return { array: [], string: 'ok', boolean: false, integer: 1 }[s.type] ?? null; };
  return http.createServer((rq, rs) => {
    let raw = ''; rq.on('data', (d) => { raw += d; }); rq.on('end', () => {
      seen.push(raw);
      const q = JSON.parse(raw), about = texts(q, (l) => [...l.matchAll(/(?:DB_PASSWORD=|was |pass = ")\[(\d+): \d+\]/g)].map((m) => Number(m[1]))), schema = q.output_config.format.schema, text = q.messages.map((m) => JSON.stringify(m.content)).join('\n'), out = blank(schema);
      const look = q.tools && !text.includes('tool_result') ? [['read', { path: 'keys.js', from: 1, to: 9 }], ['read', { path: 'certs/shop.pem', from: 3, to: 5 }], ['search', { text: 'user' }], ['search', { text: KEY[2].slice(0, 12) }], ['read', { path: 'check.js', from: 1, to: 3 }], ['read', { path: 'deploy/.env.prod', from: 1, to: 3 }]] : null;
      if (schema.properties.units) out.suspicions = [{ file: 'pay.js', line: 6, wrong: 'A key is written here.', test: { start: '', do: 'pay()', must: 'no key', gets: 'a key' }, look_up: '' }];
      if (schema.properties.settled) out.settled = [{ ...blank(schema.properties.settled.items), n: 1, happens: 'no', kind: 'noise', stopped_by: { file: 'check.js', line: 2, code: /\d+ (?:\s*)(const pass = [^\n]*?return null;)/.exec(JSON.parse(raw).messages.flatMap((m) => m.content).flatMap((c) => [c.text ?? c.content]).join('\n'))?.[1] ?? 'not shown' } }];
      if (about) { rs.writeHead(200, { 'content-type': 'application/json' }); rs.end(JSON.stringify({ model: q.model, content: [{ type: 'text', text: about }], usage: { input_tokens: 1, output_tokens: 1 } })); return; }
      const send = (type, d) => rs.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      rs.writeHead(200, { 'content-type': 'text/event-stream' });
      send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: q.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      (look ?? [null]).forEach((l, i) => {
        send('content_block_start', { index: i, content_block: l ? { type: 'tool_use', id: `t${i}`, name: l[0], input: {} } : { type: 'text', text: '' } });
        send('content_block_delta', { index: i, delta: l ? { type: 'input_json_delta', partial_json: JSON.stringify(l[1]) } : { type: 'text_delta', text: JSON.stringify(out) } });
        send('content_block_stop', { index: i });
      });
      send('message_delta', { delta: { stop_reason: look ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }); send('message_stop', {}); rs.end();
    });
  });
}
const none = (text, where) => { for (const [k, v] of [...Object.entries(PLANTED), ...KEY.map((x, i) => [`key line ${i + 1}`, x])]) assert.ok(!text.includes(v), `${k} is in ${where}`); };
const under = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));

test('a whole review: not in a request, not in a kept answer, not in the report, not in a log', async () => {
  const dir = makeRepo(BASE, HEAD), seen = [], server = model(seen), log = path.join(dir, '..', `${path.basename(dir)}.spend`);
  fs.writeFileSync(path.join(dir, '.env'), `SESSION_SECRET=${PLANTED.bare}\n`);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const env = { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'none', WRKR_SPEND_LOG: log, WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')) };
    for (const k of ['WRKR_AGENT', 'WRKR_AGENT_CMD', 'WRKR_AI', 'ANTHROPIC_AUTH_TOKEN']) delete env[k];
    const p = spawn(process.execPath, [CLI, '--base', 'main', '--json', '--title', `Rotate ${PLANTED.github}`], { cwd: dir, env });
    let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    await new Promise((r) => p.on('exit', r));
    assert.ok(out, err);
    const report = JSON.parse(out), sent = seen.join('\n');
    assert.ok(seen.length >= 6, err);
    none(sent, 'what was sent'); none(out, 'the report'); none(err, 'the terminal'); none(fs.readFileSync(log, 'utf8'), 'the spend log');
    const kept = under(path.join(dir, '.wrkr', 'readings'));
    assert.ok(kept.length > 0);
    for (const f of kept) none(fs.readFileSync(f, 'utf8'), 'a kept answer');
    // what the reader still sees (which secret has which number follows from the order the files are read in)
    for (const word of ["const AWS = '[an AWS access key]'", 'mysql://shop:[a password]@db.shop.io', ' [a GitHub token]', "slack: '[a Slack token]'", '[a line of a file of settings, which is not shown]', '[a private key']) assert.ok(sent.replace(/, no\. \d+\]/g, ']').includes(word), word);
    const about = seen.filter((q) => texts(JSON.parse(q)) !== null);
    assert.ok(about.length > 0, 'it is asked first what may be shown');
    assert.ok(seen.filter((q) => !about.includes(q)).every((q) => q.includes('Texts were taken out of the code')), 'and is told what the words are');
    assert.ok(!sent.includes('PORT=3000') && sent.includes('STRIPE_KEY=[a value of a file of settings, which is not shown]') && !sent.includes('SESSION_SECRET='), 'of a file with settings that git has the names alone, of any other nothing');
    // a line it quotes with the word in it is still that line
    assert.deepEqual([...new Set(report.details.reading.held.map((h) => h.says))], ['cleared']);
  } finally { server.close(); fs.rmSync(log, { force: true }); }
});

test('what was taken out goes back where it is needed on this computer: a test that signs in, a line that is changed', async () => {
  const line = `password: '${PLANTED.password}'`;
  await ready(line, async (text) => ({ json: JSON.parse(texts({ system: QUESTION, messages: [{ role: 'user', content: `\n${text}` }] }, (l) => [.../'\[(\d+): /g[Symbol.matchAll](l)].map((m) => Number(m[1])))) }));
  const written = hide(line), word = /'(\[.*\])'/.exec(written)[1], ran = [];
  const [back] = await proving(async (l) => { ran.push(l[0].test.body); return l.map((s) => ({ ...s, proof: 1 })); })([{ n: 1, test: { body: word } }]);
  assert.deepEqual([ran, back], [[PLANTED.password], { n: 1, test: { body: word }, proof: 1 }]);
  assert.deepEqual(restore([{ find: written, replace: 'password: env.PASS' }]), [{ find: `password: '${PLANTED.password}'`, replace: 'password: env.PASS' }]);
});

test('a coding agent: neither in what it is asked, nor in a file it asks us for', async () => {
  const dir = makeRepo({ 'keys.js': BASE['keys.js'], 'shop.pem': PEM, 'check.js': BASE['check.js'] }, { 'a.js': '1\n' }), wrote = [], agent = new AcpAgent({ id: 'x', label: 'x', cmd: ['x'] }, { cwd: dir });
  // the agent: it opens sessions, and says which texts may be shown
  agent.ready = Promise.resolve({});
  agent.proc = { stdin: { write: (t) => {
    const m = JSON.parse(t); wrote.push(t);
    if (m.method === 'session/new') setImmediate(() => agent.onMessage({ id: m.id, result: { sessionId: `s${m.id}` } }));
    if (m.method === 'session/prompt') { const said = texts(m, (l) => [...l.matchAll(/pass = "\[(\d+): \d+\]/g)].map((x) => Number(x[1]))) ?? '{}'; setImmediate(() => { agent.onMessage({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } } } }); agent.onMessage({ id: m.id, result: { stopReason: 'end_turn' } }); }); }
  } } };
  agent.start = async () => ({});
  await agent.prompt(`FILE pay.js (M)\n${HEAD['pay.js']}`);
  const replies = () => wrote.map((t) => JSON.parse(t)).filter((m) => m.result?.content !== undefined);
  agent.onMessage({ id: 1, method: 'fs/read_text_file', params: { path: 'keys.js' } });
  agent.onMessage({ id: 2, method: 'fs/read_text_file', params: { path: 'shop.pem', line: 3, limit: 2 } });
  agent.onMessage({ id: 3, method: 'fs/read_text_file', params: { path: 'check.js' } });
  for (let n = 0; n < 200 && replies().length < 3; n++) await new Promise((go) => setTimeout(go, 20));
  assert.equal(replies().length, 3);
  assert.match(replies().find((m) => m.id === 3).result.content, /pass = "\[a secret[^\]]*\]"; if \(!user\) return null;/);
  const { bare, weak, ...rest } = PLANTED;
  for (const v of [...Object.values(rest), ...KEY]) assert.ok(!wrote.join('').includes(v), v.slice(0, 4));
  agent.proc = null;
});
