import {assuranceDigest} from './assurance-json.mjs';
import {serviceWorldDifferences} from './service-world.mjs';

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const exact = (value, keys, label) => {
  if (!record(value) || Object.keys(value).sort().join('\0') !== [...keys].sort().join('\0')) throw new Error(`The ${label} has missing or unknown fields.`);
};
const freeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};

/** Shared receipt mechanics; each execution surface owns its input and outcome
 * validators. Callers cannot select validators through an execution intent. */
export function createInputBatchContract({stem, validateRequest, validateOutcome, limits}) {
  const kind = `Worlds${stem}Batch`;
  const setupLimit = Number.isSafeInteger(limits.setup) ? limits.setup : 8;
  // A case's setup is prior requests run in the case's own world, after the per-case storage reset and before the
  // case's own request, so the state its request needs (a record a loop or lookup reads) exists when it runs. The setup
  // is part of the case's identity: two cases that send the same request after a different setup are different cases.
  // A case with no setup digests exactly as before, so a single-step case is byte-identical across this change.
  const caseDigest = (request, setup) => assuranceDigest({kind: `${kind}Case`, version: 1, request: validateRequest(request),
    ...(Array.isArray(setup) && setup.length ? {setup: setup.map(step => validateRequest(step))} : {})});
  const admitSetup = (item, index) => {
    if (!Object.hasOwn(item, 'setup')) return undefined;
    if (!Array.isArray(item.setup) || item.setup.length < 1 || item.setup.length > setupLimit) throw new Error(`Batch case ${index} setup has one to ${setupLimit} requests.`);
    return item.setup.map(step => validateRequest(step));
  };
  const admit = value => {
    exact(value, ['kind', 'version', 'generator', 'cases'], 'batch');
    if (value.kind !== kind || value.version !== 1) throw new Error(`${stem} batch kind or version is invalid.`);
    exact(value.generator, ['id', 'version'], 'batch generator');
    if (!/^[a-z][a-z0-9.-]{1,63}$/u.test(value.generator.id ?? '') || !Number.isSafeInteger(value.generator.version) || value.generator.version < 1) throw new Error('A batch names its generator by id and version.');
    if (!Array.isArray(value.cases) || value.cases.length < 1 || value.cases.length > limits.cases) throw new Error(`A batch has one to ${limits.cases} cases.`);
    const seen = new Set();
    const cases = value.cases.map((item, index) => {
      exact(item, ['digest', 'request', ...(Object.hasOwn(item, 'setup') ? ['setup'] : [])], `batch case ${index}`);
      const setup = admitSetup(item, index), request = validateRequest(item.request), digest = caseDigest(request, setup);
      if (item.digest !== digest) throw new Error(`Batch case ${index} does not carry the digest of its request.`);
      if (seen.has(digest)) throw new Error(`Batch case ${index} repeats an earlier case.`);
      seen.add(digest); return setup ? {digest, request, setup} : {digest, request};
    });
    const batch = {kind, version: 1, generator: {...value.generator}, cases};
    if (Buffer.byteLength(JSON.stringify(batch)) > limits.batchBytes) throw new Error('A batch exceeds its bounded size.');
    return freeze({...batch, digest: assuranceDigest(batch)});
  };
  const intent = value => {
    const batch = admit(value);
    return freeze({kind: `${kind}Intent`, version: 1, generator: {...batch.generator}, cases: batch.cases.map(item => item.digest), batchDigest: batch.digest});
  };
  const caseEvidence = (digest, outcomes) => {
    if (!Array.isArray(outcomes) || outcomes.length !== 2) throw new Error('A batch case runs on exactly two instances.');
    const [left, right] = outcomes.map(outcome => structuredClone(validateOutcome(outcome)));
    const digests = [assuranceDigest(left), assuranceDigest(right)], agreed = digests[0] === digests[1];
    return {digest, agreed, outcome: agreed ? left : null, outcomeDigest: agreed ? digests[0] : null,
      differences: agreed ? [] : [...serviceWorldDifferences(left, right)].slice(0, limits.differences), outcomes: [left, right]};
  };
  const validateEvidence = (value, batchInput) => {
    const batch = admit(batchInput);
    exact(value, ['kind', 'version', 'batchDigest', 'generator', 'cases', 'storageReset', ...(record(value) && Object.hasOwn(value, 'digest') ? ['digest'] : [])], 'batch evidence');
    if (value.kind !== `${kind}Evidence` || value.version !== 1) throw new Error('Batch evidence kind or version is invalid.');
    if (value.batchDigest !== batch.digest) throw new Error('The batch evidence ran a different batch.');
    if (!record(value.generator) || value.generator.id !== batch.generator.id || value.generator.version !== batch.generator.version) throw new Error('The batch evidence names another generator.');
    if (!['engine', 'unsupported', 'none'].includes(value.storageReset)) throw new Error('The batch evidence must say how storage was reset between cases.');
    if (!Array.isArray(value.cases) || value.cases.length !== batch.cases.length) throw new Error('The batch evidence must hold exactly its cases.');
    const cases = value.cases.map((item, index) => {
      exact(item, ['digest', 'agreed', 'outcome', 'outcomeDigest', 'differences', 'outcomes'], `batch case evidence ${index}`);
      if (item.digest !== batch.cases[index].digest) throw new Error(`Batch case evidence ${index} is not the admitted case.`);
      const expected = caseEvidence(item.digest, item.outcomes);
      if (assuranceDigest(expected) !== assuranceDigest(item)) throw new Error(`Batch case evidence ${index} misstates its agreement.`);
      return expected;
    });
    const digest = assuranceDigest({batchDigest: batch.digest, cases: cases.map(item => [item.digest, item.outcomeDigest])});
    if (Object.hasOwn(value, 'digest') && value.digest !== digest) throw new Error('Verified batch evidence digest mismatch.');
    return freeze({kind: value.kind, version: 1, batchDigest: batch.digest, generator: {...batch.generator}, storageReset: value.storageReset, cases, digest});
  };
  const pair = (bases, head) => {
    const sides = Array.isArray(bases) ? bases : [bases];
    if (!sides.length || sides.length > limits.cases) throw new Error('Pairing requires bounded base receipts.');
    for (const side of [...sides, head]) {
      if (!record(side) || !/^[a-f0-9]{40,64}$/u.test(side.revision ?? '') || !digestPattern.test(side.worldDigest ?? '') || side.batch?.kind !== `${kind}Evidence` || !Array.isArray(side.batch.cases)) throw new Error('A batch receipt needs its revision, world identity and batch evidence.');
      for (const item of side.batch.cases) if (assuranceDigest(caseEvidence(item.digest, item.outcomes)) !== assuranceDigest(item)) throw new Error('Paired evidence misstates its agreement.');
    }
    const baseRevision = sides[0].revision;
    if (sides.some(side => side.revision !== baseRevision)) throw new Error('The base batches ran at different revisions.');
    if (baseRevision === head.revision) throw new Error('A base and head pair runs on two revisions.');
    if (sides.some(side => side.worldDigest !== head.worldDigest)) throw new Error('The base and head batches ran in different worlds.');
    const baseCases = new Map();
    for (const side of sides) for (const item of side.batch.cases) {
      const prior = baseCases.get(item.digest);
      if (prior && assuranceDigest(prior) !== assuranceDigest(item)) throw new Error('The base receipts disagree about the same case.');
      baseCases.set(item.digest, item);
    }
    const pairs = [], dropped = [];
    for (const right of head.batch.cases) {
      const left = baseCases.get(right.digest);
      if (!left) throw new Error('The base batches did not run every head case.');
      if (left.agreed && right.agreed) pairs.push({digest: right.digest, base: left.outcome, head: right.outcome});
      else dropped.push({digest: right.digest, side: !left.agreed && !right.agreed ? 'both' : left.agreed ? 'head' : 'base', differences: [...(left.agreed ? right.differences : left.differences)]});
    }
    return freeze({kind: `${kind}Pair`, version: 1, baseRevision, headRevision: head.revision, worldDigest: head.worldDigest, headBatchDigest: head.batch.batchDigest, baseBatchDigests: sides.map(side => side.batch.batchDigest), pairs, dropped});
  };
  return Object.freeze({caseDigest, admit, intent, caseEvidence, validateEvidence, pair});
}
