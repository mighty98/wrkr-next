// Every way out, opened: a project with a made-up secret in every kind of place, and whatever leaves for a model, a coding
// agent or an agent that calls us is written down and searched for each of them, whole and in its parts. The engines
// behind the tools are the worst there could be: they put lines of the project into any field of what they answer.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../cli/mcp.js';
import { defaultDeps } from '../../cli/mcp-tools.js';
import { EndpointProvider, judge, plan } from '../../cli/verify/ai.js';
import { AcpAgent } from '../review/src/model/acp.js';
import { makeRepo } from '../review/test/helpers.js';
import { NOTE, keeper, opened, ours, own, reworded, sealed, vouch, written } from './index.js';
import { QUESTION } from './judge.js';
import { texts as said } from './stand-in.mjs';

const CLI = fileURLToPath(new URL('../review/bin/wrkr-review.js', import.meta.url));
const made = (n) => Array.from({ length: n }, (_, i) => 'a7Kd2Rm9Xq4Vb8Tn3Ws6Yh1Zc5Lf0Pg'[(i * 7 + n) % 31]).join('');
const KEY = Array.from({ length: 6 }, (_, i) => made(64 - i));
// (words nobody writes by chance: a part of one that turns up came from here)
const S = {
  quoted: 'quillfern-bramblewick', noted: 'thistlemoor', docstring: 'larkspurgate', block: 'heronswick', bracket: 'moorhavenly-foxglade', known_form: 'ghp' + '_' + made(36),
  inside: 'pennyroyalton', yaml: 'saddlecombe-wyvern', page: 'whitlowmere', command: 'cobblehurst', removed: 'dunnockshaw', cut: 'marjoramhill-stonecrop',
  env_used: 'juniperholt', env_spare: 'orchardlisle', env_comment: 'Karinskaya', env_tracked: 'fenwickdale', env_tracked_comment: 'Ottokarina', message: 'harebellton',
  account: 'Vq8wT2LmXr9Pq7wK3mNb5Yt1Rf6Hj4==', query: 'Hn4rB7xQz2', ended: 'c2Vjcml0LWtleS0xMjM0NQ==', angled: 'Jw6tC9yRk3', headed: 'Lp5sD8vMx7', sql: 'Gm3fE6uNb9', example_file: 'Bx7hF4wKq2',
};
const FILLER = (n, c) => Array.from({ length: n }, (_, i) => `${c} step ${i}`).join('\n');
const FILES = {
  'db.js': `import { connect } from 'pg';\nexport const db = connect('shop', '${S.quoted}');\nexport const roles = ['root:${S.inside}', 'guest'];\n// the box opens with ${S.noted}\nexport const pass = process.env.DB_PASSWORD;\n// [a password: ${S.bracket}] and [a key ${S.known_form}]\n`,
  'seed.js': `import { createUser } from './users.js';\ncreateUser('root', '${S.inside}');\n`,
  'long.js': `export const line = audit('nightly', 'shop', 'eu-west', 'a long line that a report cuts somewhere', connect('reports', '${S.cut}'));\n`,
  'jobs.py': `def nightly():\n    """Copies the shop.\n\n${FILLER(30, '   ')}\n    If it does not start sign in with ${S.docstring}\n${FILLER(12, '   ')}\n    """\n    return copy()\n`,
  'tools.js': `/*\n${FILLER(30, ' ')}\n  the other machine wants ${S.block}\n${FILLER(12, ' ')}\n*/\nexport const tool = 1;\n`,
  'certs/shop.pem': `-----BEGIN RSA PRIVATE${' '}KEY-----\n${KEY.join('\n')}\n-----END RSA PRIVATE${' '}KEY-----\n`,
  'conf/OAuth 1 test.yml': `auth:\n  user: shop\n  consumerSecret: ${S.yaml}\n`,
  'README.md': `# Shop\n\nAsk the team, or use the shared account (platform, ${S.page}).\n`,
  'deploy.sh': `#!/bin/sh\nmysql -u root -p${S.command} shop < dump.sql\n`,
  'storage.js': `export const store = open('DefaultEndpointsProtocol=https;AccountName=shop;AccountKey=${S.account};EndpointSuffix=core.example');\nexport const feed = 'https://x.example/in?key=${S.query}&v=2';\n// staging token ${S.ended}\n// pw <${S.angled}>\n`,
  'HELP.md': `# Help\n\n${S.headed}: the admin password\n\nThe token is ${S.ended}\n`,
  'load.sql': `copy t from '${S.sql}';\n`,
  '.env.example': `# copy this\nNEW_SETTING=${S.example_file} # like this\n`,
  'deploy/.env.prod': `STAGE_TOKEN=${S.env_tracked} # ${S.env_tracked_comment} has the other one\n`,
  '.gitignore': '.env\n.wrkr/\n',
};
const OLD = `export const old = connect('shop', '${S.removed}');\n`;
/** The reader who judges: what is given to a sign-in, a setting or a seed is a secret, any other text of the code is none. Which word is missing in a sentence it does not know. */
const keeps = (l) => (/connect\(|createUser\(|consumerSecret|PASSWORD=|open\(|feed =|copy t/.test(l) ? [Number((/["']\[(\d+): \d+\]["'](?!.*["']\[\d+: \d+\]["'])/.exec(l) ?? /\[(\d+): \d+\](?!.*\[\d+: \d+\])/.exec(l))?.[1] ?? 0)] : []);
const texts = (body, k) => said(body, k, undefined, 'u');

const parts = [...Object.entries(S).flatMap(([k, v]) => [[k, v], ...v.split('-').map((p, i) => [`${k}, part ${i + 1}`, p]), [`${k}, its beginning`, v.slice(0, 8)]]), ...KEY.flatMap((k, i) => [[`key line ${i + 1}`, k], [`key line ${i + 1}, a piece`, k.slice(20, 40)]])];
/** (All of them are made up: where one is found, what stands around it is told.) */
const clean = (text, where) => { const found = new Map(); for (const [k, v] of parts) { const at = text.indexOf(v), what = k.replace(/,.*/, ''); if (at >= 0 && !found.has(what)) found.set(what, text.slice(Math.max(0, at - 90), at + 40)); } assert.equal(found.size, 0, `left through ${where}:\n${[...found].map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}`); };

/** What we ask with is ours, and nobody has to be asked about it: the instructions, the tools, the form of the answer. */
const whole = (seen, where) => {
  for (const raw of seen) {
    const { messages, input, system, ...own } = JSON.parse(raw), said = [system ?? []].flat().map((x) => (x.text ?? x).replace(NOTE, '').split('# THE CHANGE')[0]);
    for (const x of [JSON.stringify(own), ...said]) { const at = x.search(/\[a hidden text/); assert.ok(at < 0, `${where}: words of our own are hidden: ${x.slice(Math.max(0, at - 200), at + 200)}`); }
  }
};

function project() {
  const dir = makeRepo({ 'users.js': 'export const createUser = (n, p) => [n, p];\n', 'old.js': OLD, 'tools.js': 'export const tool = 1;\n' }, { ...FILES, 'old.js': 'export const old = null;\n' });
  fs.writeFileSync(path.join(dir, '.env'), `# ${S.env_comment} set this up\nDB_PASSWORD=${S.env_used}\nSPARE=${S.env_spare} # ${S.env_comment} has it\n`);
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', `Move the shop, the lock is ${S.message}`], { cwd: dir });
  return dir;
}
const gone = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
const blank = (s) => { if (s.anyOf) return s.anyOf.some((x) => x.type === 'null') ? null : blank(s.anyOf[0]); if (s.enum) return s.enum[0]; if (s.type === 'object') return Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, blank(v)])); return { array: [], string: 'ok', boolean: false, integer: 1 }[s.type] ?? null; };

/** A model that writes down everything it is sent. */
async function model() {
  const seen = [], server = http.createServer((rq, rs) => {
    let raw = ''; rq.on('data', (d) => { raw += d; }); rq.on('end', () => {
      seen.push(raw);
      const q = JSON.parse(raw), about = texts(q, keeps), usage = { input_tokens: 1, output_tokens: 1, prompt_tokens: 1, completion_tokens: 1 };
      const said = about ?? JSON.stringify(q.output_config?.format?.schema ? blank(q.output_config.format.schema) : {});
      if (rq.url.includes('chat/completions')) { rs.writeHead(200, { 'content-type': 'application/json' }); rs.end(JSON.stringify({ id: 'm', model: 'm', choices: [{ message: { content: said } }], usage })); return; }
      if (!q.stream) { rs.writeHead(200, { 'content-type': 'application/json' }); rs.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: said }], stop_reason: 'end_turn', usage })); return; }
      const send = (type, d) => rs.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      rs.writeHead(200, { 'content-type': 'text/event-stream' });
      send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage } }); send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: said } }); send('content_block_stop', { index: 0 }); send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }); send('message_stop', {}); rs.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
/** Pieces of the project as an answer can hold them: whole files, numbered pieces from their middle, single lines, cut lines, a value in a sentence, the change itself. */
function lumps(dir) {
  const out = [];
  for (const f of [...Object.keys(FILES).filter((f) => f !== '.gitignore'), '.env']) {
    const l = read(dir, f).split('\n'), numbered = (a, b) => l.slice(a, b).map((x, i) => `${String(a + i + 1).padStart(5)} ${x}`).join('\n');
    out.push({ file: f, code: l.join('\n') }, { file: f, start: 21, context: numbered(20, 45) }, { file: f, context: numbered(0, 20) }, `=== ${f}\n${numbered(0, 45)}`, `FILE ${f} (M)\n${numbered(20, 45)}`);
    for (const x of l.filter((x) => Object.values(S).some((v) => x.includes(v)) || KEY.includes(x))) out.push({ file: f, line: l.indexOf(x) + 1, snippet: x.trim() }, { file: f, evidence: `the line \`${x.trim()}\` does it` }, { file: f, snippet: x.trim().slice(0, x.trim().length - 6) }, { file: f, [x.trim()]: 1 });
  }
  out.push({ file: 'db.js', title: `connect gets ${S.quoted}` }, { file: 'seed.js', message: `createUser('root', "${S.inside}") is called\nfrom two places` });
  out.push(execFileSync('git', ['diff', 'main'], { cwd: dir, encoding: 'utf8' }), execFileSync('git', ['log', '-3', '--format=%B'], { cwd: dir, encoding: 'utf8' }));
  return out;
}
const env = (url, more = {}) => { const e = { ...process.env, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'none', WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')), ...more }; for (const k of ['WRKR_AGENT', 'WRKR_AGENT_CMD', 'WRKR_AI', 'ANTHROPIC_AUTH_TOKEN']) delete e[k]; return e; };

test('review, against a model: the first run and the second', { timeout: 120_000 }, async () => {
  const dir = project(), m = await model();
  try {
    for (const run of ['first', 'second']) {
      const p = spawn(process.execPath, [CLI, '--base', 'main', '--json'], { cwd: dir, env: env(m.url) });
      let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
      await new Promise((r) => p.on('exit', r));
      assert.ok(m.seen.length > 1, err);
      clean(m.seen.join('\n'), `review, ${run} run`); whole(m.seen, 'review');
    }
  } finally { m.close(); gone(dir); }
});

test('verify, and any other client of a model: whatever a question is made of', { timeout: 60_000 }, async () => {
  const dir = project(), m = await model(), k = keeper();
  try {
    k.project(dir);
    const send = (body) => k.sending(`${m.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    for (const x of lumps(dir)) await send({ model: 'claude-x', max_tokens: 9, system: 'You read code.', messages: [{ role: 'user', content: typeof x === 'string' ? x : JSON.stringify(x) }], metadata: { note: typeof x === 'string' ? x : JSON.stringify(x) }, tools: [{ name: 'look', description: typeof x === 'string' ? x : JSON.stringify(x), input_schema: { type: 'object' } }] });
    clean(m.seen.join('\n'), 'a client of a model');
    m.seen.length = 0;
    const { project: known } = await import('./index.js');
    known(dir);
    const provider = new EndpointProvider(m.url), change = { files: [{ status: 'M', path: 'db.js' }], message: `the lock is ${S.message}`, diff: execFileSync('git', ['diff', 'main'], { cwd: dir, encoding: 'utf8' }) };
    await plan(provider, { change, goal: 'It works.', screens: [{ path: '/', outline: { title: 'Shop', text: `Signed in with ${S.inside}` } }] });
    await judge(provider, { change, goal: 'It works.', differences: [{ id: 'a', name: 'sign in', route: '/', stepsText: `fill ${S.inside}`, base: 'in', head: 'out' }] });
    assert.ok(m.seen.length > 1);
    clean(m.seen.join('\n'), 'verify'); whole(m.seen, 'verify');
  } finally { m.close(); gone(dir); }
});

test('security and fix, against a model: whatever the engine says of the project', { timeout: 600_000 }, async () => {
  const dir = project(), m = await model(), was = { ...process.env }, all = lumps(dir), line = (f) => all.find((x) => x.file === f && x.snippet).snippet;
  Object.assign(process.env, { ANTHROPIC_BASE_URL: m.url, ANTHROPIC_API_KEY: 'none', WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')) });
  for (const k of ['WRKR_AGENT', 'WRKR_AGENT_CMD', 'WRKR_AI', 'ANTHROPIC_AUTH_TOKEN']) delete process.env[k];
  try {
    const { Triage } = await import('../security/lib/triage.mjs'), { fixOne, modelFor } = await import('../../fix/code.js');
    const at = (id, file, n, more) => ({ id, file, line: n, end_line: n, severity: 'high', confidence: 'suspected', kind: 'code', cwe: 89, rule: 'sql', title: `connect gets ${line('db.js')}`, message: `It is: ${line(file)}`, snippet: line(file), attack: line('seed.js'), fix: line('long.js'), trace: [{ file, line: n, code: line(file) }], context: [{ file, start: 1, end: 60, why: line('jobs.py') }], ...more });
    const finding = at('f1', 'db.js', 2), report = vouch({ root: dir, target: { base: 'main' }, notes: [line('tools.js')], findings: [finding, at('f2', 'jobs.py', 33), at('f3', 'conf/OAuth 1 test.yml', 3), at('f4', 'deploy/.env.prod', 1)], questions: [at('q1', 'db.js', 3), at('q2', 'deploy.sh', 2)] });
    await new Triage({ root: dir, base: 'main', prove: async (l) => l }).run(report);
    const n = m.seen.length;
    assert.ok(n > 2, report.notes.join('\n'));
    clean(m.seen.join('\n'), 'security'); whole(m.seen, 'security');
    const fixer = await modelFor({ source: 'key' }, { cwd: dir });
    // (its answer is no fix: this is about what it was asked)
    await fixOne({ root: dir, area: 'security', finding: { ...finding, evidence: line('README.md') }, model: fixer, scan: async () => ({ findings: [finding] }) }).catch(() => null);
    assert.ok(m.seen.length > n, 'the fix asks as well');
    clean(m.seen.join('\n'), 'fix'); whole(m.seen, 'fix');
  } finally { for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k]; Object.assign(process.env, was); m.close(); gone(dir); }
});

test('a reader that keeps every text it is asked about: then none of them leaves', { timeout: 60_000 }, async () => {
  const dir = project(), k = keeper();
  try {
    k.project(dir);
    for (const one of lumps(dir)) { const x = typeof one === 'string' ? one : JSON.stringify(one); await k.ready(x, async () => ({ json: { guesses: '', words: '', clear: '', stay: [] } })); const out = JSON.stringify(k.out(x)); clean(out, `a reader that keeps all: ${out.slice(0, 80)}`); }
  } finally { gone(dir); }
});

test('a weak password hides no ordinary word where a reader cleared that very place', async () => {
  const dir = makeRepo({ 'a.js': '1;\n' }, { 'seed.js': "const users = [{ name: 'admin', password: 'admin' }];\n", 'may.js': "export const may = (u) => u.role === 'admin';\nif (u.role === 'Admin') open();\n", 'later.js': "say('admin');\n" }), k = keeper();
  try {
    k.project(dir);
    const at = (path) => ({ path, content: read(dir, path) }), judge = async (text) => ({ json: JSON.parse(said({ messages: [{ role: 'user', content: text }], system: QUESTION }, (l) => [.../password: '\[(\d+)/g[Symbol.matchAll](l)].map((m) => Number(m[1])))) });
    await k.ready([at('seed.js'), at('may.js')], judge);
    assert.equal(k.out(at('seed.js')).content, "const users = [{ name: 'admin', password: '[a secret]' }];\n");
    assert.equal(k.out(at('may.js')).content, read(dir, 'may.js'));
    assert.ok(!k.out(at('later.js')).content.includes('admin'), 'where nobody judged it, it stays hidden');
    // a secret inside a longer text that was cleared is a place of its own
    fs.writeFileSync(path.join(dir, 'roles.js'), "export const label = 'admin of the shop';\n");
    await k.ready(at('roles.js'), async (text) => ({ json: { guesses: '', words: [...text.matchAll(/\[\?(\d+)/g)].map((x) => `${x[1]}n`).join(' '), clear: [...text.matchAll(/\[(\d+):/g)].map((x) => x[1]).join(', '), stay: [] } }));
    assert.match(k.out(at('roles.js')).content, /admin of the shop/);
  } finally { gone(dir); }
});

test('an example of a file of settings: its names are shown, its values are not', async () => {
  const dir = project(), k = keeper();
  try {
    k.project(dir); await k.unseen('');
    const all = { path: '.env.example', content: read(dir, '.env.example') };
    assert.match(k.out(all).content, /NEW_SETTING=\[/);
    clean(k.out(all).content, '.env.example');
    assert.ok(!k.out(all).content.includes('copy this'));
    assert.match(k.out('FILE .env.example (M)\n    2+NEW_SETTING=now # and why\n'), /NEW_SETTING=\[[^\]]*\]\n/);
    // (a file that git does not have is nobody else's business)
    assert.ok(!k.out({ path: '.env', content: read(dir, '.env') }).content.includes('SPARE'));
  } finally { gone(dir); }
});

test('a coding agent: what it is asked, every file it opens, whole or a piece, and what it is told when that fails', { timeout: 60_000 }, async () => {
  const dir = project(), wrote = [], agent = new AcpAgent({ id: 'x', label: 'x', cmd: ['x'] }, { cwd: dir });
  agent.ready = Promise.resolve({}); agent.start = async () => ({});
  agent.proc = { stdin: { write: (t) => {
    const m = JSON.parse(t); wrote.push(t);
    if (m.method === 'session/new') setImmediate(() => agent.onMessage({ id: m.id, result: { sessionId: `s${m.id}` } }));
    if (m.method === 'session/prompt') { const said = texts(m, keeps) ?? '{}'; setImmediate(() => { agent.onMessage({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } } } }); agent.onMessage({ id: m.id, result: { stopReason: 'end_turn' } }); }); }
  } } };
  try {
    const { project: known } = await import('./index.js');
    known(dir);
    for (const x of lumps(dir)) await agent.prompt(typeof x === 'string' ? x : JSON.stringify(x));
    let id = 1000; const asked = [];
    for (const f of [...Object.keys(FILES), '.env', `no/${S.noted}`]) for (const more of [{}, { line: 21, limit: 25 }, { line: 3, limit: 2 }]) { asked.push(++id); agent.onMessage({ id, method: 'fs/read_text_file', params: { path: f, ...more } }); }
    const answers = () => wrote.map((t) => JSON.parse(t)).filter((m) => asked.includes(m.id) && !m.method);
    for (let n = 0; n < 500 && answers().length < asked.length; n++) await new Promise((go) => setTimeout(go, 20));
    assert.equal(answers().length, asked.length);
    // nothing but the door writes on that line
    agent.send({ jsonrpc: '2.0', id: 1, result: { any: lumps(dir) } });
    // (the name of a file that is not there is the agent's own)
    clean(wrote.filter((t) => !t.includes(`no/${S.noted}`) && !t.includes(`no\\\\${S.noted}`)).join('\n'), 'the line to a coding agent');
  } finally { agent.proc = null; gone(dir); }
});

test('what the wrkr said itself is shown, what was put into it is asked about', async () => {
  const dir = project(), k = keeper(), word = S.sql;
  try {
    k.project(dir); await k.unseen('');
    // the same sentence, once with nothing of the project in it and once with a secret where a count stood
    ours`Nothing to do in ${own(3)} files`;
    assert.equal(k.leaving({ note: 'Nothing to do in 3 files' }).note, 'Nothing to do in 3 files');
    ours`The box was left open by ${own(word)} today`;
    assert.match(k.leaving(`The box was left open by ${word} today`), new RegExp(word), 'said as our own word');
    ours`The box was left open by ${word} today`;
    assert.match(k.leaving(`The box was left open by ${word} today`), /^The box was left open by \[.*\] today$/, 'put in once, put in for good');
    // a sentence in a sentence, and one with other words for some of its own
    const inner = ours`it reads ${word}`, outer = ours`Not settled (${inner}), look at it`;
    assert.match(k.leaving(outer), /^Not settled \(it reads \[.*\]\), look at it$/);
    assert.match(k.leaving(reworded(outer, 'look at it', own('ask somebody'))), /^Not settled \(it reads \[.*\]\), ask somebody$/);
    // a value that reads like our words is still put in
    assert.match(k.leaving(reworded(ours`look at it: ${'look at it now, ' + word}`, 'look at it', own('ask'))), /^ask: \[/);
    // a sentence nobody wrote down is text of the project
    assert.doesNotMatch(k.leaving(`Somebody forgot to say who wrote ${word}`), /forgot/);
  } finally { gone(dir); }
});

test('which words of a report are ours: known to the next process of ours, told to nobody else', async () => {
  const dir = project(), k = keeper(), word = S.sql;
  try {
    k.project(dir); await k.unseen('');
    const r = vouch({ schema: 'wrkr.report/v1', b: 1, findings: [{ id: 'x1', severity: 'high', line: 7, title: ours`opens with ${word}`, message: 'one line\nof the project', evidence: word }], a: [word] });
    assert.deepEqual(sealed(r, false), r, 'whoever runs the wrkr gets the report as it is');
    const sent = JSON.parse(JSON.stringify(sealed(r, true)));
    assert.match(JSON.stringify(sent.ours), /^\{"n":\d+,"said":[\d[\],]*,"wrote":[\d[\],]*\}$/, 'places alone, no text and no hash of one');
    // in a process that has never seen these sentences
    const elsewhere = (value, more = '') => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `import { keeper, opened } from ${JSON.stringify(new URL('./index.js', import.meta.url).href)}; const k = keeper(); k.project(${JSON.stringify(dir)}); await k.unseen(''); const v = ${JSON.stringify(value)}; ${more} console.log(JSON.stringify(k.leaving(opened(v))));`], { encoding: 'utf8', env: { ...process.env, WRKR_OURS: '' } }));
    const got = elsewhere(sent);
    assert.equal(got.ours, undefined, 'and it stops there');
    assert.match(got.findings[0].title, /^opens with \[/); assert.equal(got.findings[0].severity, 'high'); assert.equal(got.findings[0].line, 7);
    clean(JSON.stringify(got), 'a report that went through a file');
    assert.doesNotMatch(got.findings[0].message, /one line/);
    // one that was changed on the way, and one that says nothing of itself: nothing is taken for granted
    assert.doesNotMatch(elsewhere(sent, "v.a.push('more');").findings[0].title, /opens/);
    assert.doesNotMatch(elsewhere(r).findings[0].title, /opens/);
    assert.equal(opened({ a: 1 }).a, 1);
    // the engines print none for a person or a CI
    const plain = JSON.parse(execFileSync(process.execPath, [CLI, '--base', 'main', '--json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, WRKR_AI: 'none', WRKR_OURS: '' } }));
    assert.equal(plain.ours, undefined); assert.ok(plain.schema);
  } finally { gone(dir); }
});

test('a picture goes as it is: what stands beside it is looked at, and so is what a model wrote that saw one', { timeout: 60_000 }, async () => {
  const dir = project(), m = await model(), k = keeper();
  try {
    k.project(dir);
    const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(S.docstring).toString('base64') } };
    const ask = (content) => k.sending(`${m.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-x', max_tokens: 9, messages: [{ role: 'user', content }] }) });
    await ask([{ type: 'text', text: read(dir, 'db.js') }, picture]);
    assert.ok(m.seen.at(-1).includes(picture.source.data), 'nobody looks into a picture (said in docs/HEURISTICS.md)');
    clean(m.seen.join('\n'), 'the text beside a picture');
    const { answered } = await import('../../fix/agent/providers.js'), wrote = `the box on the page reads ${S.sql}`;
    assert.match(k.leaving({ note: answered({ note: `${wrote}, twice` }, 0).note }).note, /twice$/, 'who was shown no picture can only repeat what went through the door');
    assert.doesNotMatch(k.leaving({ note: answered({ note: wrote }, 1).note }).note, /reads/);
    assert.equal(k.leaving(written({ note: 'only words' })).note, 'only words');
  } finally { m.close(); gone(dir); }
});

test('a provider that refuses is quoted to the agent through the door', { timeout: 600_000 }, async () => {
  const dir = project(), no = http.createServer((rq, rs) => { rq.resume(); rs.writeHead(401, { 'content-type': 'application/json' }); rs.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid key ${S.query}: ask ${S.page}` } })); });
  await new Promise((r) => no.listen(0, '127.0.0.1', r));
  const t = await tools(dir, true, `http://127.0.0.1:${no.address().port}`);
  try {
    const r = await t.call('review_change', { base: 'main' });
    clean(JSON.stringify(r), 'a refusal');
    assert.match(JSON.stringify(r), /The review engine exited 2/);
  } finally { await t.close(); no.close(); gone(dir); }
});

/** Every tool there is, each with engines that answer with pieces of the project in any field. */
async function tools(dir, ai, url) {
  const all = lumps(dir), report = (area) => ({ schema: 'wrkr.report/v1', tool: { name: `wrkr-${area}`, version: '1' }, target: { path: dir, base: 'main' }, summary: { findings: 1 }, findings: [{ id: `${area}:abc123def456`, severity: 'high', title: ours('SQL built from input'), message: ours('It is.'), file: 'db.js', line: 2, evidence: all, extra: { deep: [all] } }], details: { notes: [ours('findings: 1 read')], questions: [], other: all } });
  // (the engine says which sentences are its own, and nothing of the rest)
  const own = (r) => { const { ours: marks, ...rest } = sealed(r, true); return { ...rest, ours: { n: marks.n, said: marks.said } }; };
  const base = defaultDeps({ root: dir, env: { ...process.env, WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')) } });
  const deps = {
    ...base, handToCaller: true, log: () => {}, record: async () => {}, alone: () => ({ why: 'not here' }), lint: async () => ({ findings: [], ran: [], skipped: [] }), browser: async () => ({ ok: true }),
    resolveAi: async () => (ai ? { source: 'key', label: 'a model', env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'none' } } : { source: 'none', label: 'no AI', env: { WRKR_AI: 'none' } }), ...(ai ? { env: { ...base.env, ANTHROPIC_API_KEY: 'none' } } : {}),
    exec: async (bin, args, o) => (args.some((a) => /wrkr-review/.test(a)) ? base.exec(bin, args, o) : { code: 0, stdout: JSON.stringify(own(report('security'))), stderr: '' }),
    scan: async () => ({ report: { summary: { fail: 1, review: 0, components: 1, delta: { previousRuns: 0 } }, pages: [{ key: '/', url: 'http://localhost', status: 'ok', fail: 1, review: 0 }], findings: [{ fingerprint: 'abcdef0123456789aa', rule: 'r', kind: 'fail', level: 'A', sc: ['4.1.2'], locator: 'button', states: ['/'], occurrences: [{ page: '/' }], explanation: { title: 'A button', why: all[0].code, fix: 'x' }, evidence: { excerpt: all.find((x) => x.snippet).snippet } }] }, written: [] }),
    agentReadiness: async () => ({ app: 'http://localhost', score: 1, grade: 'F', uncapped: 1, caps: [], parts: [], site: [{ id: 'llms', status: 'fail', title: 't', points: { earned: 0, max: 1 }, evidence: all.map((x) => JSON.stringify(x)) }], operability: [], topFixes: [] }),
    verify: async () => { throw new Error(`could not start: ${all.find((x) => x.snippet).snippet}\n${all[0].code}`); }, runFix: async () => { throw new Error(all[1].context); },
  };
  const server = createServer(deps), [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'test', version: '0' }), got = [];
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 }); got.push([name, JSON.stringify(r)]); return r; };
  return { client, call, got, close: () => client.close() };
}
/** A careful reader's answer to the questions a calling agent gets. */
const careful = (questions, k = keeps) => ({ answers: questions.map((x) => ({ id: x.id, ...JSON.parse(texts({ system: QUESTION, messages: [{ role: 'user', content: `\n${x.text}` }] }, k)) })) });

for (const ai of [false, true]) test(`an agent that calls us, every tool, ${ai ? 'with' : 'without'} an AI set up`, { timeout: 600_000 }, async () => {
  const dir = project(), m = await model(), t = await tools(dir, ai, m.url);
  try {
    const every = (await t.client.listTools()).tools.map((x) => x.name), args = {
      review_change: { base: 'main' }, check_change: { base: 'main' }, scan_security: { base: 'main' }, check_accessibility: { url: 'http://localhost:1' }, check_agent_readiness: { url: 'http://localhost:1' }, verify_change: { url: 'http://localhost:1', base_url: 'http://localhost:2' },
      explain_finding: { id: 'security:abc123def456' }, fix_finding: { id: 'abcdef0123456789aa' }, fix: { id: 'security:abc123def456' }, dismiss_finding: { id: 'security:abc123def456', reason: 'known here' }, background_runs: { action: 'list' }, list_findings: {}, clear_texts: { answers: [{ id: 'nothing', clear: '1-9' }] },
    };
    assert.deepEqual(every.filter((n) => !args[n]), [], 'a tool this test does not open');
    for (const round of [1, 2]) for (const name of [...every.filter((n) => /^(scan|check|review)/.test(n)), ...every.filter((n) => !/^(scan|check|review)/.test(n))]) {
      const r = await t.call(name, args[name]), text = r.content?.[1]?.text;
      const q = text?.startsWith('{') ? JSON.parse(text) : {}, asks = q.questions ?? q.handoff?.questions;
      // the first round it answers as a careful reader, after that the code comes
      if (round === 1 && asks?.length && !Array.isArray(q.findings)) await t.call('clear_texts', careful(asks));
    }
    for (const { uri } of (await t.client.listResources()).resources) t.got.push([uri, JSON.stringify(await t.client.readResource({ uri }))]);
    for (const [name, text] of t.got) clean(text, name);
    // (and an answer still says what was found, and where)
    for (const [name, text] of t.got) if (name === 'scan_security') assert.match(text, /SQL built from input \(db\.js:2\)/);
    if (ai) clean(m.seen.join('\n'), 'the model behind it');
  } finally { await t.close(); m.close(); gone(dir); }
});

test('what the calling agent clears counts for it alone, and never everything at once', { timeout: 600_000 }, async () => {
  const dir = project(), t = await tools(dir, false, '');
  try {
    const open = async () => JSON.parse((await t.call('review_change', { base: 'main' })).content[1].text).questions;
    // (the settings come first, and here there is one: a range over one text is that text)
    assert.ok(!(await t.call('clear_texts', careful(await open(), () => []))).isError);
    const questions = await open(), last = (x) => [...x.matchAll(/\[[?!]?(\d+): \d+\]/g)].length;
    const all = await t.call('clear_texts', { answers: questions.map((q) => ({ id: q.id, clear: `1-${last(q.text)}` })) });
    assert.ok(all.isError, `a range over everything is no reading: ${JSON.stringify(all).slice(0, 300)}\n${questions.map((q) => q.text).join('\n').slice(0, 6000)}`);
    const each = await t.call('clear_texts', careful(questions, () => []));
    assert.ok(!each.isError, JSON.stringify(each));
    const kept = path.join(dir, '.wrkr', 'readings');
    assert.equal(fs.existsSync(kept) ? fs.readdirSync(kept).length : 0, 0, 'nothing of it is written down');
    const other = keeper(); other.project(dir); await other.unseen('');
    assert.ok(!other.out({ path: 'db.js', content: FILES['db.js'] }).content.includes('shop'), 'and another reader does not know of it');
  } finally { await t.close(); gone(dir); }
});
