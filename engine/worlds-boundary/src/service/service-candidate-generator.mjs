// Bounded, declarative candidate construction. It never infers behavior from a
// request trace: callers must supply every state transition and acceptance check.
const identifier = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const copy = value => JSON.parse(JSON.stringify(value));
const fail = message => { throw new Error('Invalid service semantics: ' + message); };
const jsonValue = value => {
  try { const encoded = JSON.stringify(value); return encoded !== undefined && Buffer.byteLength(encoded) <= 1048576 && JSON.stringify(JSON.parse(encoded)) !== undefined; }
  catch { return false; }
};

/**
 * Convert explicit state-machine semantics into the restricted OpenAPI input
 * accepted by EmulatorCatalog. This is intentionally a finite DSL, not an LLM
 * or traffic-derived behavior guesser.
 */
export function generateServiceCandidate(semantics) {
  if (!plain(semantics) || Object.keys(semantics).some(key => !['providerId', 'name', 'entity', 'seed', 'operations', 'checks'].includes(key))) fail('unknown field');
  const { providerId, name, entity, seed, operations, checks } = semantics;
  if (!identifier(providerId) || !identifier(name) || !identifier(entity)) fail('providerId, name and entity are required identifiers');
  if (!plain(seed) || !Object.keys(seed).length || Object.keys(seed).some(key => !identifier(key) || !plain(seed[key]))) fail('seed must be a non-empty id-to-object table');
  if (!Array.isArray(operations) || !operations.length || operations.length > 64) fail('one to 64 operations required');
  if (!Array.isArray(checks) || !checks.length || checks.length > 128) fail('one to 128 explicit validation checks required');
  const paths = {}, stateBindings = {}, responseExamples = {}, selectedOperationIds = [], seen = new Set();
  for (const raw of operations) {
    if (!plain(raw) || Object.keys(raw).some(key => !['id', 'method', 'path', 'action', 'value', 'status'].includes(key))) fail('invalid operation fields');
    const { id, method, path, action, value, status } = raw;
    const entityRoute = typeof path === 'string' && /^\/[A-Za-z0-9_.\/-]*\{id\}[A-Za-z0-9_.\/-]*$/.test(path) && !path.includes('..');
    const staticRoute = typeof path === 'string' && /^\/[A-Za-z0-9_.\/-]*$/.test(path) && !path.includes('{') && !path.includes('..');
    if (!identifier(id) || !['GET', 'POST', 'PUT', 'PATCH'].includes(method) || !(entityRoute || staticRoute)) fail('invalid operation identity');
    if (!['read', 'merge', 'set', 'static'].includes(action) || (action === 'set' && !plain(value)) || (action === 'static' && !jsonValue(value)) || (action !== 'set' && action !== 'static' && value !== undefined) || (action !== 'static' && status !== undefined) || (action === 'static' && status !== undefined && (!Number.isInteger(status) || status < 200 || status > 599)) || (action === 'static' && !staticRoute) || (action !== 'static' && !entityRoute)) fail('invalid operation action');
    const key = method + ' ' + path;
    if (seen.has(id) || seen.has(key)) fail('duplicate operation');
    seen.add(id); seen.add(key); selectedOperationIds.push(id);
    const verb = method.toLowerCase();
    paths[path] ??= entityRoute ? { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] } : {};
    if (paths[path][verb]) fail('duplicate path method');
    paths[path][verb] = {
      operationId: id,
      ...(action === 'merge' ? { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } } } : {}),
      // A fully observed static response may be an array, scalar, or null.
      // Do not invent an object-only schema that the observation never proved.
      responses: { [String(action === 'static' ? (status ?? 200) : 200)]: { description: 'Declared state response', content: { 'application/json': { schema: {} } } } },
    };
    if (action === 'static') responseExamples[id] = { status: status ?? 200, body: copy(value) };
    else {
      const target = { entity, key: { $ref: '/params/id' } };
      stateBindings[id] = {
        ...(action === 'read' ? {} : { effects: [{ op: action === 'merge' ? 'merge' : 'put', ...target, value: action === 'merge' ? { $ref: '/body' } : copy(value) }] }),
        response: { status: 200, body: { $lookup: target } },
      };
    }
  }
  return {
    source: { kind: 'openapi', input: {
      document: { openapi: '3.1.0', info: { title: name, version: '1' }, paths },
      providerId, name, selectedOperationIds, entities: [{ id: entity }], seed: { [entity]: copy(seed) }, stateBindings, responseExamples,
    } },
    checks: copy(checks),
  };
}
