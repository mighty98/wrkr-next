// Run an HTTP service in a controlled world, from what discovery proves and what an AI author proposes.
//
// A world fixes what the service sees: its clock (frozen, moved to each request's instant), its randomness
// (seeded), the environment values it reads, every outside service it calls (answered by a stand-in; anything
// else it reaches for is refused and reported), and its data stores (an owned engine, migrated by the
// repository's own tool and seeded with rows). The requests run against two fresh instances in the same world,
// which must agree; otherwise the run is refused as nondeterministic, naming the fields that differ.
//
// A world is not a security sandbox: it runs in ordinary containers on the Docker you point it at.
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processWorldDiscovery } from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import { discoverNetworkBoundaryInventory } from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import { storageWorldDiscovery } from '@thewrkr/worlds-worker/storage/storage-world';

export const WORLD_START = '2026-01-15T09:00:00.000Z';
export const WORLD_SEED = 42;
const emptyInputs = () => ({ arguments: [], argv: [], env: {}, stdin: null, files: [] });

/** What discovery proves about a service entry at one revision. `source`: { repository, revision, repositoryId }. */
export function discoverWorld(source, entry) {
  const process = processWorldDiscovery(source, { entryPath: entry });
  const network = discoverNetworkBoundaryInventory({ repository: source.repository, revision: source.revision, entry: { path: entry, symbol: null }, repositoryName: source.repositoryId });
  const storage = storageWorldDiscovery({ source, entryPath: entry, repositoryName: source.repositoryId });
  return { process, network, storage };
}

/** Discovery in words an AI author (and a person) can work from. */
export function describeWorld(discovery) {
  const exact = discovery.process.inventory.candidates.filter(c => c.completeness === 'exact' && Object.hasOwn(discovery.process.mechanisms, c.coordinate.kind));
  const bound = new Set(discovery.storage.engines.flatMap(e => e.binding?.env ?? []));
  return {
    env: exact.filter(c => c.coordinate.kind === 'process' && c.coordinate.channel === 'env' && !bound.has(c.coordinate.name)).map(c => c.coordinate.name),
    clock: exact.some(c => c.coordinate.kind === 'clock'),
    random: exact.some(c => c.coordinate.kind === 'random'),
    outside: discovery.network.candidates.filter(c => c.coordinate.authority).map(c => ({ authority: c.coordinate.authority, completeness: c.completeness })),
    stores: discovery.storage.engines.map(e => ({ engine: e.engine, version: e.profile?.version ?? null, env: e.binding?.env ?? [], dataset: e.dataset, migrations: e.schema?.tool ?? null, tables: e.schema?.preview?.tables ?? [] })),
  };
}

/**
 * The world for one revision from the author's proposal, which names things by what they are (an env name, an
 * outside authority, an engine), so one proposal binds to the base and the head alike.
 * authored: { env: {NAME: value}, outside: [{ authority, responses: [{ method, path, status, body }] }],
 *             data: [{ engine, tables: [{ name, rows: [...] }] }], requests: [{ method, path }] }
 */
export async function planWorld(discovery, authored) {
  const { compileProviderContract } = await import('@thewrkr/worlds-contracts/provider-contract');
  const requests = authored.requests.map(r => ({ method: (r.method ?? 'GET').toUpperCase(), path: r.path, headers: {} }));
  const requestClock = requests.map((_, i) => new Date(Date.parse(WORLD_START) + (i + 1) * 60_000).toISOString());
  const bound = new Set(discovery.storage.engines.flatMap(e => e.binding?.env ?? []));
  const exact = discovery.process.inventory.candidates.filter(c => c.completeness === 'exact' && Object.hasOwn(discovery.process.mechanisms, c.coordinate.kind));
  const cut = c => ({ candidateId: c.id, operations: c.operations, capabilities: c.capabilities, controlId: null });
  const env = Object.fromEntries(Object.entries(authored.env ?? {}).filter(([name]) => !bound.has(name)).map(([k, v]) => [k, String(v)]));
  const processCuts = exact.filter(c => (c.coordinate.kind === 'process' && c.coordinate.channel === 'env' && Object.hasOwn(env, c.coordinate.name))
    || (c.coordinate.kind === 'clock' && c.coordinate.source !== 'monotonic') || c.coordinate.kind === 'random');
  const processWorld = { plan: { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovery.process.inventory.digest, inputs: { ...emptyInputs(), env },
    cuts: processCuts.map(cut), controls: null, networkModels: [], clock: { start: WORLD_START, stepMs: 0 }, randomSeed: WORLD_SEED }, requestClock };

  let networkWorld = null;
  const outside = (authored.outside ?? []).map((o, i) => ({ ...o, candidate: discovery.network.candidates.find(c => c.coordinate.authority === o.authority || c.coordinate.authority === `${o.authority}:443`), id: `outside-${i + 1}` })).filter(o => o.candidate);
  if (outside.length) {
    const stateMachines = {}, cuts = [], models = [];
    for (const o of outside) {
      const operations = o.responses.map((r, j) => ({ id: `op${j + 1}`, method: (r.method ?? 'GET').toUpperCase(), path: r.path, response: { status: r.status ?? 200, body: { $literal: r.body ?? null } } }));
      const contract = compileProviderContract({ apiVersion: 'worlds.dev/v1alpha1', kind: 'ProviderContract', metadata: { name: o.id }, fidelity: 'contract-mock', entities: [],
        providers: [{ id: 'p', operations }], claims: operations.map(op => ({ id: op.id, requiresOperations: [`p.${op.id}`] })), seed: {} });
      stateMachines[contract.digest] = contract;
      cuts.push({ candidateId: o.candidate.id, operations: [...new Set(operations.map(op => op.path))], capabilities: ['respond'], controlId: o.id });
      models.push({ id: o.id, kind: 'state-machine', reference: contract.digest });
    }
    networkWorld = { inventory: discovery.network, stateMachines, plan: { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovery.network.digest, inputs: emptyInputs(), cuts, controls: null, networkModels: models, clock: null, randomSeed: null } };
  }

  let storageWorld = null;
  const stores = (authored.data ?? []).map(d => ({ ...d, offer: discovery.storage.engines.find(e => e.engine === d.engine) })).filter(d => d.offer);
  if (stores.length) {
    storageWorld = { inventory: discovery.storage.inventory,
      datasets: Object.fromEntries(stores.map(d => [d.offer.candidateId, d.offer.dataset === 'sql-rows' ? { kind: 'sql-rows', tables: d.tables ?? [] } : d.dataset])),
      plan: { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovery.storage.inventory.digest, inputs: emptyInputs(), controls: null, networkModels: [], clock: null, randomSeed: null,
        cuts: stores.map(d => ({ candidateId: d.offer.candidateId, operations: ['*'], capabilities: ['observe', 'seed'], controlId: null })) } };
  }
  return { requests, processWorld, networkWorld, storageWorld };
}

/** Runs the requests in the world on Docker. Returns the summary (see `summarize`). */
export async function runWorld({ source, entry, runtimeId = 'container:Dockerfile', world, discovery, timeoutMs = 30 * 60_000, log = () => {} }) {
  const { createRepositoryServiceAssuranceAdapter } = await import('@thewrkr/worlds-intake/repository/repository-assurance-adapter');
  const { DockerBackend } = await import('@thewrkr/worlds-worker/container/oci');
  const keys = { 'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32) };
  const adapter = createRepositoryServiceAssuranceAdapter({ backend: new DockerBackend({ timeoutMs }), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1536, cpus: 2,
    networkWorld: { checkpointDirectory: mkdtempSync(join(tmpdir(), 'wrkr-world-checkpoints-')), secretStore: { admissionKey: purpose => Buffer.from(keys[purpose] ?? randomBytes(32)) } } });
  const [first] = world.requests;
  const input = { revision: source.revision, sourcePath: entry, runtimeId, method: first.method, path: first.path, headers: {}, workflow: world.requests, processWorld: world.processWorld,
    ...(world.networkWorld ? { networkWorld: world.networkWorld } : {}), ...(world.storageWorld ? { storageWorld: world.storageWorld } : {}) };
  const t0 = Date.now();
  log(`world: ${source.revision.slice(0, 8)}: building and running ${world.requests.length} request${world.requests.length === 1 ? '' : 's'} in two instances`);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    let result;
    // A container that was still starting when its readiness budget ran out (a busy Docker host) is not an observation
    // of the program: try the same world once more. Any other failure is reported as it is.
    try { result = await adapter.execute({ source, signal, input }); } catch (error) {
      if (signal.aborted || !/did not become ready within its startup budget|Service launch [a-z-]*readiness failed/.test(`${error?.message} ${error?.cause?.message}`)) throw error;
      log(`world: ${source.revision.slice(0, 8)}: a container was slow to start; trying the same world once more`);
      result = await adapter.execute({ source, signal, input });
    }
    return await summarize({ result, world, discovery, seconds: Math.round((Date.now() - t0) / 1000) });
  } catch (error) {
    if (error?.code === 'SERVICE_WORLD_NONDETERMINISTIC') return { status: 'nondeterministic', agreed: false, differences: error.details?.differences ?? [], reason: error.message, steps: [], cuts: [], gaps: [], seconds: Math.round((Date.now() - t0) / 1000) };
    // On your own machine the build output is yours: say what failed (the classification, then the output's tail).
    const why = [error?.details?.classification?.reason ?? error?.details?.classification?.kind, error?.details?.nextAction].filter(Boolean).join('; ');
    const causes = [];
    for (let e = error?.cause, i = 0; e && i < 6; e = e.cause, i++) causes.push(`${e.code ? `${e.code}: ` : ''}${String(e.message ?? e).split('\n').slice(0, 6).join('\n')}${e.details ? ` ${JSON.stringify(e.details).slice(0, 600)}` : ''}`);
    const diagnostic = error?.privateDiagnostic?.message ?? error?.cause?.privateDiagnostic?.message;
    const output = [...causes, ...(diagnostic ? [diagnostic.trim().split('\n').slice(-12).join('\n')] : [])].join('\n') || null;
    return { status: 'error', agreed: null, reason: `${String(error?.message ?? error).split('\n')[0].slice(0, 400)}${why ? ` (${why})` : ''}`, output, steps: [], cuts: [], gaps: [], seconds: Math.round((Date.now() - t0) / 1000) };
  }
}

/** The run in plain terms: each request's answer, whether the two instances agreed, every cut and how often it answered, and the gaps. */
export async function summarize({ result, world, discovery, seconds }) {
  const { validateServiceWorldExecution } = await import('@thewrkr/worlds-contracts/service-world');
  const { networkCutOutcomes } = await import('@thewrkr/worlds-contracts/network-world');
  const { storageCutOutcomes, validateStorageWorldEvidence } = await import('@thewrkr/worlds-contracts/storage-world');
  const { cutFidelity } = await import('@thewrkr/worlds-contracts/world-fidelity');
  const now = Date.now();
  const steps = (result.output?.steps ?? []).map((s, i) => ({ request: world.requests[i], status: s.status, body: s.body }));
  const cuts = [], gaps = [];
  let instances = null;
  try {
    const verified = validateServiceWorldExecution(result.evidence, { ...(world.networkWorld ? { networkPlan: world.networkWorld.plan, networkInventory: world.networkWorld.inventory } : {}), ...(world.storageWorld ? { storageWorld: world.storageWorld } : {}) });
    instances = verified.instances?.length ?? null;
    const coordinate = id => discovery.process.inventory.candidates.find(c => c.id === id)?.coordinate ?? {};
    for (const c of verified.process?.receipt?.cuts ?? []) {
      const co = coordinate(c.candidateId);
      const what = co.kind === 'process' ? `env ${co.name}` : co.kind === 'clock' ? `clock (${co.source})` : co.kind === 'random' ? `randomness (${co.source})` : co.kind;
      cuts.push({ tier: 'process', what, installed: c.installed === true, calls: c.calls ?? null, fidelity: cutFidelity(c, now).label });
    }
    if (verified.network) for (const c of networkCutOutcomes(verified.network, now).cuts) cuts.push({ tier: 'network', what: c.authority, installed: true, calls: c.calls, satisfied: c.satisfied, fidelity: c.fidelity?.label ?? 'simulated' });
    if (world.storageWorld && result.evidence?.storageWorld) {
      for (const [i, c] of storageCutOutcomes(validateStorageWorldEvidence(result.evidence.storageWorld, world.storageWorld), now).cuts.entries()) {
        const offer = discovery.storage.engines.find(e => e.candidateId === c.candidateId) ?? discovery.storage.engines[i];
        cuts.push({ tier: 'storage', what: `${offer?.engine ?? 'data store'} ${offer?.profile?.version ?? ''}`.trim(), installed: true, calls: c.calls, satisfied: c.satisfied, fidelity: c.fidelity?.label ?? 'simulated' });
      }
    }
    for (const g of verified.gaps ?? []) gaps.push({ code: g.code, detail: g.detail ?? g.message ?? g.reason ?? null });
  } catch (error) {
    gaps.push({ code: 'receipt-unverified', detail: String(error?.message ?? error).slice(0, 300) });
  }
  return { status: result.status, agreed: true, instances, steps, cuts, gaps, seconds };
}
