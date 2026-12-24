import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBoundaryInventory } from '@thewrkr/worlds-contracts/boundary-inventory';
import { discoverNetworkBoundaryCandidates, discoverNetworkBoundaryInventory, NETWORK_BOUNDARY_ADAPTER } from '../src/network/network-boundary-discovery.mjs';

const vectorsPath = fileURLToPath(new URL('../src/network/network-boundary-discovery.vectors.json', import.meta.url));
const vectorsBytes = await readFile(vectorsPath);
const vectors = JSON.parse(vectorsBytes);
const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const root = await mkdtemp(join(tmpdir(), 'pw-network-discovery-'));
test.after(() => rm(root, { recursive: true, force: true }));

async function repository(name, files) {
  const directory = join(root, name);
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), content); }
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture');
  return { directory, revision: git('rev-parse', 'HEAD') };
}

test('the adapter identity pins this implementation and these golden vectors', () => {
  assert.equal(NETWORK_BOUNDARY_ADAPTER.conformanceDigest, sha(vectorsBytes));
  assert.match(NETWORK_BOUNDARY_ADAPTER.implementationDigest, /^sha256:[a-f0-9]{64}$/);
});

for (const vector of vectors.vectors) test(`golden network inventory: ${vector.name}`, async () => {
  const { directory, revision } = await repository(vector.name, vector.files);
  const { candidates, gaps } = discoverNetworkBoundaryCandidates({ repository: directory, revision });
  const digestOf = path => sha(Buffer.from(vector.files[path]));
  const projected = candidates.map(candidate => ({ protocol: candidate.coordinate.protocol, authority: candidate.coordinate.authority, operations: candidate.operations, anchors: candidate.anchors.map(anchor => ({ path: anchor.path, line: anchor.startLine })), completeness: candidate.completeness, ...(candidate.bindings ? { bindings: candidate.bindings.map(binding => `${binding.key}=${binding.value}`) } : {}) }))
    .sort((left, right) => `${left.protocol} ${left.authority}` < `${right.protocol} ${right.authority}` ? -1 : 1);
  assert.deepEqual(projected, vector.expected.candidates);
  for (const candidate of candidates) {
    assert.deepEqual(candidate.capabilities, ['delay', 'fail', 'observe', 'respond']);
    for (const anchor of candidate.anchors) assert.equal(anchor.sourceDigest, digestOf(anchor.path));
  }
  const projectedGaps = gaps.map(gap => ({ code: gap.code, anchor: { path: gap.anchors[0].path, line: gap.anchors[0].startLine } }))
    .sort((left, right) => `${left.code} ${left.anchor.path} ${left.anchor.line}` < `${right.code} ${right.anchor.path} ${right.anchor.line}` ? -1 : 1);
  assert.deepEqual(projectedGaps, vector.expected.gaps);
  const inventory = discoverNetworkBoundaryInventory({ repository: directory, revision, repositoryName: 'fixtures/polyglot', entry: { path: 'go/main.go', symbol: null } });
  assert.equal(validateBoundaryInventory(inventory).digest, inventory.digest);
  assert.deepEqual(inventory.adapter, NETWORK_BOUNDARY_ADAPTER);
  assert.ok(inventory.candidates.every(candidate => /^BND-[a-f0-9]{32}$/.test(candidate.id) && candidate.tier === 'network'));
});

test('a gRPC authority without any proven method stays open, so it cannot be cut', async () => {
  const { directory, revision } = await repository('grpc-unproven', { 'main.go': 'package main\nfunc main() { grpc.NewClient("ledger.example.com:443") }\n' });
  const { candidates } = discoverNetworkBoundaryCandidates({ repository: directory, revision });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].completeness, 'open');
  assert.deepEqual(candidates[0].openFindings.map(finding => finding.code), ['grpc-methods-unproven']);
});

test('discovery can be scoped to roots and refuses unpinned or escaping input', async () => {
  const { directory, revision } = await repository('scoped', { 'a/main.py': 'requests.get("https://a.example.com/x")\n', 'b/main.py': 'requests.get("https://b.example.com/y")\n' });
  assert.deepEqual(discoverNetworkBoundaryCandidates({ repository: directory, revision, roots: ['a'] }).candidates.map(candidate => candidate.coordinate.authority), ['a.example.com:443']);
  assert.throws(() => discoverNetworkBoundaryCandidates({ repository: directory, revision: 'main' }), /exact revision/);
  assert.throws(() => discoverNetworkBoundaryCandidates({ repository: directory, revision, roots: ['../x'] }), /repository-relative/);
});

test('the trusted network discovery is exported by @thewrkr/worlds for the hosted service', async () => {
  const root = JSON.parse(await readFile(fileURLToPath(new URL('../../worlds/package.json', import.meta.url)), 'utf8'));
  assert.deepEqual(root.exports['./network-boundary-discovery'], { types: './src/network-boundary-discovery.d.mts', default: './src/network-boundary-discovery.mjs' });
});

test('a configuration key bound to a world-owned name carries the value the world sets', async () => {
  const { directory, revision } = await repository('bound-key', { 'app.py': 'import os, requests\nBASE = os.environ["LEDGER_URL"]\nrequests.post(BASE + "/v1/entries")\n' });
  const inventory = discoverNetworkBoundaryInventory({ repository: directory, revision, entry: { path: 'app.py', symbol: null } });
  const [candidate] = inventory.candidates;
  assert.deepEqual(candidate.coordinate, { kind: 'network', protocol: 'https', authority: 'ledger-url.env.worlds.invalid:443' });
  assert.deepEqual(candidate.bindings, [{ source: 'env', key: 'LEDGER_URL', value: 'https://ledger-url.env.worlds.invalid' }]);
  assert.deepEqual(candidate.operations, ['/v1/entries']);
  assert.deepEqual(candidate.anchors.map(anchor => anchor.startLine), [2, 3]);
  assert.deepEqual(inventory.gaps, []);
});

test('a key used both as a URL and as a host names no one authority, so it is a gap', async () => {
  const { directory, revision } = await repository('two-forms', { 'main.go': 'package main\nfunc main() {\n\thttp.Get(os.Getenv("API") + "/x")\n\thttp.Get(fmt.Sprintf("https://%s/y", os.Getenv("API")))\n}\n' });
  const { candidates, gaps } = discoverNetworkBoundaryCandidates({ repository: directory, revision });
  assert.deepEqual(candidates, []);
  assert.deepEqual(gaps.map(gap => [gap.code, gap.anchors.map(anchor => anchor.startLine)]), [['network-binding-unbindable', [3, 4]]]);
});

test('a key the code defaults to a local address is bound to a world-owned name of the same scheme', async () => {
  const { directory, revision } = await repository('local-default', { 'index.mjs': 'const base = process.env.SEARCH_URL || "http://localhost:9200";\nawait fetch(`${base}/_search`);\n' });
  const [candidate] = discoverNetworkBoundaryCandidates({ repository: directory, revision }).candidates;
  assert.equal(candidate.coordinate.authority, 'search-url.env.worlds.invalid:80');
  assert.deepEqual(candidate.bindings, [{ source: 'env', key: 'SEARCH_URL', value: 'http://search-url.env.worlds.invalid' }]);
});

test('the adapter identity covers the line scan, the endpoint data flow and the configuration reader', async () => {
  const files = [['./network-boundary-discovery.mjs', 'network/network-boundary-discovery.mjs'], ['./network-endpoint-flow.mjs', 'network/network-endpoint-flow.mjs'], ['../core/config-key-reader.mjs', 'core/config-key-reader.mjs']];
  const digest = sha(Buffer.concat(await Promise.all(files.map(async ([label, sub]) => Buffer.from(`${label}\0${sha(await readFile(fileURLToPath(new URL(`../src/${sub}`, import.meta.url))))}\n`)))));
  assert.equal(NETWORK_BOUNDARY_ADAPTER.implementationDigest, digest);
});

test('a refused call a reviewer accepted becomes a candidate only at a caller site discovery still finds unproven', async () => {
  const { directory, revision } = await repository('observed', { 'app.py': 'import os, requests\nrequests.get(f"https://{os.environ[\'TENANT\']}.tenants.example.com/x")\nrequests.get("https://api.rates.example.com/v1/rates")\n' });
  const receiptDigest = `sha256:${'e'.repeat(64)}`;
  const observation = (overrides = {}) => ({ protocol: 'https', authority: 'acme.tenants.example.com:443', receiptDigest, attempts: 2, callers: [{ path: 'app.py', line: 2 }], ...overrides });
  const inventory = discoverNetworkBoundaryInventory({ repository: directory, revision, entry: { path: 'app.py', symbol: null }, observed: [observation()] });
  const observed = inventory.candidates.find(candidate => candidate.coordinate.authority === 'acme.tenants.example.com:443');
  assert.deepEqual({ observation: observed.observation, anchors: observed.anchors.map(anchor => anchor.startLine), operations: observed.operations, completeness: observed.completeness }, { observation: { receiptDigest, attempts: 2 }, anchors: [2], operations: ['/*'], completeness: 'exact' });
  // The caller site stays a gap: source still does not prove the authority.
  assert.deepEqual(inventory.gaps.map(gap => gap.code), ['network-authority-dynamic']);
  // A caller that is not an unproven endpoint site, or an authority source already proves, adds nothing.
  assert.equal(discoverNetworkBoundaryCandidates({ repository: directory, revision, observed: [observation({ callers: [{ path: 'app.py', line: 3 }] })] }).candidates.length, 1);
  assert.equal(discoverNetworkBoundaryCandidates({ repository: directory, revision, observed: [observation({ authority: 'api.rates.example.com:443', callers: [{ path: 'app.py', line: 2 }] })] }).candidates.find(candidate => candidate.coordinate.authority === 'api.rates.example.com:443').observation, undefined);
  assert.throws(() => discoverNetworkBoundaryCandidates({ repository: directory, revision, observed: [observation({ authority: '10.0.0.4:443' })] }), /cannot answer/);
  assert.throws(() => discoverNetworkBoundaryCandidates({ repository: directory, revision, observed: [observation({ extra: 1 })] }), /reviewed network observation/);
});

test('a fallback given by a closure or an or-operator is the default the world sets the key to', async () => {
  const { directory, revision } = await repository('closure-default', {
    'src/main.rs': 'fn main() {\n    let base = std::env::var("PAYMENTS_URL").unwrap_or_else(|_| "https://api.pay.example.com".to_string());\n    reqwest::blocking::get(format!("{}/v1/charges", base));\n}\n',
    'app.py': 'import os, requests\nrequests.get((os.getenv("RATES_URL") or "https://api.rates.example.com") + "/v1/rates")\n',
  });
  const byKey = new Map(discoverNetworkBoundaryCandidates({ repository: directory, revision }).candidates.map(candidate => [candidate.bindings?.[0]?.key, candidate]));
  assert.deepEqual([byKey.get('PAYMENTS_URL').coordinate.authority, byKey.get('PAYMENTS_URL').bindings[0].value, byKey.get('PAYMENTS_URL').operations], ['api.pay.example.com:443', 'https://api.pay.example.com', ['/v1/charges']]);
  assert.deepEqual([byKey.get('RATES_URL').coordinate.authority, byKey.get('RATES_URL').operations], ['api.rates.example.com:443', ['/v1/rates']]);
});
