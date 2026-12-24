import {validateModuleGuestAudit} from './module-tier.mjs';
import {assuranceDigest} from './assurance-json.mjs';
import {createInputBatchContract} from './input-batch.mjs';
import {serviceBatchBody, serviceBatchWorldDigest} from './service-batch.mjs';
import {validateBoundaryInventory} from './boundary-inventory.mjs';

export const PROCESS_BATCH_LIMITS = Object.freeze({cases: 160, requestBytes: 16384, batchBytes: 262144, differences: 16, writes: 64, calls: 64, moduleAuditBytes: 64 * 1024, setup: 8});
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const exact = (value, fields) => {
  if (!record(value) || Object.keys(value).sort().join(',') !== [...fields].sort().join(',')) throw new Error('Process batch value has missing or unknown fields.');
};
const text = value => typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= 4096;
const digest = value => /^sha256:[a-f0-9]{64}$/u.test(value ?? '');

/** Inputs alone vary. Entrypoint, runtime, cut set, clock and seed stay fixed. */
export function validateProcessBatchRequest(value) {
  exact(value, ['argv', 'stdin', 'env', 'files']);
  if (!Array.isArray(value.argv) || value.argv.length > 64 || value.argv.some(item => !text(item))) throw new Error('Process batch argv must be bounded strings.');
  if (value.stdin !== null && !text(value.stdin)) throw new Error('Process batch stdin must be bounded text or null.');
  if (!record(value.env) || Object.keys(value.env).length > 32 || Object.entries(value.env).some(([key, item]) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key) || !text(item))) throw new Error('Process batch env must be bounded named text.');
  if (!Array.isArray(value.files) || value.files.length > 32) throw new Error('Process batch files must be bounded.');
  const files = value.files.map(file => {
    exact(file, ['path', 'content']);
    if (typeof file.path !== 'string' || file.path.length > 1024 || /[\\\0]/u.test(file.path) || file.path.split('/').some(part => !part || part === '.' || part === '..') || !text(file.content)) throw new Error('Process batch files need bounded relative paths and contents.');
    return {...file};
  }).sort((a, b) => a.path < b.path ? -1 : 1);
  if (new Set(files.map(file => file.path)).size !== files.length) throw new Error('Process batch files repeat a path.');
  const request = {argv: [...value.argv], stdin: value.stdin, env: Object.fromEntries(Object.entries(value.env).sort(([a], [b]) => a < b ? -1 : 1)), files};
  if (Buffer.byteLength(JSON.stringify(request)) > PROCESS_BATCH_LIMITS.requestBytes) throw new Error('Process batch request exceeds its bounded size.');
  return request;
}

/** Case inputs may vary values only on channels already supplied by the main
 * world. Runtime additionally re-admits each case against discovered cuts. */
export function processBatchInputs(world, request) {
  const value = validateProcessBatchRequest(request), main = world?.inputs;
  if (!main || Boolean(main.argv?.length) !== Boolean(value.argv.length) || (main.stdin === null) !== (value.stdin === null)
    || Object.keys(main.env ?? {}).sort().join('\0') !== Object.keys(value.env).sort().join('\0')
    || (main.files ?? []).map(file => file.path).sort().join('\0') !== value.files.map(file => file.path).sort().join('\0'))
    throw new Error('Generated process inputs must keep the reviewed input channels and file paths.');
  return {...main, ...value};
}

export function validateProcessBatchOutcome(value) {
  exact(value, ['kind', 'exitCode', 'stdout', 'stderr', 'writes', 'calls', 'escapes', 'storageDigest', 'networkDigest', 'moduleDigest', ...(record(value) && Object.hasOwn(value, 'moduleAudit') ? ['moduleAudit'] : []), ...(record(value) && Object.hasOwn(value, 'unavailableReason') ? ['unavailableReason'] : [])]);
  if (Object.hasOwn(value, 'unavailableReason') && (value.kind !== 'not-run' || !['module-control-unavailable', 'module-audit-unavailable', 'module-audit-limit', 'execution-unavailable', 'prior-execution-unavailable'].includes(value.unavailableReason))) throw new Error('Invalid unavailable process-batch reason.');
  if (!['exit', 'timeout', 'resource-limit', 'not-run'].includes(value.kind)) throw new Error('Process batch outcome kind is invalid.');
  if (value.kind === 'exit' ? !Number.isSafeInteger(value.exitCode) || value.exitCode < 0 || value.exitCode > 255 : value.exitCode !== null) throw new Error('Only a completed process carries an exit code.');
  for (const name of ['stdout', 'stderr']) {
    exact(value[name], ['body', 'bodyDigest', 'truncated']);
    if (!digest(value[name].bodyDigest) || typeof value[name].truncated !== 'boolean' || Buffer.byteLength(JSON.stringify(value[name].body)) > 4096) throw new Error('Process batch output stream is unbounded.');
  }
  if (!Array.isArray(value.writes) || value.writes.length > 64 || value.writes.some(item => !record(item) || Object.keys(item).sort().join(',') !== 'change,digest,path' || typeof item.path !== 'string' || item.path.length > 1024 || !['added', 'modified', 'deleted'].includes(item.change) || item.digest !== null && !digest(item.digest))) throw new Error('Process batch write diff is invalid.');
  for (const name of ['calls', 'escapes']) if (!Array.isArray(value[name]) || value[name].length > 64 || value[name].some(item => typeof item !== 'string' || item.length > 512)) throw new Error('Process batch outside activity is unbounded.');
  for (const name of ['storageDigest', 'networkDigest', 'moduleDigest']) if (value[name] !== null && !digest(value[name])) throw new Error('Process batch boundary digest is invalid.');
  if ((value.moduleDigest !== null) !== Object.hasOwn(value, 'moduleAudit')) throw new Error('A module batch outcome needs both its receipt digest and guest audit.');
  if (value.moduleDigest !== null) {
    if (Buffer.byteLength(JSON.stringify(value.moduleAudit)) > PROCESS_BATCH_LIMITS.moduleAuditBytes) throw Object.assign(new Error('Generated module audit exceeds its 64 KiB evidence limit.'), {code: 'PROCESS_BATCH_MODULE_AUDIT_LIMIT'});
    validateModuleGuestAudit(value.moduleAudit);
  }
  return value;
}

const contract = createInputBatchContract({stem: 'Process', validateRequest: validateProcessBatchRequest, validateOutcome: validateProcessBatchOutcome, limits: PROCESS_BATCH_LIMITS});
export const processBatchCaseDigest = contract.caseDigest;
export const admitProcessBatch = contract.admit;
export const processBatchIntent = contract.intent;
export const processBatchCaseEvidence = contract.caseEvidence;
export const validateProcessBatchEvidence = contract.validateEvidence;
export const pairProcessBatchReceipts = contract.pair;
export function processBatchWorldDigest(input) {
  const value = structuredClone(input);
  if (!record(value?.world)) throw new Error('A process batch needs its reviewed process world.');
  delete value.world.inventoryDigest;
  return assuranceDigest({kind: 'WorldsProcessBatchWorld', version: 1, inputDigest: serviceBatchWorldDigest(value)});
}
/** Comparison identity derived only from source-bound verified inventories.
 * Exact plans/receipts retain their original identities. Source anchors move
 * between revisions, so pair cuts by their full boundary contract instead.
 * Never normalize user values, control answers or external-world bindings. */
export function processBatchComparisonWorldDigest(input, inventories) {
  const value = structuredClone(input);
  const bindings = {};
  for (const [key, inventoryValue] of [['world', inventories?.process], ['moduleTier', inventories?.module]]) {
    if (value[key] === undefined && inventoryValue === undefined) continue;
    const inventory = validateBoundaryInventory(inventoryValue);
    const plan = value[key];
    if (!record(plan) || plan.inventoryDigest !== inventory.digest || inventory.entry.path !== value.scriptPath)
      throw new Error('Process comparison inventory differs from its executed plan or entry.');
    plan.cuts = plan.cuts.map(cut => {
      const candidate = inventory.candidates.find(item => item.id === cut.candidateId);
      if (!candidate || candidate.completeness !== 'exact') throw new Error('Process comparison cut lacks an exact discovered boundary.');
      const {id: _id, anchors, ...contract} = candidate;
      return {...cut, candidateId: assuranceDigest({...contract, sourcePaths: [...new Set(anchors.map(anchor => anchor.path))].sort()})};
    }).sort((a, b) => a.candidateId.localeCompare(b.candidateId));
    bindings[key] = {source: {...inventory.source, revision: null}, entry: inventory.entry, adapter: inventory.adapter};
  }
  return assuranceDigest({kind: 'WorldsProcessComparisonWorld', version: 1, bindings, worldDigest: processBatchWorldDigest(value)});
}
export function processBatchOutcome(world) {
  const module = world.module ? {moduleDigest: world.module.receipt.digest, moduleAudit: world.module.guestAudit} : {};
  if (world.module && processBatchModuleUnavailable(world.module))
    return validateProcessBatchOutcome({...processBatchStopped('not-run', 'module-control-unavailable'), ...module});
  const evidence = world.network?.evidence, receipt = evidence?.receipt;
  const routes = new Map((evidence?.routes ?? []).map(route => [route.cutId, route.authority]));
  return validateProcessBatchOutcome({kind: 'exit', exitCode: world.observation.exitCode,
    stdout: serviceBatchBody(world.observation.stdout), stderr: serviceBatchBody(world.observation.stderr),
    writes: world.observation.writes.map(({path, change, digest}) => ({path, change, digest})),
    calls: (receipt?.cuts ?? []).filter(cut => cut.calls > 0).map(cut => `${routes.get(cut.candidateId) ?? cut.candidateId} calls:${cut.calls}`),
    escapes: (receipt?.escapes ?? []).map(item => `${item.coordinate.protocol} ${item.coordinate.authority}`),
    storageDigest: world.storage?.digest ?? null, networkDigest: world.network?.digest ?? null, moduleDigest: null, ...module});
}
export function processBatchStopped(kind, unavailableReason) {
  return validateProcessBatchOutcome({kind, exitCode: null, stdout: serviceBatchBody(''), stderr: serviceBatchBody(''), writes: [], calls: [], escapes: [], storageDigest: null, networkDigest: null, moduleDigest: null, ...(unavailableReason === undefined ? {} : {unavailableReason})});
}

/** Unused answers are expected when a generated input exits before a boundary.
 * Missing installs, unanswered calls, pending effects and escapes cannot be
 * reported as application failures from an admitted synthetic world. */
export function processBatchModuleUnavailable({receipt, guestAudit}) {
  return receipt.cuts.some(cut => !cut.installed || cut.unexpected.length > 0)
    || receipt.escapes.length > 0 || guestAudit.audit.pending.length > 0;
}
