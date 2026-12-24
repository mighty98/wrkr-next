#!/usr/bin/env node
// A fake ACP agent for tests: answers initialize with one agent-managed sign-in method, and
// authenticate by writing "authenticate <methodId>" to FAKE_ACP_LOG. Nothing else.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (s) => { if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `${s}\n`); };
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  log(`${m.method}${m.params?.methodId ? ` ${m.params.methodId}` : ''}`);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'fake-login', name: 'Log in with Fake', description: 'opens a browser' }] } });
  else if (m.method === 'authenticate') send({ id: m.id, result: {} });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } });
  else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'not here' } });
});
