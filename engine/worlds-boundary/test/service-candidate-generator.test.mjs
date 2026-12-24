import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateServiceCandidate } from '../src/service/service-candidate-generator.mjs';
import { EmulatorCatalog } from '../src/core/emulator-catalog.mjs';

// Explicit state-machine semantics: every transition and acceptance check is declared.
function semantics() {
  return {
    providerId: 'warehouse', name: 'generated-stock', entity: 'stock',
    seed: { one: { count: 2 }, control: { count: 17 } },
    operations: [
      { id: 'readStock', method: 'GET', path: '/stock/{id}', action: 'read' },
      { id: 'changeStock', method: 'POST', path: '/stock/{id}', action: 'merge' },
      { id: 'resetStock', method: 'PUT', path: '/stock/{id}/reset', action: 'set', value: { count: 0 } },
      { id: 'listRegions', method: 'GET', path: '/regions', action: 'static', value: ['eu', 'us'] },
      { id: 'maintenance', method: 'GET', path: '/maintenance', action: 'static', value: null, status: 503 },
    ],
    checks: [
      { id: 'initial-read', providerId: 'warehouse', method: 'GET', path: '/stock/one', expect: { status: 200, body: { count: 2 } } },
      { id: 'merge', providerId: 'warehouse', method: 'POST', path: '/stock/one', body: { count: 9 },
        expect: { status: 200, body: { count: 9 }, entities: { stock: { one: { count: 9 }, control: { count: 17 } } } } },
      { id: 'reset', providerId: 'warehouse', method: 'PUT', path: '/stock/one/reset',
        expect: { status: 200, body: { count: 0 }, entities: { stock: { one: { count: 0 }, control: { count: 17 } } } } },
      { id: 'regions', providerId: 'warehouse', method: 'GET', path: '/regions', expect: { status: 200, body: ['eu', 'us'] } },
      { id: 'maintenance', providerId: 'warehouse', method: 'GET', path: '/maintenance', expect: { status: 503, body: null } },
    ],
  };
}

test('explicit semantics compile into the restricted OpenAPI candidate shape', () => {
  const candidate = generateServiceCandidate(semantics()), input = candidate.source.input;
  assert.equal(candidate.source.kind, 'openapi');
  assert.deepEqual(Object.keys(input).sort(), ['document', 'entities', 'name', 'providerId', 'responseExamples', 'seed', 'selectedOperationIds', 'stateBindings']);
  assert.deepEqual(input.selectedOperationIds, ['readStock', 'changeStock', 'resetStock', 'listRegions', 'maintenance']);
  assert.deepEqual(input.entities, [{ id: 'stock' }]);
  assert.deepEqual(input.seed, { stock: { one: { count: 2 }, control: { count: 17 } } });
  const { paths } = input.document;
  assert.equal(input.document.openapi, '3.1.0'); assert.equal(input.document.info.title, 'generated-stock');
  assert.deepEqual(paths['/stock/{id}'].parameters, [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }]);
  assert.equal(paths['/regions'].parameters, undefined);
  assert.equal(paths['/stock/{id}'].get.requestBody, undefined);
  assert.deepEqual(paths['/stock/{id}'].post.requestBody.content['application/json'].schema, { type: 'object' });
  assert.equal(paths['/stock/{id}/reset'].put.requestBody, undefined);
  // Static observations keep the observed status and do not invent an object-only schema.
  assert.deepEqual(Object.keys(paths['/maintenance'].get.responses), ['503']);
  assert.deepEqual(paths['/maintenance'].get.responses['503'].content['application/json'].schema, {});
  const target = { entity: 'stock', key: { $ref: '/params/id' } };
  assert.deepEqual(input.stateBindings, {
    readStock: { response: { status: 200, body: { $lookup: target } } },
    changeStock: { effects: [{ op: 'merge', ...target, value: { $ref: '/body' } }], response: { status: 200, body: { $lookup: target } } },
    resetStock: { effects: [{ op: 'put', ...target, value: { count: 0 } }], response: { status: 200, body: { $lookup: target } } },
  });
  assert.deepEqual(input.responseExamples, { listRegions: { status: 200, body: ['eu', 'us'] }, maintenance: { status: 503, body: null } });
  assert.deepEqual(candidate.checks, semantics().checks);
});

test('generation is deterministic and detached from caller-owned input', () => {
  const input = semantics(), first = generateServiceCandidate(input);
  assert.deepEqual(generateServiceCandidate(semantics()), first);
  input.seed.one.count = 99; input.operations[2].value.count = 5; input.operations[3].value.push('ap'); input.checks[0].expect.status = 500;
  assert.equal(first.source.input.seed.stock.one.count, 2);
  assert.deepEqual(first.source.input.stateBindings.resetStock.effects[0].value, { count: 0 });
  assert.deepEqual(first.source.input.responseExamples.listRegions.body, ['eu', 'us']);
  assert.equal(first.checks[0].expect.status, 200);
});

test('a generated candidate is admitted by EmulatorCatalog and serves its declared state machine', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pw-generated-candidate-')), catalog = new EmulatorCatalog({ directory }), instances = [];
  t.after(async () => { await Promise.allSettled(instances.map(instance => instance.close())); await rm(directory, { recursive: true, force: true }); });
  const result = await catalog.ensure(generateServiceCandidate(semantics()));
  assert.equal(result.admitted, true, JSON.stringify(result.gaps ?? result));
  assert.equal(result.model.validation.coverage.complete, true);
  const instance = await catalog.instantiate(result.model.modelId); instances.push(instance);
  const call = async (method, path, body) => {
    const response = await fetch(instance.endpoints.warehouse + path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  // A fresh instance starts from the seed, not the validator's final state.
  assert.deepEqual(await call('GET', '/stock/one'), { status: 200, body: { count: 2 } });
  assert.deepEqual(await call('POST', '/stock/control', { count: 3, note: 'x' }), { status: 200, body: { count: 3, note: 'x' } });
  assert.deepEqual(await call('PUT', '/stock/control/reset'), { status: 200, body: { count: 0 } });
  assert.deepEqual(await call('GET', '/stock/one'), { status: 200, body: { count: 2 } });
  assert.deepEqual(await call('GET', '/regions'), { status: 200, body: ['eu', 'us'] });
});

test('a candidate whose declared checks disagree with its semantics is not admitted', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pw-generated-candidate-')), catalog = new EmulatorCatalog({ directory });
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = semantics(); input.checks[2].expect.body = { count: 1 };
  const result = await catalog.ensure(generateServiceCandidate(input));
  assert.equal(result.admitted, false); assert.equal(result.model, null);
  assert.deepEqual(result.gaps, [{ code: 'check-failed', checkId: 'reset' }]);
});

test('refuses unknown fields, missing identities and malformed tables', () => {
  const refuse = (mutate, pattern) => { const input = semantics(); const value = mutate(input) ?? input; assert.throws(() => generateServiceCandidate(value), pattern); };
  for (const value of [null, [], 'text', new (class Semantics {})(), Object.create(null)]) assert.throws(() => generateServiceCandidate(value), /unknown field/);
  refuse(input => { input.behaviour = 'inferred'; }, /unknown field/);
  for (const key of ['providerId', 'name', 'entity']) {
    for (const bad of [undefined, '', '1stock', 'has space', '__proto__', 'constructor', 'a'.repeat(129)]) refuse(input => { input[key] = bad; }, /required identifiers/);
  }
  for (const seed of [undefined, {}, [], { one: 1 }, { one: [] }, { '1bad': {} }, { prototype: {} }]) refuse(input => { input.seed = seed; }, /seed must be/);
  refuse(input => { input.operations = []; }, /one to 64 operations/);
  refuse(input => { input.operations = Array.from({ length: 65 }, (_, index) => ({ id: `read${index}`, method: 'GET', path: `/r${index}/{id}`, action: 'read' })); }, /one to 64 operations/);
  refuse(input => { input.operations = 'GET /stock/{id}'; }, /one to 64 operations/);
  refuse(input => { input.checks = []; }, /one to 128 explicit validation checks/);
  refuse(input => { input.checks = Array.from({ length: 129 }, () => ({})); }, /one to 128 explicit validation checks/);
  refuse(input => { delete input.checks; }, /one to 128 explicit validation checks/);
});

test('refuses operations outside the finite DSL', () => {
  const operation = (patch, pattern) => {
    const input = semantics(); input.operations = [{ ...input.operations[0], ...patch }];
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete input.operations[0][key];
    assert.throws(() => generateServiceCandidate(input), pattern, Object.keys(patch).join(","));
  };
  operation({ handler: 'x' }, /invalid operation fields/);
  for (const method of ['DELETE', 'get', 'HEAD', undefined]) operation({ method }, /invalid operation identity/);
  for (const id of ['', '9x', '__proto__']) operation({ id }, /invalid operation identity/);
  for (const path of ['stock/{id}', '/stock/{id}?q=1', '/stock/{name}', '/stock/{id}/{id2}', '/a b/{id}', undefined]) operation({ path }, /invalid operation identity/);
  operation({ action: 'delete' }, /invalid operation action/);
  operation({ action: 'read', value: {} }, /invalid operation action/);
  operation({ action: 'merge', value: { count: 1 } }, /invalid operation action/);
  operation({ action: 'read', status: 200 }, /invalid operation action/);
  for (const value of [undefined, [], 'x', null]) operation({ action: 'set', value }, /invalid operation action/);
  // Entity actions require an {id} route and static actions require a static route.
  operation({ path: '/stock', action: 'read' }, /invalid operation action/);
  operation({ path: '/stock/{id}', action: 'static', value: {} }, /invalid operation action/);
  for (const value of [undefined, () => 1, 1n, Symbol('x'), 'x'.repeat(1048577)]) operation({ path: '/static', action: 'static', value }, /invalid operation action/);
  for (const status of [199, 600, 204.5, '200']) operation({ path: '/static', action: 'static', value: {}, status }, /invalid operation action/);
  operation({ path: '/../etc', action: 'static', value: {} }, /invalid operation identity/);
  operation({ path: '/../{id}', action: 'read' }, /invalid operation identity/);
  operation({ path: '/stock/{id}/..', action: 'read' }, /invalid operation identity/);
});

test('refuses duplicate operation identities and routes', () => {
  const input = semantics();
  input.operations.push({ ...input.operations[0] });
  assert.throws(() => generateServiceCandidate(input), /duplicate operation/);
  const sameId = semantics(); sameId.operations.push({ id: 'readStock', method: 'PATCH', path: '/stock/{id}', action: 'merge' });
  assert.throws(() => generateServiceCandidate(sameId), /duplicate operation/);
  const sameRoute = semantics(); sameRoute.operations.push({ id: 'readAgain', method: 'GET', path: '/stock/{id}', action: 'read' });
  assert.throws(() => generateServiceCandidate(sameRoute), /duplicate operation/);
});
