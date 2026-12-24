// RPC answers (rpc.js), decoded by the real clients, with no browser:
//   node --test engine/state/rpc.test.mjs
// Connect's binary and JSON codecs and gRPC-web, each client's own fetch
// answered by the engine as its route handler answers the browser's: the
// message the world holds, in the codec and framing asked for, encoded by
// the schema the app's code embeds (fixtures/connect/tasks_pb.js, in
// protoc-gen-es form); errors as each protocol's codes. Then the contract
// built from that code declares each method's output message, and a body
// filled from it is what the client decodes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, ConnectError, Code } from '@connectrpc/connect';
import { createConnectTransport, createGrpcWebTransport } from '@connectrpc/connect-web';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { rpcCodec, rpcAnswer, setRpcSchemas, descriptorsIn, rpcMethod } from './rpc.js';
import { TaskService, Status } from './fixtures/connect/tasks_pb.js';

const GENERATED = readFileSync(new URL('./fixtures/connect/tasks_pb.js', import.meta.url), 'utf8');
const BASE = 'http://127.0.0.1:9/api';
const DATE = '2026-01-16T10:30:00.000Z';
// A task as a world holds it: proto JSON, with an engine unknown and a field the schema doesn't have.
const TASK = { name: 'tasks/1', title: 'Lorem ipsum dolor 1', status: 3, priority: 4, dueTime: DATE, labels: [{ title: 'Lorem ipsum dolor 2' }], meta: { key: 'value' }, user: 'u1', team: 't1', done: true, views: 7, blob: '', extra: { __wrkrp: 1 } };

// The engine as each client's server: its request as the route handler sees one.
let world = {};
let status = null;
const asked = [];
const fetch = async (url, init = {}) => {
  const headers = Object.fromEntries([...new Headers(init.headers)].map(([k, v]) => [k.toLowerCase(), v]));
  const req = { method: () => init.method ?? 'GET', url: () => String(url), headers: () => headers };
  const codec = rpcCodec(req);
  assert.ok(codec, `an RPC request: ${headers['content-type']}`);
  asked.push(codec);
  const path = new URL(String(url)).pathname;
  const a = rpcAnswer(codec, String(url), world[path.split('/').pop()] ?? { __wrkrp: 1 }, status);
  return new Response(a.body, { status: a.status, headers: { 'content-type': a.contentType, ...a.headers } });
};
const transports = {
  'Connect (binary)': createConnectTransport({ baseUrl: BASE, useBinaryFormat: true, fetch }),
  'Connect (JSON)': createConnectTransport({ baseUrl: BASE, useBinaryFormat: false, fetch }),
  'gRPC-web (binary)': createGrpcWebTransport({ baseUrl: BASE, useBinaryFormat: true, fetch }),
  'gRPC-web (JSON)': createGrpcWebTransport({ baseUrl: BASE, useBinaryFormat: false, fetch }),
};

test('the descriptors embedded in generated code are found, in a bundle\'s form too', () => {
  const [b64] = descriptorsIn(GENERATED);
  assert.ok(b64);
  assert.deepEqual(descriptorsIn(`var Fo=y(\`${b64}\`,[A]),x="Cnot a descriptor at all, only base64ish text"`), [b64]);
  setRpcSchemas(descriptorsIn(GENERATED));
  assert.equal(rpcMethod(`${BASE}/fixture.tasks.v1.TaskService/GetTask`)?.output.typeName, 'fixture.tasks.v1.Task');
  assert.equal(rpcMethod(`${BASE}/fixture.tasks.v1.TaskService/Nope`), null);
});

for (const [name, transport] of Object.entries(transports)) {
  test(`${name}: the world's message, decoded by the client`, async () => {
    setRpcSchemas(descriptorsIn(GENERATED));
    world = { GetTask: TASK, WatchTasks: TASK, ListTasks: { tasks: [TASK, { ...TASK, status: 1, priority: 'zq12x' }], totalSize: 2 } };
    status = null;
    const client = createClient(TaskService, transport);
    const t = await client.getTask({ name: 'tasks/1' });
    assert.equal(t.title, 'Lorem ipsum dolor 1');
    assert.equal(t.status, Status.BLOCKED);
    assert.equal(t.priority, 4);
    assert.equal(timestampDate(t.dueTime).toISOString(), DATE);
    assert.deepEqual(t.labels.map((l) => l.title), ['Lorem ipsum dolor 2']);
    assert.deepEqual(t.meta, { key: 'value' });
    assert.deepEqual(t.owner, { case: 'user', value: 'u1' }, 'one member of a oneof: the first the world holds');
    assert.equal(t.done, true);
    assert.equal(t.views, 7n);
    const list = await client.listTasks({ pageSize: 10 });
    assert.equal(list.totalSize, 2);
    assert.deepEqual(list.tasks.map((x) => [x.status, x.priority]), [[Status.BLOCKED, 4], [Status.OPEN, 0]], 'a marker of another kind is left out, as an absent field');
    // (A server stream: the world's message, then its end.)
    const streamed = [];
    for await (const x of client.watchTasks({})) streamed.push(x.title);
    assert.deepEqual(streamed, ['Lorem ipsum dolor 1']);
  });

  test(`${name}: an unknown is the empty message; an error status, the protocol's code`, async () => {
    setRpcSchemas(descriptorsIn(GENERATED));
    world = {};
    status = null;
    const client = createClient(TaskService, transport);
    const t = await client.getTask({});
    assert.equal(t.title, '');
    assert.equal(t.labels.length, 0);
    for (const [s, code] of [[401, Code.Unauthenticated], [403, Code.PermissionDenied], [404, Code.NotFound], [500, Code.Internal]]) {
      status = s;
      await assert.rejects(client.getTask({}), (e) => e instanceof ConnectError && e.code === code, `${s}`);
    }
    status = null;
  });
}

test('without a schema a binary answer is the empty message; a JSON one, the world JSON as it is', async () => {
  setRpcSchemas([]);
  world = { GetTask: { title: 'Lorem ipsum dolor 1', extra: { __wrkrp: 1 } } };
  for (const transport of Object.values(transports)) {
    const t = await createClient(TaskService, transport).getTask({});
    assert.equal(t.title, transport === transports['Connect (JSON)'] || transport === transports['gRPC-web (JSON)'] ? 'Lorem ipsum dolor 1' : '');
  }
});

test('which requests are RPCs: by content type, not any JSON POST; Connect GET by its query', () => {
  const req = (method, url, headers) => ({ method: () => method, url: () => url, headers: () => headers });
  assert.equal(rpcCodec(req('POST', `${BASE}/x`, { 'content-type': 'application/json' })), null);
  assert.equal(rpcCodec(req('POST', `${BASE}/x`, { 'content-type': 'application/json', 'connect-protocol-version': '1' })).binary, false);
  assert.equal(rpcCodec(req('POST', `${BASE}/x`, { 'content-type': 'application/grpc-web-text' })).text, true);
  assert.equal(rpcCodec(req('GET', `${BASE}/x?connect=v1&encoding=proto&message=`, {})).binary, true);
  assert.equal(rpcCodec(req('GET', `${BASE}/x?page=1`, {})), null);
  assert.deepEqual(asked.map((c) => `${c.protocol}${c.stream ? ' stream' : ''} ${c.binary ? 'binary' : 'json'}`).filter((x, i, a) => a.indexOf(x) === i).sort(),
    ['connect binary', 'connect json', 'connect stream binary', 'connect stream json', 'grpc-web binary', 'grpc-web json']);
});

test('the contract built from the code declares each method\'s output message; a body filled from it decodes', async () => {
  const { buildContract, Contract } = await import('../contract/contract.mjs');
  const repo = mkdtempSync(join(tmpdir(), 'wrkr-rpc-repo-'));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/tasks_pb.js'), GENERATED);
  const c = new Contract(await buildContract({ repo }));
  rmSync(repo, { recursive: true, force: true });
  assert.deepEqual(c.endpoints.filter((e) => e.rpc).map((e) => e.path).sort(), ['/fixture.tasks.v1.TaskService/GetTask', '/fixture.tasks.v1.TaskService/ListTasks', '/fixture.tasks.v1.TaskService/WatchTasks']);
  const tree = c.response('POST 127.0.0.1:9/api/fixture.tasks.v1.TaskService/ListTasks');
  const task = tree.fields.tasks.of.fields;
  assert.equal(tree.fields.totalSize.d.type, 'number');
  assert.deepEqual([task.status.d.value, ...task.status.d.alternatives], [1, 2, 3, 0], 'an enum\'s members, unspecified last');
  assert.equal(task.dueTime.d.type, 'date');
  assert.equal(task.done.d.type, 'boolean');
  assert.equal(task.labels.of.fields.title.d.type, 'string');
  assert.deepEqual(Object.keys(task.meta.fields), ['key']);
  // (Filled as explore's fillTree fills it: a leaf its first value, text neutral text.)
  const fill = (n) => (n.kind === 'object' ? Object.fromEntries(Object.entries(n.fields).map(([k, x]) => [k, fill(x)])) : n.kind === 'list' ? [fill(n.of)] : n.kind === 'leaf' ? (n.d.type === 'string' ? 'Lorem ipsum dolor 1' : n.d.value) : { __wrkrp: 1 });
  setRpcSchemas(c.protos);
  world = { ListTasks: fill(tree) };
  status = null;
  const list = await createClient(TaskService, transports['Connect (binary)']).listTasks({});
  assert.equal(list.tasks.length, 1);
  assert.equal(list.tasks[0].status, Status.OPEN);
  assert.equal(list.tasks[0].title, 'Lorem ipsum dolor 1');
  assert.ok(timestampDate(list.tasks[0].dueTime).getTime() > 0);
  assert.equal(list.tasks[0].labels[0].title, 'Lorem ipsum dolor 1');
});
