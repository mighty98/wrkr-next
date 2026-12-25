import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AcpAgent, extractJSON, schemaErrors } from '../src/model/acp.js';
import { ours } from '../../secrets/index.js';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-acp-agent.mjs');
const CLI = path.join(here, '..', 'bin', 'wrkr-review.js');
const fakeCmd = `"${process.execPath}" "${FAKE}"`;

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_AGENT', 'WRKR_AI']) delete env[k];
  env.WRKR_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-'));
  return { ...env, ...extra };
}

function run(args, env, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const BASE = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs)):\n        s += xs[i]\n    return s\n' };
const HEAD = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs) - 1):\n        s += xs[i]\n    return s\n' };

test('extractJSON finds JSON in prose, fences and bare text', () => {
  assert.deepEqual(extractJSON('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJSON('Here you go:\n```json\n{"a":2}\n```\nThanks'), { a: 2 });
  assert.deepEqual(extractJSON('Result: {"a":{"b":3}} done'), { a: { b: 3 } });
  assert.equal(extractJSON('no json here'), null);
});

test('schemaErrors names what is wrong', () => {
  const s = { type: 'object', required: ['x', 'y'], properties: { x: { type: 'integer' }, y: { type: 'string', enum: ['a', 'b'] } } };
  assert.deepEqual(schemaErrors({ x: 1, y: 'a' }, s), []);
  assert.ok(schemaErrors({ x: 'no' }, s).some((e) => e.includes('$.x should be integer')));
  assert.ok(schemaErrors({ x: 1 }, s).some((e) => e.includes('$.y is missing')));
  assert.ok(schemaErrors({ x: 1, y: 'c' }, s).some((e) => e.includes('one of')));
});

test('ACP client: edits and commands are refused, reads stay inside the repo', async () => {
  const repo = makeRepo(BASE, HEAD);
  const logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-perm.jsonl`);
  fs.rmSync(logf, { force: true });
  process.env.FAKE_MODE = 'perm'; process.env.FAKE_LOG = logf;
  const a = new AcpAgent({ id: 'fake', label: 'Fake agent', cmd: [process.execPath, FAKE], env: {} }, { cwd: repo, timeoutMs: 20000 });
  try {
    const r = await a.prompt(ours('Answer with exactly one JSON object. It must match this JSON Schema:\n{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}'));
    assert.deepEqual(JSON.parse(r.text), { ok: false });
  } finally { a.close(); delete process.env.FAKE_MODE; delete process.env.FAKE_LOG; }
  const lines = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const p = lines.find((l) => l.edit);
  assert.equal(p.edit.optionId, 'no', 'edit permission is rejected');
  assert.equal(p.read.optionId, 'yes', 'read permission is allowed');
  assert.equal(p.inside, true, 'a file inside the repo can be read');
  assert.match(p.outside, /inside the repository/, 'a file outside the repo cannot be read');
});

test('a picture goes to an agent that takes pictures, and is never left out without a word', async () => {
  const { callJSON, closeAgent, takesPictures, Ledger } = await import('../src/model/llm.js');
  const logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-pic.jsonl`), data = Buffer.concat([Buffer.from([255, 216, 255]), Buffer.from('not really a picture')]).toString('base64');
  const user = [{ type: 'text', text: ours('What is on it?') }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }];
  const call = () => callJSON({ ledger: new Ledger(), stage: 't', model: 'claude-haiku-5-5', system: ['s'], user, schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } });
  Object.assign(process.env, { WRKR_AGENT_CMD: fakeCmd, FAKE_LOG: logf });
  try {
    fs.rmSync(logf, { force: true }); process.env.FAKE_MODE = 'ok';
    assert.equal(await takesPictures(), false);
    await assert.rejects(call(), (e) => e.noPictures === true && /cannot be shown a picture/.test(e.message));
    assert.ok(!fs.readFileSync(logf, 'utf8').includes('"prompt"'), 'nothing was asked without it');
    closeAgent(); process.env.FAKE_MODE = 'pictures';
    assert.equal(await takesPictures(), true);
    assert.deepEqual((await call()).json, { ok: false });
    const told = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.prompt);
    assert.deepEqual(told.pictures, [{ type: 'image', mimeType: 'image/jpeg', data }]);
    assert.match(told.prompt, /What is on it\?\n\n\[picture 1\]/);
  } finally { closeAgent(); for (const k of ['WRKR_AGENT_CMD', 'FAKE_LOG', 'FAKE_MODE']) delete process.env[k]; }
});

test('an address of one\'s own that refuses a question with a picture is quoted, not explained', async () => {
  const { callJSON, Ledger } = await import('../src/model/llm.js'), http = await import('node:http');
  const server = http.createServer((q, a) => { q.resume(); q.on('end', () => { a.writeHead(400, { 'content-type': 'application/json' }); a.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'the text is too long' } })); }); });
  await new Promise((go) => server.listen(0, '127.0.0.1', go));
  const kept = Object.fromEntries(['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY'].map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'none' });
  try {
    const user = [{ type: 'text', text: ours('What is on it?') }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'eA==' } }];
    await assert.rejects(callJSON({ ledger: new Ledger(), stage: 't', model: 'claude-haiku-5-5', system: ['s'], user, schema: { type: 'object' } }), /at your own address refused a question with a picture: .*the text is too long/);
  } finally { server.close(); server.closeAllConnections(); for (const [k, v] of Object.entries(kept)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

test('review --agent runs the AI on the agent: findings, $0 cost, "paid by your plan"', () => {
  const repo = makeRepo(BASE, HEAD);
  const logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-ok.jsonl`);
  fs.rmSync(logf, { force: true });
  const env = cleanEnv({ WRKR_AGENT_CMD: fakeCmd, FAKE_MODE: 'ok', FAKE_FILE: 'a.py', FAKE_LINE: '3', FAKE_LOG: logf });
  const r = run(['--base', 'main', '--legacy-json'], env, repo);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.mode, 'llm');
  assert.equal(j.ai.mode, 'agent');
  assert.ok(j.findings.some((f) => f.file === 'a.py' && f.line === 3 && /Off-by-one/.test(f.title)), JSON.stringify(j.findings));
  assert.equal(j.cost.total_usd, 0);
  assert.ok(j.cost.calls.length >= 1 && j.cost.calls.every((c) => c.paid_by === 'your plan'));
  const log = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.some((l) => l.cwd && path.resolve(l.cwd) === fs.realpathSync(repo) || l.cwd && path.resolve(l.cwd).toLowerCase() === path.resolve(repo).toLowerCase()), 'the agent session runs in the repo');
  assert.ok(log.some((l) => l.prompt && l.prompt.includes('range(len(xs) - 1)')), 'the agent sees the change');
  const text = run(['--base', 'main'], env, repo);
  assert.match(text.err, /AI: Your agent on this computer \(your own plan pays; no API key\)/);
  assert.match(text.out, /AI: .*no API key/);
});

test('a bad answer gets one retry that names the problem', () => {
  const repo = makeRepo(BASE, HEAD);
  const logf = path.join(os.tmpdir(), `fake-acp-${process.pid}-bad.jsonl`);
  fs.rmSync(logf, { force: true });
  const env = cleanEnv({ WRKR_AGENT_CMD: fakeCmd, FAKE_MODE: 'bad-once', FAKE_FILE: 'a.py', FAKE_LINE: '3', FAKE_LOG: logf });
  const r = run(['--base', 'main', '--legacy-json'], env, repo);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.ok(j.findings.some((f) => f.file === 'a.py'));
  assert.ok(j.cost.calls.some((c) => /not JSON/.test(c.problem || '')));
  const prompts = fs.readFileSync(logf, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.prompt);
  assert.ok(prompts.some((p) => p.prompt.includes('could not be used')), 'retry explains what was wrong');
});

test('an agent that is not signed in gives one plain instruction, not a stack trace', () => {
  const repo = makeRepo(BASE, HEAD);
  const env = cleanEnv({ WRKR_AGENT_CMD: fakeCmd, FAKE_MODE: 'auth' });
  const r = run(['--base', 'main'], env, repo);
  assert.equal(r.code, 2);
  assert.match(r.err, /not signed in: sign in to it the usual way, then try again/);
  assert.doesNotMatch(r.err, /at .*\.js:\d+/);
});

test('MCP-style: with no AI at all, the context pack tells the calling agent to do the review', async () => {
  const { contextOnly } = await import('../src/core/agent.js');
  const repo = makeRepo(BASE, HEAD);
  const pack = await contextOnly({ repo, base: 'main' });
  assert.equal(pack.schema, 'wrkr.context/v1');
  assert.ok(pack.prompt.includes('range(len(xs) - 1)'));
  assert.ok(pack.output_schema.properties.suspicions);
  void execFileSync;
});
