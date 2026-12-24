import { assuranceDigest } from "./assurance-json.mjs";
import { validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitWorldPlan } from "./world-plan.mjs";
import { validateWorldExecutionReceipt } from "./world-receipt.mjs";
import { cutFidelity } from "./world-fidelity.mjs";
import { calibrationBindsCut, validateNetworkCalibrationReceipt } from "./network-calibration.mjs";

/**
 * The network tier of a controlled world, as every consumer reads it.
 *
 * A network world installs network cuts only, through one mechanism: private
 * DNS that sends each admitted authority to the world's gateway. Each cut is
 * answered by one network model, and the model's kind fixes the receipt basis
 * (and so, through world-fidelity, the most a cut can claim): a model-authored
 * state machine is synthetic, a catalogue emulator is an emulator, and a
 * recorded exchange is a replay. Nothing in a plan or receipt can choose
 * otherwise.
 */
export const NETWORK_WORLD_MECHANISMS = Object.freeze({ network: "dns-gateway" });
export const NETWORK_MODEL_BASIS = Object.freeze({ "state-machine": "synthetic", emulator: "emulator", replay: "replay" });

/**
 * Admit a plan as a network world: the world plan admission with the network
 * mechanism only, and nothing of another tier. Process inputs, controls, the
 * clock and randomness are installed by their own tiers, never by the network
 * gateway, so a network world plan that carries them is refused.
 */
export function admitNetworkWorldPlan(plan, inventory) {
  const admission = admitWorldPlan(plan, inventory, NETWORK_WORLD_MECHANISMS);
  const { inputs, controls, clock, randomSeed, cuts } = admission.plan;
  if (inputs.arguments.length || inputs.argv.length || Object.keys(inputs.env).length || inputs.files.length || inputs.stdin !== null || controls !== null || clock !== null || randomSeed !== null)
    throw new Error("A network world installs network cuts only; process inputs, controls, clock and randomness belong to their own tiers.");
  if (!cuts.length) throw new Error("A network world needs at least one network cut.");
  networkWorldBindings(admission, inventory);
  return admission;
}

/**
 * The configuration keys an admitted network world sets: for every cut whose
 * candidate carries bindings, each key and the value that names that cut's
 * authority. The world owns the process environment, so the installer sets
 * exactly these and nothing may set them otherwise. One key bound to two
 * values is refused.
 */
export function networkWorldBindings(admission, inventoryValue) {
  const inventory = validateBoundaryInventory(inventoryValue);
  if (admission?.inventoryDigest !== inventory.digest) throw new Error("Network world bindings are read from the inventory the world was admitted for.");
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  const keys = new Map();
  const bindings = admission.plan.cuts.flatMap((cut) => (candidates.get(cut.candidateId).bindings ?? []).map((binding) => {
    const seen = keys.get(binding.key);
    if (seen !== undefined && seen !== binding.value) throw new Error(`A network world cannot bind ${binding.key} to two authorities.`);
    keys.set(binding.key, binding.value);
    return { cutId: cut.candidateId, source: binding.source, key: binding.key, value: binding.value };
  }));
  return freeze(bindings.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : left.cutId < right.cutId ? -1 : 1));
}

/** Refuses another tier's environment setting a key the network world binds. */
export function assertNetworkBindingsUnshadowed(bindings, environment, label = "The world") {
  for (const binding of bindings) if (Object.hasOwn(environment ?? {}, binding.key)) throw new Error(`${label} sets ${binding.key}, which the network world binds to its stand-in.`);
}

/**
 * Re-admit a network world from the plan and inventory the proof was asked to
 * run, and check the evidence an adapter returned for it: the receipt must be
 * for exactly that admission, every route must be one admitted cut served by
 * the model kind the plan named, and every cut's basis must be the basis that
 * model kind has. A cut that claims a calibration must carry, in
 * `calibrations`, the calibration receipt it names: a calibrated receipt of
 * exactly the stand-in that served it, probing every operation it admitted,
 * valid until the time the cut claims. Returns the admission, the validated
 * receipt and the calibrations.
 */
export function validateNetworkWorldEvidence(evidence, { plan, inventory }) {
  if (!record(evidence)) throw new Error("Network world evidence is invalid.");
  const fields = ["kind", "version", "admittedDigest", "planDigest", "inventoryDigest", "routes", "trust", "receipt", "gatewayLogDigest"];
  exact(evidence, Object.hasOwn(evidence, "calibrations") ? [...fields, "calibrations"] : fields, "network world evidence");
  if (evidence.kind !== "WorldsNetworkWorldEvidence" || evidence.version !== 1) throw new Error("Network world evidence kind or version is invalid.");
  const admission = admitNetworkWorldPlan(plan, inventory);
  if (evidence.planDigest !== admission.planDigest || evidence.inventoryDigest !== admission.inventoryDigest) throw new Error("Network world evidence is for a different plan or inventory.");
  if (!digest(evidence.admittedDigest) || !digest(evidence.gatewayLogDigest)) throw new Error("Network world evidence digests are invalid.");
  const receipt = validateWorldExecutionReceipt(evidence.receipt, admission);
  const models = new Map(admission.plan.networkModels.map((model) => [model.id, model]));
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  if (!Array.isArray(evidence.routes) || evidence.routes.length !== admission.plan.cuts.length) throw new Error("Network world evidence must carry one route per admitted cut.");
  const routes = new Map();
  for (const route of evidence.routes) {
    if (!record(route)) throw new Error("Network world route is invalid.");
    const cut = admission.plan.cuts.find((item) => item.candidateId === route.cutId);
    if (!cut || routes.has(route.cutId)) throw new Error(`Network world route ${String(route.cutId)} is not one admitted cut.`);
    const { coordinate, bindings = [] } = candidates.get(cut.candidateId);
    // A route of a bound cut names the keys it set: exactly its candidate's bindings.
    exact(route, ["cutId", "authority", "protocol", "model", "artifactDigest", ...(bindings.length ? ["bindings"] : [])], "network world route");
    if (bindings.length && assuranceDigest(route.bindings) !== assuranceDigest(bindings)) throw new Error(`Network world route ${route.cutId} did not set exactly its cut's bindings.`);
    if (route.authority !== coordinate.authority || route.protocol !== coordinate.protocol) throw new Error(`Network world route ${route.cutId} does not serve its cut's authority.`);
    if (route.model !== models.get(cut.controlId).kind || !digest(route.artifactDigest)) throw new Error(`Network world route ${route.cutId} is not served by the model its plan named.`);
    routes.set(route.cutId, route);
  }
  const offered = evidence.calibrations ?? [];
  if (!Array.isArray(offered) || offered.length > admission.plan.cuts.length) throw new Error("Network world calibrations must be a list of at most one receipt per cut.");
  const calibrations = new Map(offered.map((item) => { const checked = validateNetworkCalibrationReceipt(item); return [checked.digest, checked]; }));
  const cited = new Set();
  for (const cut of receipt.cuts) {
    const route = routes.get(cut.candidateId);
    if (cut.basis !== NETWORK_MODEL_BASIS[route.model]) throw new Error(`Network cut ${cut.candidateId} claims a basis its model kind does not have.`);
    if (cut.calibration === null) continue;
    const calibration = calibrations.get(cut.calibration.receiptDigest);
    const operations = admission.plan.cuts.find((item) => item.candidateId === cut.candidateId).operations;
    if (!calibration || calibration.validUntil !== cut.calibration.validUntil || !calibrationBindsCut(calibration, { authority: route.authority, protocol: route.protocol, model: route.model, artifactDigest: route.artifactDigest, operations }))
      throw new Error(`Network cut ${cut.candidateId} claims a calibration no carried receipt gives its stand-in.`);
    cited.add(calibration.digest);
  }
  if (cited.size !== calibrations.size) throw new Error("Network world evidence carries a calibration no cut claims.");
  if (!record(evidence.trust) || evidence.trust.kind !== "WorldsNetworkTrustInjection" || !Array.isArray(evidence.trust.findings)) throw new Error("Network world evidence must carry its CA trust injection.");
  const observations = Object.fromEntries(admission.plan.cuts.map((cut) => [cut.candidateId, candidates.get(cut.candidateId).observation ?? null]));
  return freeze({ admission, receipt, routes: [...routes.values()], trust: structuredClone(evidence.trust), calibrations: [...calibrations.values()], observations, followUps: networkFollowUps(receipt.escapes, inventory), digest: assuranceDigest({ planDigest: admission.planDigest, receiptDigest: receipt.digest }) });
}

/**
 * The outcome of each network cut, read only from the receipt at `now`. A cut
 * is satisfied when it was installed, answered every operation it admitted
 * (nothing unused) and refused nothing (nothing unexpected). Every escape is
 * an open gap: the world denied a crossing it did not model.
 */
export function networkCutOutcomes(validated, now) {
  const cuts = validated.receipt.cuts.map((cut) => {
    const route = validated.routes.find((item) => item.cutId === cut.candidateId);
    const reasons = [
      ...(cut.installed ? [] : ["not-installed"]),
      ...(cut.installed && cut.calls === 0 ? ["never-called"] : []),
      ...cut.unused.map((item) => `unused:${item.operation}`),
      ...cut.unexpected.map((item) => `unexpected:${item.operation}:${item.reason}`),
    ];
    return freeze({ candidateId: cut.candidateId, authority: route.authority, protocol: route.protocol, model: route.model, basis: cut.basis, fidelity: cutFidelity(cut, now), calls: cut.calls, satisfied: reasons.length === 0, reasons, bindings: (route.bindings ?? []).map(({ key, value }) => ({ key, value })), observation: validated.observations?.[cut.candidateId] ?? null });
  });
  const gaps = validated.receipt.escapes.map((escape) => freeze({ code: "network-escape", coordinate: escape.coordinate, disposition: escape.disposition, attempts: escape.attempts, detail: escapeDetail(escape) }));
  return freeze({ cuts, gaps, trustFindings: validated.trust.findings, followUps: validated.followUps });
}

/** Inventory gap codes of endpoints discovery saw but could not prove an authority for. */
export const NETWORK_ENDPOINT_GAP_CODES = Object.freeze([
  "network-authority-dynamic", "network-authority-from-environment", "network-authority-from-remote-config", "network-authority-ip-literal", "network-binding-unbindable",
]);
const FOLLOW_UP_CALLERS = 8;

/**
 * What to review after a run: one follow-up per escape, naming the authority
 * the world observed and refused, how often, and the source sites that may
 * have made the call (an endpoint gap whose detail names that host is
 * `named`; otherwise every endpoint gap is a `possible` caller). An authority
 * the inventory already proves names its candidate (the plan left it uncut)
 * and the lines that prove it. A follow-up
 * never changes the run it came from: the escape stays a gap of that run. A
 * later proof can cut the authority only once discovery proves it, for
 * example from the configuration key the reviewed caller reads.
 */
export function networkFollowUps(escapes, inventoryValue) {
  const inventory = validateBoundaryInventory(inventoryValue);
  const endpointGaps = inventory.gaps.filter((gap) => NETWORK_ENDPOINT_GAP_CODES.includes(gap.code) && gap.anchors.length);
  const proven = new Map(inventory.candidates.filter((candidate) => candidate.tier === "network").map((candidate) => [`${candidate.coordinate.protocol} ${candidate.coordinate.authority}`, candidate]));
  return freeze(escapes.filter((escape) => escape.coordinate.kind === "network").map((escape) => {
    const { protocol, authority } = escape.coordinate;
    // An authority the inventory already proves needs no review of its caller: the plan left it uncut.
    const candidate = proven.get(`${protocol} ${authority}`) ?? (protocol === "tls" ? proven.get(`https ${authority}`) ?? proven.get(`grpc ${authority}`) : undefined);
    if (candidate) return { protocol, authority, attempts: escape.attempts, evidenceDigest: escape.evidenceDigest, candidateId: candidate.id, callers: candidate.anchors.slice(0, FOLLOW_UP_CALLERS).map((anchor) => ({ code: "network-candidate", path: anchor.path, line: anchor.startLine, match: "named" })) };
    const host = authority.slice(0, authority.lastIndexOf(":"));
    // A detail names the host exactly, or a suffix it ends with (`*.api.example.com`, `.api.example.com`).
    const names = (detail) => (detail.toLowerCase().match(/[a-z0-9*][a-z0-9*.-]*\.[a-z0-9-]+/gu) ?? []).concat(detail.toLowerCase().match(/\.[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+/gu) ?? [])
      .some((token) => token === host || ((token.startsWith("*.") || token.startsWith(".")) && host.endsWith(token.replace(/^\*/u, ""))));
    const named = endpointGaps.filter((gap) => names(gap.detail));
    const callers = (named.length ? named.map((gap) => [gap, "named"]) : endpointGaps.map((gap) => [gap, "possible"]))
      .flatMap(([gap, match]) => gap.anchors.map((anchor) => ({ code: gap.code, path: anchor.path, line: anchor.startLine, match }))).slice(0, FOLLOW_UP_CALLERS);
    return { protocol, authority, attempts: escape.attempts, evidenceDigest: escape.evidenceDigest, candidateId: null, callers };
  }));
}

function escapeDetail({ coordinate, attempts }) {
  if (coordinate.protocol !== "icmp") return `The world denied ${attempts} ${coordinate.protocol} crossing(s) to ${coordinate.authority}, which no admitted cut models.`;
  const index = coordinate.authority.lastIndexOf(":");
  return `The world denied ${attempts} ICMP type ${coordinate.authority.slice(index + 1)} message(s) to ${coordinate.authority.slice(0, index)}, which no admitted cut models.`;
}

function digest(value) { return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value); }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
