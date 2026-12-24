// End to end on a real Docker engine: a dedicated tenant host holds one
// granted base checkout; a pull-request head arrives as a merge patch, is
// materialized as its own candidate workspace, built from the repository's
// Dockerfile and served, and answers the reviewed request with the head's
// behaviour while the base still answers with its own. The head commit itself
// stays ungranted.
//
// Opt-in: WORLDS_DEDICATED_CANDIDATE_E2E=1. Needs Docker and network access
// to pull python:3.12-slim.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createRepositoryServiceAssuranceAdapter } from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci';
import { AssuranceSourceCapabilityBroker } from '../src/assurance/assurance-source-capability.mjs';

const enabled = process.env.WORLDS_DEDICATED_CANDIDATE_E2E === '1';
const execute = promisify(execFile);
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const git = async (root, ...args) => (await execute('git', ['-C', root, ...args], { env })).stdout.trim();
const scope = { tenantId: 'tenant-dedicated', repositoryId: 'repo-e2e', sourceAccessRef: 'source-ref-1' };
const service = check => `import json
from http.server import BaseHTTPRequestHandler, HTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"check": "${check}"}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
`;

test('a pull-request head is built and served from its own candidate workspace on a dedicated host, beside the untouched base', { skip: !enabled && 'set WORLDS_DEDICATED_CANDIDATE_E2E=1 to run against Docker', timeout: 1_800_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pw-dedicated-candidate-e2e-'));
  try {
    const source = join(root, 'source'), worker = join(root, 'worker'), cacheDirectory = join(root, 'cache'), grantStateDirectory = join(root, 'grants');
    await mkdir(cacheDirectory, { mode: 0o700 }); await mkdir(grantStateDirectory, { mode: 0o700 });
    await execute('git', ['init', '-q', '-b', 'main', source], { env });
    await writeFile(join(source, 'Dockerfile'), 'FROM python:3.12-slim\nWORKDIR /app\nCOPY app.py .\nEXPOSE 8080\nCMD ["python", "app.py"]\n');
    await writeFile(join(source, 'app.py'), service('base'));
    await git(source, 'add', '-A'); await git(source, 'commit', '-qm', 'base');
    const base = await git(source, 'rev-parse', 'HEAD');
    await execute('git', ['clone', '-q', source, worker], { env });
    await writeFile(join(worker, 'app.py'), service('head'));
    await git(worker, 'commit', '-qam', 'head');
    const head = await git(worker, 'rev-parse', 'HEAD'), headTree = await git(worker, 'rev-parse', 'HEAD^{tree}');
    const patch = (await execute('git', ['-C', worker, 'diff', '--no-ext-diff', '--no-textconv', '--full-index', '--binary', base, headTree, '--'], { env })).stdout;
    const broker = new AssuranceSourceCapabilityBroker({ sources: [], cacheDirectory, grantStateDirectory });
    broker.issue({ ...scope, generation: broker.generation, revision: base, root: source, revisionPolicy: 'exact', grantGeneration: 1 });
    const candidate = await broker.admitDedicatedHostCandidate({ ...scope, baseRevision: base, patch, patchDigest: `sha256:${createHash('sha256').update(patch).digest('hex')}`, expectedTree: headTree });
    await assert.rejects(broker.resolve({ ...scope, revision: head }), /does not contain|does not grant/, 'the head commit is not granted');

    const adapter = createRepositoryServiceAssuranceAdapter({ backend: new DockerBackend({ timeoutMs: 1_500_000 }), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 1 });
    const serve = async revision => {
      const resolved = await broker.resolve({ ...scope, revision });
      return adapter.execute({ source: resolved, signal: AbortSignal.timeout(1_500_000),
        input: { revision, sourcePath: 'app.py', runtimeId: 'container:Dockerfile', method: 'GET', path: '/check', headers: {} } });
    };
    const headRun = await serve(candidate.revision);
    assert.equal(headRun.status, 'passed', JSON.stringify(headRun.output));
    assert.deepEqual([headRun.output.status, headRun.output.body], [200, { check: 'head' }], 'the candidate serves the pull request\'s behaviour');
    assert.equal(headRun.evidence.source, candidate.revision, 'its evidence is bound to the candidate revision');
    const baseRun = await serve(base);
    assert.deepEqual([baseRun.output.status, baseRun.output.body], [200, { check: 'base' }], 'the granted base is unchanged');
    assert.equal(await git(source, 'rev-parse', 'HEAD'), base);
    assert.equal(await git(source, 'status', '--porcelain'), '');
  } finally { await rm(root, { recursive: true, force: true }); }
});
