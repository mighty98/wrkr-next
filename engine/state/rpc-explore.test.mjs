// An app that talks Connect and gRPC-web, explored (a browser: run it under
// the heavy-job lock):
//   node --test engine/state/rpc-explore.test.mjs
// The app is the real clients (connect-web, protobuf-es, loaded unbundled
// through an import map) and protoc-gen-es code (fixtures/connect): its task
// list over Connect's binary codec, its count over Connect JSON, the task it
// features over gRPC-web. Each client rejects an answer in another codec, as
// Memos' did ("unsupported content type application/json").
// Without a contract every answer is the empty message: the page renders,
// with no data, and throws nothing. With the contract built from the app's
// code, each method's output message is declared, filled and encoded by the
// schema: the tasks, the branches on their enum and numbers, their dates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULES = fileURLToPath(new URL('../../node_modules/', import.meta.url));
const GENERATED = readFileSync(new URL('./fixtures/connect/tasks_pb.js', import.meta.url), 'utf8');
const IMPORTS = {
  '@bufbuild/protobuf': '/m/@bufbuild/protobuf/dist/esm/index.js',
  '@bufbuild/protobuf/codegenv2': '/m/@bufbuild/protobuf/dist/esm/codegenv2/index.js',
  '@bufbuild/protobuf/wire': '/m/@bufbuild/protobuf/dist/esm/wire/index.js',
  '@bufbuild/protobuf/wkt': '/m/@bufbuild/protobuf/dist/esm/wkt/index.js',
  '@connectrpc/connect': '/m/@connectrpc/connect/dist/esm/index.js',
  '@connectrpc/connect/protocol': '/m/@connectrpc/connect/dist/esm/protocol/index.js',
  '@connectrpc/connect/protocol-connect': '/m/@connectrpc/connect/dist/esm/protocol-connect/index.js',
  '@connectrpc/connect/protocol-grpc-web': '/m/@connectrpc/connect/dist/esm/protocol-grpc-web/index.js',
  '@connectrpc/connect-web': '/m/@connectrpc/connect-web/dist/esm/index.js',
};
const APP = `import { createClient } from '@connectrpc/connect';
import { createConnectTransport, createGrpcWebTransport } from '@connectrpc/connect-web';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { TaskService, Status } from './tasks_pb.js';
const baseUrl = location.origin + '/api';
const tasks = createClient(TaskService, createConnectTransport({ baseUrl, useBinaryFormat: true }));
const counts = createClient(TaskService, createConnectTransport({ baseUrl, useBinaryFormat: false }));
const featured = createClient(TaskService, createGrpcWebTransport({ baseUrl, useBinaryFormat: true }));
const main = document.createElement('main');
const [list, count, top] = await Promise.all([tasks.listTasks({ pageSize: 20 }), counts.listTasks({ pageSize: 1 }), featured.getTask({ name: 'tasks/top' })]);
main.innerHTML = '<h1>Tasks</h1>'
  + (top.title ? '<aside><h2>Featured</h2><p>' + top.title + (top.done ? ' (done)' : '') + '</p></aside>' : '')
  + '<p>' + count.totalSize + ' tasks</p>'
  + (list.tasks.length ? '<ul>' + list.tasks.map((t) => '<li>' + t.title
    + (t.priority >= 3 ? ' <strong>urgent</strong>' : '')
    + (t.status === Status.BLOCKED ? ' <em>blocked</em>' : t.status === Status.CLOSED ? ' <s>closed</s>' : '')
    + (t.dueTime ? ' <time>' + timestampDate(t.dueTime).toLocaleDateString('en') + '</time>' : '')
    + (t.labels.length ? ' <span>' + t.labels.map((l) => l.title).join(', ') + '</span>' : '') + '</li>').join('') + '</ul>' : '<p>No tasks</p>');
document.body.append(main);`;

async function run(contract) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const js = (body) => res.writeHead(200, { 'content-type': 'text/javascript' }).end(body);
    if (path === '/app.js') return js(APP);
    if (path === '/tasks_pb.js') return js(GENERATED);
    if (path.startsWith('/m/')) {
      const file = normalize(join(MODULES, path.slice(3)));
      if (!file.startsWith(normalize(MODULES))) return res.writeHead(404).end();
      try { return js(readFileSync(file)); } catch { return res.writeHead(404).end(); }
    }
    // (The real server is never there: every RPC is the engine's.)
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html lang="en"><head><title>t</title><script type="importmap">${JSON.stringify({ imports: IMPORTS })}</script></head><body><script type="module" src="/app.js"></script></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-rpc-'));
  const { explore } = await import('./explore.js');
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {}, contract });
    return JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
  } finally {
    server.close();
    if (process.env.KEEP) console.log(`  kept ${out}`); else rmSync(out, { recursive: true, force: true });
  }
}

const { buildContract, Contract } = await import('../contract/contract.mjs');
const repo = mkdtempSync(join(tmpdir(), 'wrkr-rpc-repo-'));
mkdirSync(join(repo, 'src'));
writeFileSync(join(repo, 'src/tasks_pb.js'), GENERATED);
writeFileSync(join(repo, 'src/app.js'), APP);
const contract = new Contract(await buildContract({ repo }));
rmSync(repo, { recursive: true, force: true });

const thrown = (r) => [...new Set(r.states.flatMap((s) => s.errors ?? []))];
const shown = (r) => r.states.map((s) => s.text ?? '').join('\n');

test('without a contract: each answer in its codec, the empty message; nothing throws', async () => {
  const r = await run(null);
  if (process.env.SHOW) for (const s of r.states) console.log(`  without: ${s.variant ?? 'base'} | ${(s.text ?? '').slice(0, 100)} ${s.errors?.join(' ') ?? ''}`);
  const base = r.states.find((s) => !s.variant);
  assert.match(base.text, /No tasks/);
  assert.deepEqual(thrown(r).filter((e) => /content type|HTTP \d|ConnectError/.test(e) && !/unauthenticated|permission|not_found|internal|invalid_argument|unknown/i.test(e)), [], 'no codec or framing error');
});

test('with the contract: the declared messages, filled; their branches rendered', async () => {
  const r = await run(contract);
  if (process.env.SHOW) for (const s of r.states) console.log(`  with: ${s.variant ?? 'base'} | ${(s.text ?? '').slice(0, 100)} ${s.errors?.join(' ') ?? ''}`);
  const typed = Object.entries(r.types).filter(([, t]) => t.evidence.startsWith('contract:'));
  assert.ok(typed.some(([k, t]) => k.endsWith('TaskService/ListTasks|') && /RPC response/.test(t.evidence)), 'the list typed as the method\'s output message');
  // (Both list calls ask one URL: told apart by their bodies once seen together, ListTasks #<body>.)
  const statuses = Object.entries(r.types).filter(([k]) => /ListTasks( #\w+)?\|tasks\[\]\.status$/.test(k));
  // (The first value is the body's; the others, its alternatives.)
  const first = (k) => r.endpoints[k.slice(0, k.indexOf('|'))]?.tasks?.[0]?.status;
  if (process.env.SHOW) for (const [k, t] of statuses) console.log(`  ${k}: ${t.type} ${JSON.stringify([first(k), ...(t.alternatives ?? [])])} (${t.evidence})`);
  assert.ok(statuses.length && statuses.every(([, t]) => t.type === 'number'));
  for (const [k, t] of statuses) assert.deepEqual([first(k), ...t.alternatives].sort(), [0, 1, 2, 3], `the enum's members are its variants (${k})`);
  for (const [what, re] of [['the featured task', /Featured/], ['a count', /\d+ tasks/], ['urgent', /urgent/], ['blocked', /blocked/], ['closed', /closed/], ['a due date', /\d+\/\d+\/\d{4}/], ['labels', /Lorem ipsum dolor \d+<?/]]) assert.match(shown(r), re, `a state shows ${what}`);
  assert.deepEqual(thrown(r).filter((e) => /content type|cannot decode|invalid wire|premature/i.test(e)), [], 'no codec or framing error');
});
