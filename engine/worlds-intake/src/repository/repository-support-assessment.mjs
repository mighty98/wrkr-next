import { compileRepositoryDiscovery, DiscoveryRefusal } from '@thewrkr/worlds-intake/repository/repository-discovery';
import { deriveAutonomousAdmission, AdmissionRefusal } from '@thewrkr/worlds-intake/repository/repository-admission';

/** Only paths already nominated by discovered runtime/start candidates can
 * enter this source-only projection. Candidate evidence is pinned by discovery;
 * its repository evidence supplies digests for candidate entries that name a
 * path without repeating the digest. No source text is returned. */
function candidateSourceEvidence(discovery) {
  const validPath = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.startsWith('/') && !value.includes('\\') && !value.includes('\0') && !value.split('/').some(part => !part || part === '.' || part === '..');
  const validDigest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
  const pinned = new Map(discovery.evidence.filter(item => validPath(item.path) && item.parsing === undefined && validDigest(item.digest)).map(item => [item.path, item.digest]));
  const found = new Map();
  // A selected candidate can have complete evidence while source discovery
  // skipped other executable or external-boundary declarations. Do not let a
  // PR comparison treat that bounded scan as a complete execution inventory.
  let incomplete = discovery.uncertainties.some(item =>
    ['GO_ENTRYPOINT_SOURCE_SCAN_CAPPED', 'NODE_EXECUTABLE_SOURCE_SCAN_CAPPED',
      'STATIC_PROVIDER_SOURCE_SCAN_CAPPED', 'DISCOVERY_EVIDENCE_TOO_LARGE'].includes(item.code));
  for (const candidate of [...discovery.runtimeCandidates, ...discovery.startCandidates]) for (const item of candidate.evidence ?? []) {
    if (!validPath(item?.path) || item.path.startsWith('.worlds/')) { incomplete = true; continue; }
    const digest = item.digest ?? pinned.get(item.path);
    if (!validDigest(digest)) { incomplete = true; continue; }
    if (pinned.has(item.path) && pinned.get(item.path) !== digest || found.has(item.path) && found.get(item.path) !== digest)
      throw new Error('Discovered runtime/start source evidence has conflicting pinned digests.');
    found.set(item.path, digest);
  }
  const sorted = [...found].sort(([left], [right]) => left.localeCompare(right));
  return Object.freeze({ status: sorted.length === 0 ? 'unavailable' : incomplete || sorted.length > 128 ? 'bounded' : 'complete',
    entries: sorted.slice(0, 128).map(([path, digest]) => ({path, digest})) });
}

/** A non-executing intake answer. Only a completed runtime proof can establish application support. */
export function assessRepositorySupport({ repository, commit } = {}) {
  const unverified = Object.freeze(['build-unverified', 'runtime-unverified', 'behavior-unverified']);
  let discovery;
  try {
    discovery = compileRepositoryDiscovery({ repository, commit });
  } catch (error) {
    if (!(error instanceof DiscoveryRefusal)) throw error;
    return Object.freeze({ kind: 'RepositorySupportAssessment', version: 1, status: 'discovery-refused', applicationSupport: 'unverified', verified: false, readiness: ['source-uninspected', ...unverified], source: { commit }, sourceEvidence:{status:'unavailable',entries:[]}, reason: { code: error.code, message: error.message }, evidence: error.evidence });
  }
  const summary = {
    kind: 'RepositorySupportAssessment', version: 1, applicationSupport: 'unverified', verified: false, readiness: ['source-inspected', ...unverified],
    source: discovery.source, discoveryDigest: discovery.capsule?.discoveryDigest,
    sourceEvidence: candidateSourceEvidence(discovery),
    detected: {
      runtimes: discovery.runtimeCandidates.map(item => ({ id: item.id, runtime: item.runtime, confidence: item.confidence })),
      starts: discovery.startCandidates.map(item => ({ id: item.id, kind: item.kind, confidence: item.confidence })),
      state: discovery.stateCandidates.map(item => ({ id: item.id, kind: item.kind })),
      boundaries: discovery.boundaryCandidates.map(item => ({ id: item.id, kind: item.kind, semantics: item.semantics })),
    },
    uncertainties: discovery.uncertainties.map(item => ({ code: item.code, message: item.message, evidence: item.evidence })),
  };
  if (discovery.status !== 'proposed') return Object.freeze({ ...summary, status: 'discovery-refused', reason: { code: 'DISCOVERY_REFUSED', message: 'Pinned source discovery refused this repository.' }, refusals: discovery.refusals });
  const targetReasons = (admissionCode, admittedRuntimeId) => {
    const shared = [
      ...(discovery.runtimeCandidates.length !== 1 ? ['MULTIPLE_RUNTIME_CANDIDATES'] : []),
      ...(discovery.startCandidates.length !== 1 ? ['START_SELECTION_REQUIRED'] : []),
      ...(discovery.stateCandidates.length ? ['STATE_RESOLUTION_REQUIRED'] : []),
      ...(discovery.boundaryCandidates.length ? ['BOUNDARY_RESOLUTION_REQUIRED'] : []),
      ...discovery.uncertainties.map(item => item.code),
      ...(admissionCode ? [admissionCode] : []),
    ];
    return discovery.runtimeCandidates.map(item => ({
      runtimeId: item.id, runtime: item.runtime,
      preflight: item.id === admittedRuntimeId ? 'admitted' : 'measurement-required',
      reasonCodes: item.id === admittedRuntimeId ? [] : [...new Set([...shared, ...(item.measuredDiscoveryRequired ? ['RUNTIME_MEASUREMENT_REQUIRED'] : [])])].sort(),
    }));
  };
  try {
    const admission = deriveAutonomousAdmission(discovery);
    return Object.freeze({ ...summary, status: 'preflight-admitted', route: admission.mode, selection: admission.evidence, targets: targetReasons(null, admission.declaration.runtimeId), nextAction: 'materialize-and-verify', statement: 'The pinned source has one admissible execution proposal. Build, runtime behavior, and application support have not been verified.' });
  } catch (error) {
    if (!(error instanceof AdmissionRefusal)) throw error;
    return Object.freeze({ ...summary, status: 'measurement-required', reason: { code: error.code, message: error.message }, targets: targetReasons(error.code), nextAction: 'measured-discovery', statement: 'Static intake cannot establish one closed execution proposal. Measured discovery and later runtime proof are required.' });
  }
}
