import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentStatus, signIn, listAgents, registryLaunch } from '../src/model/agents.js';
import { serveLocalApi } from '../src/surface/local-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-acp-agent.mjs');
const fakeEntry = (id = 'fake') => ({ id, label: 'Fake agent', installed: true, where: FAKE, source: 'registry', launch: { bin: process.execPath, args: [FAKE], env: {} } });

before(() => { process.env.WRKR_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-agents-')); process.env.WRKR_NO_REGISTRY = '1'; });

function fresh(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-signin-'));
  process.env.FAKE_MODE = mode;
  process.env.FAKE_SIGNED = path.join(dir, 'signed');
  process.env.FAKE_LOG = path.join(dir, 'log.jsonl');
  return { signed: process.env.FAKE_SIGNED, log: () => fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

test('Sign in through ACP authenticate: Sign in needed → the agent signs itself in → Ready', async () => {
  const f = fresh('signin-acp');
  const before = await agentStatus(fakeEntry(), { timeoutMs: 20000 });
  assert.equal(before.status, 'signin', JSON.stringify(before));
  const steps = [];
  const r = await signIn(fakeEntry(), { pollMs: 100, timeoutMs: 20000, onStep: (s) => steps.push(s), runner: () => { throw new Error('no terminal needed'); } });
  assert.equal(r.status, 'ready', JSON.stringify(r));
  assert.equal(r.how, 'acp:fake-login');
  assert.ok(f.log().some((l) => l.authenticate === 'fake-login'), 'authenticate was called with the advertised method');
  assert.ok(f.log().some((l) => l.init?.auth?.terminal === true), 'we advertise terminal auth support');
  assert.ok(steps.some((s) => /Opening Fake agent's sign-in/.test(s)));
});

test('Sign in through a terminal auth method: its args are run for the person, then Ready', async () => {
  fresh('signin-terminal');
  assert.equal((await agentStatus(fakeEntry(), { timeoutMs: 20000 })).status, 'signin');
  const ran = [];
  const runner = (cmd) => { ran.push(cmd); spawnSync(cmd[0], cmd.slice(1), { env: process.env }); return Promise.resolve({ code: 0 }); };
  const r = await signIn(fakeEntry(), { pollMs: 100, timeoutMs: 20000, runner });
  assert.equal(r.status, 'ready', JSON.stringify(r));
  assert.equal(r.how, 'acp-terminal:fake-terminal');
  assert.deepEqual(ran[0], [process.execPath, FAKE, '--login']);
});

test('Copilot-style _meta terminal-auth runs its own command, never `authenticate`', async () => {
  const f = fresh('signin-meta');
  const ran = [];
  const runner = (cmd) => { ran.push(cmd); spawnSync(cmd[0], cmd.slice(1), { env: process.env }); return Promise.resolve({ code: 0 }); };
  const r = await signIn(fakeEntry(), { pollMs: 100, timeoutMs: 20000, runner });
  assert.equal(r.status, 'ready', JSON.stringify(r));
  assert.equal(r.how, 'acp-terminal:fake-meta');
  assert.deepEqual(ran[0], [process.execPath, FAKE, '--login']);
  assert.ok(!f.log().some((l) => l.authenticate), 'authenticate is not called for a terminal method');
});

test('A policy block only shows when the agent answers; it is remembered until the next check', async () => {
  fresh('policy'); delete process.env.FAKE_SIGNED;
  const quick = await agentStatus(fakeEntry('pol'), { timeoutMs: 20000 });
  assert.equal(quick.status, 'ready');
  const deep = await agentStatus(fakeEntry('pol'), { deep: true, timeoutMs: 20000 });
  assert.equal(deep.status, 'blocked');
  assert.match(deep.reason, /organization policy/);
  const again = await agentStatus(fakeEntry('pol'), { timeoutMs: 20000 });
  assert.equal(again.status, 'blocked', 'the quick check keeps the last policy result');
});

test('Not installed says how to install; registry agents are found when their program is on PATH', async () => {
  const s = await agentStatus({ id: 'codex', label: 'Codex', installed: false, source: 'known' });
  assert.equal(s.status, 'missing');
  assert.match(s.reason, /npm i -g @openai\/codex/);
  assert.deepEqual(registryLaunch({ distribution: { npx: { package: '@acme/zz-agent@1.2.3', args: ['--acp'] } } }), { bin: 'zz-agent', args: ['--acp'], npx: '@acme/zz-agent@1.2.3', env: {} });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'zzbin-'));
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'zz-agent.cmd' : 'zz-agent'), process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${old}`;
  try {
    const list = await listAgents({ registry: [{ id: 'zz', name: 'ZZ Agent', distribution: { npx: { package: '@acme/zz-agent@1.2.3', args: ['--acp'] } } }, { id: 'nothere', name: 'Not here', distribution: { npx: { package: 'surely-not-installed-agent@1.0.0' } } }] });
    const zz = list.find((e) => e.id === 'zz');
    assert.ok(zz?.installed, JSON.stringify(list));
    assert.deepEqual(zz.launch.args, ['--acp']);
    assert.ok(!list.some((e) => e.id === 'nothere'), 'registry agents that are not installed are not listed');
    for (const id of ['claude', 'codex', 'gemini', 'copilot', 'opencode']) assert.ok(list.some((e) => e.id === id), `${id} is always listed`);
  } finally { process.env.PATH = old; }
});

function req(port, method, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ code: res.statusCode, body: b ? JSON.parse(b) : null })); });
    r.on('error', reject); r.end();
  });
}

test('local API: loopback + header only; list, Sign in, poll until Ready', async () => {
  let signedIn = false;
  const entry = { id: 'fake', label: 'Fake agent', installed: true, source: 'registry' };
  const deps = {
    listAgents: async () => [entry],
    allStatuses: async () => [{ id: 'fake', label: 'Fake agent', status: signedIn ? 'ready' : 'signin', reason: 'x' }],
    agentStatus: async () => ({ id: 'fake', status: signedIn ? 'ready' : 'signin' }),
    signIn: async (e, { onStep }) => { onStep('Opening…'); await new Promise((r) => setTimeout(r, 150)); signedIn = true; return { id: e.id, status: 'ready', how: 'acp:x' }; },
  };
  const server = await serveLocalApi({ port: 0, deps });
  const port = server.address().port;
  try {
    assert.equal((await req(port, 'GET', '/local/agents')).code, 403, 'no header, no answer');
    assert.equal((await req(port, 'GET', '/local/agents', { 'x-wrkr-local': '1', host: 'evil.example' })).code, 403, 'non-loopback Host is refused');
    const list = await req(port, 'GET', '/local/agents', { 'x-wrkr-local': '1' });
    assert.equal(list.code, 200);
    assert.equal(list.body.agents[0].status, 'signin');
    assert.equal((await req(port, 'POST', '/local/agents/fake/signin', { 'x-wrkr-local': '1' })).code, 202);
    const during = await req(port, 'GET', '/local/agents/fake', { 'x-wrkr-local': '1' });
    assert.equal(during.body.status, 'signing-in');
    await new Promise((r) => setTimeout(r, 300));
    const after = await req(port, 'GET', '/local/agents/fake', { 'x-wrkr-local': '1' });
    assert.equal(after.body.status, 'ready');
    assert.equal((await req(port, 'POST', '/local/agents/nope/signin', { 'x-wrkr-local': '1' })).code, 404);
  } finally { server.close(); }
});

test('claudeSignedIn: a real sign-in is signed in; a key alone (authMethod api_key) is not; junk is unknown', async () => {
  const { claudeSignedIn } = await import('../src/model/agents.js');
  assert.equal(claudeSignedIn(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })), true);
  assert.equal(claudeSignedIn('noise before ' + JSON.stringify({ loggedIn: true })), true);
  assert.equal(claudeSignedIn(JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' })), false);
  assert.equal(claudeSignedIn(JSON.stringify({ loggedIn: false, authMethod: 'none' })), false);
  assert.equal(claudeSignedIn('command not found'), null);
});
