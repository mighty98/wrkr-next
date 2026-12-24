import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { EmulatorCatalog } from '../src/core/emulator-catalog.mjs';
import { stockCandidate } from './fixtures/on-demand-service-model.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

async function catalog(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pw-model-'));
  const c = new EmulatorCatalog({ directory }); c.testInstances = [];
  t.after(async () => {
    const cleanup = await Promise.allSettled(c.testInstances.map(instance => instance.close()));
    await rm(directory, { recursive: true, force: true });
    for (const result of cleanup) assert.equal(result.status, 'fulfilled', result.reason?.message);
  });
  return c;
}
async function request(instance, path, body) {
  const response = await fetch(instance.endpoints.warehouse + path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('empty catalogue creates, validates and saves; reopening reuses definition with fresh independent state', { skip: WIN_SKIP }, async t => {
  const first = await catalog(t);
  assert.deepEqual(await readdir(join(first.directory, 'models')), []);
  const result = await first.ensure(stockCandidate());
  assert.equal(result.admitted, true); assert.equal(result.reused, false);
  assert.equal(result.model.validation.coverage.complete, true);
  assert.equal(result.model.validation.listenersClosed, true);
  const second = new EmulatorCatalog({ directory: first.directory });
  const reused = await second.ensure(stockCandidate());
  assert.equal(reused.reused, true); assert.equal(reused.model.modelId, result.model.modelId);
  assert.equal((await readdir(join(first.directory, 'attempts'))).length, 1);
  const a = await first.instantiate(result.model.modelId); first.testInstances.push(a);
  const b = await second.instantiate(result.model.modelId); first.testInstances.push(b);
  assert.notEqual(a.instanceId, b.instanceId); assert.notEqual(a.endpoints.warehouse, b.endpoints.warehouse);
  // Validator ended at 9. Neither instance may inherit that mutable state or its passing coverage.
  assert.equal((await request(a, '/stock/one')).body.count, 2);
  assert.equal(a.world.coverage().complete, false);
  assert.equal((await request(a, '/stock/one', { count: 40 })).body.count, 40);
  assert.equal((await request(b, '/stock/one')).body.count, 2);
  assert.equal(a.world.coverage().complete, true);
  assert.equal((await request(a, '/new-operation')).status, 501);
  assert.equal(a.world.coverage().complete, false);
  assert.equal(a.world.coverage().unknownCount, 1);
  assert.equal(b.world.coverage().unknownCount, 0);
  assert.equal(second.get(result.model.modelId).validation.coverage.complete, true);
  assert.equal((await stat(join(first.directory, 'models', result.model.modelId.slice(7) + '.json'))).mode & 0o777, 0o600);
});

test('missing semantics and unsupported sources cannot enter catalogue or allocate a validator', async t => {
  const c = await catalog(t), candidate = stockCandidate();
  delete candidate.source.input.stateBindings.changeStock;
  const missing = await c.ensure(candidate);
  assert.equal(missing.admitted, false); assert(missing.gaps.some(g => g.code === 'behavior-missing'));
  assert.deepEqual(await readdir(join(c.directory, 'models')), []);
  assert.deepEqual(await readdir(join(c.directory, 'attempts')), []);
  await assert.rejects(c.ensure({ source: { kind: 'arbitrary-code', input: 'process.exit()' }, checks: [] }), /Unsupported/);
});

test('independent state checks reject a response-correct model that writes the wrong value', async t => {
  const c = await catalog(t), candidate = stockCandidate();
  const operation = candidate.source.input.stateBindings.changeStock;
  operation.effects[0].value = { count: 99 };
  operation.response.body = { $ref: '/body' };
  const bad = await c.ensure(candidate);
  assert.equal(bad.admitted, false);
  assert.deepEqual(bad.gaps, [{ code: 'check-failed', checkId: 'write-readback' }]);
  assert.equal(bad.validation.results[1].bodyMatches, true);
  assert.equal(bad.validation.results[1].stateMatches, false);
  assert.equal(bad.validation.listenersClosed, true);
  assert.deepEqual(await readdir(join(c.directory, 'models')), []);
  const attempt = JSON.parse(await readFile(join(c.directory, 'attempts', bad.attemptId, 'intent.json')));
  assert.equal(attempt.status, 'rejected');
  assert.equal((await c.ensure(stockCandidate())).admitted, true);
});

test('all selected operations must execute successfully before admission', async t => {
  const c = await catalog(t), candidate = stockCandidate();
  candidate.checks = [candidate.checks[0]];
  candidate.checks[0].expect.entities = candidate.source.input.seed;
  const result = await c.ensure(candidate);
  assert.equal(result.admitted, false);
  assert(result.gaps.some(g => g.code === 'operation-coverage-incomplete'));
});

test('concurrent independent catalogue instances admit one immutable version', async t => {
  const c = await catalog(t), other = new EmulatorCatalog({ directory: c.directory });
  const results = await Promise.all([c.ensure(stockCandidate()), other.ensure(stockCandidate()), c.ensure(stockCandidate())]);
  assert(results.every(r => r.admitted));
  assert.equal(new Set(results.map(r => r.model.modelId)).size, 1);
  assert.equal(results.filter(r => !r.reused).length, 1);
  assert.equal((await readdir(join(c.directory, 'definitions'))).length, 1);
  for (const attemptId of await readdir(join(c.directory, 'attempts'))) {
    const attempt = JSON.parse(await readFile(join(c.directory, 'attempts', attemptId, 'intent.json')));
    assert.equal(attempt.status, 'admitted'); assert.equal(attempt.validation.listenersClosed, true);
  }
});

test('changed behavior creates a new version without changing an admitted model or an active instance', async t => {
  const c = await catalog(t), original = await c.ensure(stockCandidate());
  const a = await c.instantiate(original.model.modelId); c.testInstances.push(a);
  const changed = stockCandidate();
  changed.source.input.seed.stock.one.count = 3;
  changed.checks[0].expect.body.count = 3;
  const next = await c.ensure(changed);
  assert.equal(next.admitted, true); assert.notEqual(next.model.modelId, original.model.modelId);
  assert.equal((await request(a, '/stock/one')).body.count, 2);
  assert.equal(c.get(original.model.modelId).contract.seed.stock.one.count, 2);
});

test('tampered saved model or index is refused rather than overwritten on ensure', async t => {
  const c = await catalog(t), result = await c.ensure(stockCandidate());
  const file = join(c.directory, 'models', result.model.modelId.slice(7) + '.json');
  const original = await readFile(file, 'utf8'), tampered = JSON.parse(original);
  tampered.contract.seed.stock.one.count = 888;
  await writeFile(file, JSON.stringify(tampered));
  assert.throws(() => c.get(result.model.modelId), /identity mismatch/);
  await assert.rejects(c.ensure(stockCandidate()), /identity mismatch/);
  await writeFile(file, original);
  const changed = stockCandidate(); changed.source.input.document.info.version = '2';
  const next = await c.ensure(changed);
  const indexes = await readdir(join(c.directory, 'definitions'));
  const firstIndex = (await Promise.all(indexes.map(async f => ({ f, v: JSON.parse(await readFile(join(c.directory, 'definitions', f))) })))).find(x => x.v.modelId === result.model.modelId).f;
  await writeFile(join(c.directory, 'definitions', firstIndex), JSON.stringify({ modelId: next.model.modelId }));
  await assert.rejects(c.ensure(stockCandidate()), /index mismatch/);
});

test('validation never follows redirect responses to a different origin', async t => {
  const c = await catalog(t), candidate = stockCandidate();
  candidate.source.input.stateBindings.readStock.response = { status: 200, body: { count: 2 }, headers: { location: 'http://127.0.0.1:1/' } };
  // An actual 302 requires a declared OpenAPI response; validation fails its independent 200 assertion.
  candidate.source.input.document.paths['/stock/{id}'].get.responses['302'] = candidate.source.input.document.paths['/stock/{id}'].get.responses['200'];
  candidate.source.input.stateBindings.readStock.response.status = 302;
  const result = await c.ensure(candidate);
  assert.equal(result.admitted, false); assert.equal(result.validation.results[0].status, 302);
});

test('non-regular saved model metadata is rejected without waiting on a FIFO', { skip: WIN_SKIP,  timeout: 3000 }, async t => {
  const c = await catalog(t), result = await c.ensure(stockCandidate());
  const file = join(c.directory, 'models', result.model.modelId.slice(7) + '.json');
  await rm(file); execFileSync('mkfifo', [file]);
  assert.throws(() => c.get(result.model.modelId), /regular file/);
});

test('plain JSON, path/header, expected state and check bounds reject before execution', async t => {
  const c = await catalog(t);
  let invoked = false;
  const trap = stockCandidate(); Object.defineProperty(trap.source, 'input', { enumerable: true, get() { invoked = true; return {}; } });
  await assert.rejects(c.ensure(trap), /Unsafe/); assert.equal(invoked, false);
  for (const edit of [
    x => { x.checks[0].path = '//external.invalid/'; },
    x => { x.checks[0].headers = { host: 'external.invalid' }; },
    x => { x.checks[0].headers = { authorization: 'raw-secret' }; },
    x => { x.checks = Array(129).fill(x.checks[0]); },
    x => { x.checks.forEach(check => delete check.expect.entities); },
  ]) { const bad = stockCandidate(); edit(bad); await assert.rejects(c.ensure(bad)); }
  assert.deepEqual(await readdir(join(c.directory, 'attempts')), []);
});

function authenticatedCandidate() {
  const candidate = stockCandidate(), ref = 'pwsecret:v1:11111111-1111-1111-1111-111111111111';
  candidate.source.input.document.components = { securitySchemes: { fixture: { type: 'apiKey', in: 'header', name: 'x-fixture-key' } } };
  candidate.source.input.document.security = [{ fixture: [] }];
  candidate.source.input.authBindings = { fixture: { secretRef: ref } };
  for (const check of candidate.checks) check.headers = { 'x-fixture-key': { secretRef: ref } };
  return candidate;
}

test('scoped validation credentials stay outside model, receipt and persistent request observations', async t => {
  const c = await catalog(t), secret = 'synthetic-private-value-' + Math.random(), candidate = authenticatedCandidate();
  const result = await c.ensure(candidate, { resolveSecret: () => secret });
  assert.equal(result.admitted, true);
  assert(!JSON.stringify(result.model).includes(secret));
  for (const file of await readdir(c.directory, { recursive: true })) {
    const path = join(c.directory, file);
    if ((await stat(path)).isFile()) assert(!(await readFile(path, 'utf8')).includes(secret), file);
  }
  // Reuse of a definition is not credential validation for a new instance.
  const instance = await c.instantiate(result.model.modelId, { resolveSecret: () => secret }); c.testInstances.push(instance);
  const missing = await request(instance, '/stock/one');
  assert.equal(missing.status, 401); assert.equal(instance.world.coverage().complete, false);
});

test('actual validator SIGKILL leaves no admitted model; fresh retry validates instead of trusting pending intent', { timeout: 15000 }, async t => {
  const c = await catalog(t), candidate = authenticatedCandidate();
  const moduleURL = new URL('../src/core/emulator-catalog.mjs',import.meta.url).href;
  const source = `import{EmulatorCatalog}from${JSON.stringify(moduleURL)};process.once('message',async({directory,candidate})=>{const c=new EmulatorCatalog({directory});await c.ensure(candidate,{resolveSecret:()=>{process.send({paused:true});return new Promise(()=>{});}});});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = ''; child.stderr.on('data', data => { stderr += data; });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const paused = once(child, 'message'); child.send({ directory: c.directory, candidate });
  const [message] = await Promise.race([paused, exited.then(() => { throw new Error('Validator exited before crash point: ' + stderr); })]);
  assert.equal(message.paused, true);
  child.kill('SIGKILL'); const [, signal] = await exited; assert.equal(signal, 'SIGKILL');
  assert.deepEqual(await readdir(join(c.directory, 'models')), []);
  assert.deepEqual(await readdir(join(c.directory, 'definitions')), []);
  const attempts = await readdir(join(c.directory, 'attempts')); assert.equal(attempts.length, 1);
  const pending = JSON.parse(await readFile(join(c.directory, 'attempts', attempts[0], 'intent.json')));
  assert.equal(pending.status, 'pending'); assert.equal(pending.activeCheck, 'initial-read');
  const retry = await new EmulatorCatalog({ directory: c.directory }).ensure(candidate, { resolveSecret: () => 'owned-test-key' });
  assert.equal(retry.admitted, true); assert.equal(retry.reused, false);
  assert.equal((await readdir(join(c.directory, 'attempts'))).length, 2);
});
