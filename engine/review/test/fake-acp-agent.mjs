#!/usr/bin/env node
// A tiny ACP agent for tests. Speaks JSON-RPC over stdio like Claude Code's or
// Gemini's ACP mode. Behaviour by FAKE_MODE:
//   ok        answer every prompt with valid JSON (one finding on FAKE_FILE:FAKE_LINE when asked for findings)
//   bad-once  first answer is prose, then valid JSON (tests the retry)
//   auth      every prompt fails with "Authentication required"
//   perm      before answering, ask permission to edit a file and to read one; log the outcomes
//   signin-acp       offers an agent-managed auth method; `authenticate` signs in
//   signin-terminal  offers a terminal auth method; running this file with --login signs in
//   pictures         says that it takes pictures
//   policy           answers every prompt with an organization-policy refusal
// With FAKE_SIGNED=<file>, session/new needs that file to exist (the agent's own sign-in).
// Every prompt and permission outcome is appended to FAKE_LOG as JSON lines.
import fs from 'node:fs';

const SIGNED = process.env.FAKE_SIGNED;
if (process.argv.includes('--login')) { fs.writeFileSync(SIGNED, 'yes'); process.exit(0); }
const mode = process.env.FAKE_MODE || 'ok';
const log = (o) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n'); };
let n = 0; let answered = 0; const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const ask = (method, params) => new Promise((resolve) => { const id = `a${++n}`; waiting.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });

function sample(s) {
  if (!s) return null;
  if (s.anyOf) return sample(s.anyOf.find((x) => x.type !== 'null') || s.anyOf[0]);
  if (s.enum) return s.enum[0];
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : s.type;
  if (t === 'object') { const o = {}; for (const k of s.required || []) o[k] = sample(s.properties?.[k]); return o; }
  if (t === 'array') return [];
  if (t === 'string') return 'ok';
  if (t === 'integer' || t === 'number') return 1;
  if (t === 'boolean') return false;
  return null;
}

function answerFor(prompt) {
  const m = prompt.match(/It must match this JSON Schema:\n(\{.*\})/);
  const schema = m ? JSON.parse(m[1]) : { type: 'object' };
  const out = sample(schema);
  const at = `${process.env.FAKE_FILE}:${process.env.FAKE_LINE || 1}`;
  // a reader of one part: one suspicion, when a file is named
  if (schema.properties?.suspicions && schema.properties.units && process.env.FAKE_FILE) {
    out.suspicions = [{ file: process.env.FAKE_FILE, line: Number(process.env.FAKE_LINE || 1), wrong: 'The loop stops one item early.', test: { start: '', do: 'total([1, 2, 3])', must: 'it gives 6', gets: '3' }, look_up: '' }];
    out.units = [{ name: 'total', promise: 'Adds up a list.', counts_on: [], cases: [{ when: 'three items', ought: 'all three count', now: 'the last is left out', was: 'all three', fits: false, line: 3 }], words: [] }];
  }
  // which findings are one: those at the same place
  if (schema.properties?.groups) { const at = new Map(); for (const m of prompt.matchAll(/^(\d+)\. (\S+:\d+) /gm)) at.set(m[2], [...(at.get(m[2]) || []), Number(m[1])]); out.groups = [...at.values()].filter((g) => g.length > 1); }
  // the reader who settles: every suspicion happens and breaks something, unless FAKE_VERDICT says otherwise
  if (schema.properties?.settled) {
    const v = process.env.FAKE_VERDICT, list = prompt.split('# THE SUSPICIONS')[1].split('# WHAT THE READERS SAW')[0];
    out.settled = [...list.matchAll(/^(\d+)\. \S+:\d+ /gm)].map((m) => ({ n: Number(m[1]), walk: [`${at} stops before the end`], happens: v === 'no' ? 'no' : 'yes', needs: [], beyond: '', words: '', stopped_by: v === 'no' ? { file: 'a.py', line: 5, code: 'return s' } : null, before: 'new', way: 'total() is called by every order', reached: 'ordinary', meant: 'no', who: 'whoever adds up a list', when: 'on every call', change: 'Loop to the end of the list.', kind: { less: 'less', noise: 'noise' }[v] ?? 'breaks', severity: 'high', same_as: null, title: 'Off-by-one in the loop', why: 'The loop stops one item early.', run: null, untested: 'Not JavaScript.' }));
  }
  // whether an earlier reason holds: for the findings FAKE_HOLDS numbers, the reason of the first case
  if (schema.properties?.findings?.items?.properties?.holds) out.findings = [...prompt.split('\n# FOUND TODAY\n')[1].matchAll(/^ "n": (\d+),$/gm)].map((m) => ({ n: Number(m[1]), case: JSON.parse(process.env.FAKE_CASE || '1'), holds: (process.env.FAKE_HOLDS || '').split(',').includes(m[1]), because: 'The same guard stands above it.', shown_by: JSON.parse(process.env.FAKE_SHOWN || '{"path":"a.py","line":3,"text":"for i in range(len(xs) - 1):"}') }));
  if (process.env.FAKE_TWICE && out.findings) out.findings.push({ ...out.findings[0], holds: !out.findings[0].holds });
  if (schema.properties?.text) out.text = 'Plain explanation from the fake agent.';
  return JSON.stringify(out);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && !m.method) { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m); continue; }
    handle(m).catch((e) => send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e) } }));
  }
});

async function handle(m) {
  if (m.method === 'initialize') {
    const authMethods = mode === 'signin-acp' ? [{ id: 'fake-login', name: 'Log in with Fake', description: 'Opens the browser' }]
      : mode === 'signin-terminal' ? [{ id: 'fake-terminal', name: 'Log in in a terminal', type: 'terminal', args: ['--login'] }]
      // Copilot CLI's shape: no type, the command in _meta["terminal-auth"]
      : mode === 'signin-meta' ? [{ id: 'fake-meta', name: 'Log in with Fake CLI', _meta: { 'terminal-auth': { command: process.execPath, args: [process.argv[1], '--login'], label: 'Fake Login' } } }] : [];
    log({ init: m.params.clientCapabilities });
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: mode === 'pictures' } }, authMethods } });
  }
  if (m.method === 'authenticate') {
    log({ authenticate: m.params.methodId });
    if (SIGNED) fs.writeFileSync(SIGNED, 'yes'); // the agent keeps its own sign-in; the client never sees it
    return send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (m.method === 'session/new') {
    if (SIGNED && !fs.existsSync(SIGNED)) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    log({ cwd: m.params.cwd, startedIn: process.cwd(), options: m.params._meta?.claudeCode?.options });
    // FAKE_MODES: like Claude Code's adapter, which may start in the mode the user's settings name
    const modes = process.env.FAKE_MODES ? { modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Manual' }] } } : {};
    return send({ jsonrpc: '2.0', id: m.id, result: { sessionId: `s${++n}`, ...modes } });
  }
  if (m.method === 'session/set_mode') { log({ mode: m.params.modeId }); return send({ jsonrpc: '2.0', id: m.id, result: {} }); }
  if (m.method === 'session/prompt') {
    const text = m.params.prompt.map((p) => p.text ?? '').join(''), pictures = m.params.prompt.filter((p) => p.type === 'image');
    log({ prompt: text.slice(0, 200000), ...(pictures.length ? { pictures } : {}) });
    if (mode === 'auth') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } });
    if (mode === 'perm') {
      const edit = await ask('session/request_permission', { sessionId: m.params.sessionId, toolCall: { toolCallId: 't1', title: 'Edit a.py', kind: 'edit' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
      for (const toolCall of JSON.parse(process.env.FAKE_ASK ?? '[]')) log({ asked: toolCall, answer: (await ask('session/request_permission', { sessionId: m.params.sessionId, toolCall: { toolCallId: 't0', ...toolCall }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] })).result.outcome.optionId });
      const read = await ask('session/request_permission', { sessionId: m.params.sessionId, toolCall: { toolCallId: 't2', title: 'Read a.py', kind: 'read', locations: [{ path: 'a.py' }] }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
      const inside = await ask('fs/read_text_file', { sessionId: m.params.sessionId, path: 'a.py' });
      const outside = await ask('fs/read_text_file', { sessionId: m.params.sessionId, path: '../../../../etc/passwd' });
      for (const path of (process.env.FAKE_READ ?? '').split('|').filter(Boolean)) log({ asked: path, got: (await ask('fs/read_text_file', { sessionId: m.params.sessionId, path })).result?.content ?? null });
      log({ edit: edit.result?.outcome, read: read.result?.outcome, inside: !!inside.result, outside: outside.error?.message || 'allowed' });
    }
    const body = mode === 'policy' ? 'Error: You are not authorized to use this feature, it requires an enterprise or organization policy to be enabled.'
      : /exactly the word OK/.test(text) ? 'OK'
      : mode === 'bad-once' && answered++ === 0 ? 'Sure! Here is my review in prose.' : answerFor(text);
    // stream it in two chunks, like a real agent
    const half = Math.floor(body.length / 2);
    for (const part of [body.slice(0, half), body.slice(half)]) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } } } });
    return send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
  send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `no ${m.method}` } });
}
