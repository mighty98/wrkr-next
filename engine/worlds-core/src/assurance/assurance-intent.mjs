import {validateRustDefinitionSurvivalInput} from '@thewrkr/worlds-contracts/rust-definition-survival';
import {validateGoSourceRepairBasis} from '@thewrkr/worlds-contracts/go-source-repair';
import { canonicalAssuranceJson, assuranceDigest } from "@thewrkr/worlds-contracts/assurance-json";
import { FIDELITY_BOUNDARIES } from "@thewrkr/worlds-contracts/world-fidelity";
import {validateGoNativeEvaluationInput} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import { storageSeedRecords, syntheticCredentialHash } from "@thewrkr/worlds-contracts/storage-world";
import { syntheticServiceProofAuthObjects } from "@thewrkr/worlds-contracts/service-proof-auth";
export { canonicalAssuranceJson, assuranceDigest } from "@thewrkr/worlds-contracts/assurance-json";

const DIGEST = /^sha256:[a-f0-9]{64}$/i;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/;
const ROLE = new Set(["setup", "trigger", "observation", "oracle", "assertion", "cleanup"]);
const FIDELITY = new Set(FIDELITY_BOUNDARIES);
const CODE = new Set(["none", "extracted", "executed"]);

function plain(value) { return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }

/**
 * Verify the narrow, portable message from QA before it can select a source,
 * runtime, command, provider, secret, or host path.  The product plane may
 * describe proof meaning; only the wrkr may turn that meaning into an
 * isolated execution recipe.
 */
export function verifyAssuranceProofIntent(intent, { revision, proofNodeIds } = {}) {
  if (!plain(intent) || Object.keys(intent).some(key => !["schemaVersion", "kind", "graphDigest", "revision", "nodes", "digest", "acquisitionBasis"].includes(key))) throw new Error("Assurance proof intent has unsupported fields");
  const prerequisite=intent.schemaVersion===2;
  if(prerequisite){if(intent.kind!=="qa-evidence-acquisition-intent"||Object.hasOwn(intent,'graphDigest'))throw Error('Prerequisite acquisition cannot assert a graph');validateGoSourceRepairBasis(intent.acquisitionBasis);}
  else if(Object.hasOwn(intent,'acquisitionBasis'))throw Error('Legacy intent cannot assert a prerequisite basis');
  if ((!prerequisite&&(intent.schemaVersion !== 1 || typeof intent.graphDigest !== "string" || !DIGEST.test(intent.graphDigest))) || !["qa-proof-intent", "qa-evidence-acquisition-intent"].includes(intent.kind) || typeof intent.revision !== "string" || intent.revision !== revision || !Array.isArray(intent.nodes) || !DIGEST.test(intent.digest)) throw new Error("Assurance proof intent has an invalid identity");
  if (Buffer.byteLength(canonicalAssuranceJson(intent)) > 512 * 1024) throw new Error("Assurance proof intent exceeds its byte limit");
  const ids = new Set();
  for (const node of intent.nodes) {
    if (!plain(node) || Object.keys(node).some(key => !["id", "role", "driverId", "component", "fidelity", "code", "dependsOn", "input"].includes(key)) || !ID.test(node.id) || !ROLE.has(node.role) || !ID.test(node.driverId) || !ID.test(node.component) || !FIDELITY.has(node.fidelity) || !CODE.has(node.code) || !Array.isArray(node.dependsOn) || node.dependsOn.some(value => !ID.test(value)) || ids.has(node.id)) throw new Error("Assurance proof intent has an invalid node");
    const requestAuth = ["http-service", "repository-runtime"].includes(node.driverId)
      ? syntheticServiceProofAuthObjects(node.input) : new Set();
    assertSafeJson(node.input, 0, storageSeedRecords(node.input), requestAuth);
    ids.add(node.id);
  }
  if (!Array.isArray(proofNodeIds) || proofNodeIds.length !== ids.size || new Set(proofNodeIds).size !== ids.size || proofNodeIds.some(id => !ids.has(id))) throw new Error("Assurance proof intent does not cover the requested nodes");
  if (intent.kind === "qa-evidence-acquisition-intent") {
    validateAcquisition(intent.nodes, revision);
    if(prerequisite&&intent.nodes[0].input.baselineNodeDigest!==intent.acquisitionBasis.baselineNodeDigest)throw Error('Prerequisite baseline differs');
  }
  else validateGraph(intent.nodes);
  const { digest, ...body } = intent;
  if (assuranceDigest(body) !== digest) throw new Error("Assurance proof intent integrity check failed");
  return Object.freeze(structuredClone(intent));
}

// This branch authorizes retained static evidence delivery only. It supplies no
// trigger, oracle, assertion, runtime observation, or product proof success.
function validateAcquisition(nodes, revision) {
  const node=nodes[0],input=node?.input;
  if(nodes.length!==1||node.role!=="observation"||!["go-compiler-evidence","go-native-evaluation","rust-definition-survival"].includes(node.driverId)||node.code!=="extracted"||node.fidelity!=="real"||node.dependsOn.length!==0)throw new Error("Evidence acquisition requires one static observation");
  if(node.driverId==='rust-definition-survival'){validateRustDefinitionSurvivalInput(input);return;}
  if(node.driverId==='go-native-evaluation'){
    validateGoNativeEvaluationInput(input);
    if(input.revision!==revision)throw new Error("Evidence acquisition revision differs");
    return;
  }
  const selector=input?.catalog!==undefined?'catalog':input?.compilerUnits!==undefined?'compilerUnits':input?.carrierOwners!==undefined?'carrierOwners':input?.effectRoots!==undefined?'effectRoots':input?.directory!==undefined?'directory':'owners',names=input?.[selector];
  if(!plain(input)||Object.keys(input).length!==(input.staticAcquisitionGeneration===undefined?3:4)||!["revision","baselineNodeDigest",selector,...(input.staticAcquisitionGeneration===undefined?[]:["staticAcquisitionGeneration"])].every(key=>Object.hasOwn(input,key))||input.staticAcquisitionGeneration!==undefined&&(!plain(input.staticAcquisitionGeneration)||Object.keys(input.staticAcquisitionGeneration).sort().join(',')!=='implementationDigest,version'||input.staticAcquisitionGeneration.version!==1||!/^sha256:[a-f0-9]{64}$/.test(input.staticAcquisitionGeneration.implementationDigest))||input.revision!==revision||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)||typeof input.baselineNodeDigest!=="string"||!/^sha256:[a-f0-9]{64}$/.test(input.baselineNodeDigest)||!(selector==='catalog'?input.catalog===true:selector==='carrierOwners'?validCarrierOwners(names):selector!=='directory'?Array.isArray(names)&&names.length>0&&names.length<=32&&new Set(names).size===names.length&&names.every(owner=>(selector!=='compilerUnits'||/^sha256:[a-f0-9]{64}$/.test(owner))&&typeof owner==="string"&&owner&&Buffer.byteLength(owner)<=2048&&!/[\x00\r\n]/u.test(owner)):plain(input.directory)&&Object.keys(input.directory).sort().join(',')==='offset,pageCount'&&Number.isSafeInteger(input.directory.offset)&&input.directory.offset>=0&&input.directory.offset%32===0&&Number.isSafeInteger(input.directory.pageCount)&&input.directory.pageCount>=1&&input.directory.pageCount<=256))throw new Error("Evidence acquisition input is invalid");
}

function validCarrierOwners(units){
 if(!Array.isArray(units)||!units.length||units.length>32)return false;
 const seen=new Set();for(const unit of units){
  const safeText=value=>typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=2048&&!/[\x00\r\n]/u.test(value);
  if(!plain(unit)||Object.keys(unit).sort().join(',')!=='entryId,fileDigest,owner,path,source'||!['compiler','dependency-effects','repository-effects'].includes(unit.source)||!safeText(unit.owner)||!unit.owner.includes('#')||!safeText(unit.path)||unit.path.startsWith('/')||/[\\]/u.test(unit.path)||unit.path.split('/').some(part=>!part||part==='.'||part==='..')||!/^sha256:[a-f0-9]{64}$/u.test(unit.fileDigest)||!(unit.source==='compiler'?typeof unit.entryId==='string'&&/^[a-f0-9]{64}$/u.test(unit.entryId):unit.entryId===null))return false;
  const identity=JSON.stringify([unit.source,unit.owner]);if(seen.has(identity))return false;seen.add(identity);
 }return true;
}

function assertSafeJson(value, depth = 0, seeds = new Set(), requestAuth = new Set()) {
  if (depth > 32) throw new Error("Assurance proof intent JSON nesting is excessive");
  if (requestAuth.has(value)) return;
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Proof intent numbers must be finite");
  if (value === null || ["boolean", "number", "string"].includes(typeof value)) return;
  if (Array.isArray(value)) { value.forEach(item => assertSafeJson(item, depth + 1, seeds, requestAuth)); return; }
  if (!plain(value)) throw new Error("Assurance proof intent input must be plain JSON");
  for (const [key, item] of Object.entries(value)) {
    if (/(?:secret|token|password|credential|authorization|api[-_]?key)/i.test(key)) {
      // A proof may name a prior in-process capture or an engine-generated
      // placeholder, but it can never transport credential material itself.
      if (key === "authorizationFrom" && typeof item === "string" && ID.test(item)) continue;
      if (typeof item === "string" && /^{{value:[A-Za-z][A-Za-z0-9_.-]{0,63}}}$/.test(item)) continue;
      // A seeded record's hashed-credential column may hold a well-formed one-way hash, never the credential.
      if (seeds.has(value) && syntheticCredentialHash(key, item)) continue;
      throw new Error("Assurance proof intent cannot carry credentials");
    }
    assertSafeJson(item, depth + 1, seeds, requestAuth);
  }
}

function validateGraph(nodes) {
  if (!nodes.length || nodes.length > 1024) throw new Error("Proof intent requires a bounded nonempty graph");
  const byId = new Map(nodes.map(node => [node.id, node]));
  const ancestors = new Map(), visiting = new Set();
  function visit(id) {
    if (ancestors.has(id)) return ancestors.get(id);
    if (visiting.has(id)) throw new Error("Proof intent contains a dependency cycle");
    const node = byId.get(id);
    if (!node) throw new Error("Proof intent contains an unknown dependency");
    if (new Set(node.dependsOn).size !== node.dependsOn.length) throw new Error("Proof intent contains duplicate dependencies");
    visiting.add(id);
    const result = new Set();
    for (const dependency of node.dependsOn) {
      result.add(dependency);
      for (const ancestor of visit(dependency)) result.add(ancestor);
    }
    visiting.delete(id); ancestors.set(id, result);
    return result;
  }
  for (const node of nodes) visit(node.id);
  const triggers = nodes.filter(node => node.role === "trigger");
  const oracles = nodes.filter(node => node.role === "oracle");
  if (!triggers.length || !oracles.length) throw new Error("Proof requires a product trigger and independent oracle");
  for (const oracle of oracles) if (triggers.some(node => ancestors.get(oracle.id).has(node.id))) throw new Error("Proof oracle depends on its product trigger");
  if (!nodes.some(node => node.role === "assertion" && triggers.some(trigger => ancestors.get(node.id).has(trigger.id)) && oracles.some(oracle => ancestors.get(node.id).has(oracle.id)))) throw new Error("Proof assertion must compare a trigger with an independent oracle");
  function references(value, allowed) {
    if (Array.isArray(value)) { for (const item of value) references(item, allowed); return; }
    if (!plain(value)) return;
    if (Object.hasOwn(value, "$from")) {
      if (typeof value.$from !== "string" || !allowed.has(value.$from) || Object.keys(value).some(key => key !== "$from" && key !== "path") || (value.path !== undefined && (!Array.isArray(value.path) || value.path.some(key => !(typeof key === "string" || Number.isSafeInteger(key) && key >= 0) || ["__proto__", "prototype", "constructor"].includes(key))))) throw new Error("Proof input reference must name a declared dependency and safe path");
      return;
    }
    for (const item of Object.values(value)) references(item, allowed);
  }
  for (const node of nodes) references(node.input, ancestors.get(node.id));
  const provenanceCache = new Map();
  function inputReferences(value, result = new Set()) {
    if (Array.isArray(value)) { for (const item of value) inputReferences(item, result); }
    else if (plain(value)) {
      if (Object.hasOwn(value, "$from")) result.add(value.$from);
      else for (const item of Object.values(value)) inputReferences(item, result);
    }
    return result;
  }
  function provenance(id) {
    if (provenanceCache.has(id)) return provenanceCache.get(id);
    const node = byId.get(id), result = new Set();
    if (!node) return result;
    if (node.role === "trigger" && node.code !== "none") result.add("product");
    if (node.role === "oracle") result.add("oracle");
    // A projected value inherits only the values it actually references. A
    // declared-but-unused trigger dependency cannot turn a constant into proof.
    const dependencies = node.driverId === "value" ? inputReferences(node.input) : new Set(node.dependsOn);
    for (const dependency of dependencies) for (const kind of provenance(dependency)) result.add(kind);
    provenanceCache.set(id, result); return result;
  }
  for (const node of nodes.filter(node => ["world-stage", "world-port", "world-history"].includes(node.driverId))) {
    const execution = node.input?.execution;
    const origin = plain(execution) && typeof execution.$from === "string" ? byId.get(execution.$from) : null;
    if (!origin || origin.role !== "trigger" || origin.driverId !== "world-slice" || origin.code !== "executed" || execution.path?.length) throw new Error("World observations require an intact executed world trigger receipt");
  }
  for (const node of nodes.filter(node => ["equal", "service-match"].includes(node.driverId))) {
    const actual = node.input?.actual, expected = node.input?.expected;
    if (typeof actual !== "string" || typeof expected !== "string" || actual === expected || !node.dependsOn.includes(actual) || !node.dependsOn.includes(expected) || !provenance(actual).has("product") || !provenance(expected).has("oracle") || provenance(expected).has("product")) throw new Error("Equality proof must compare observed product output with an independent oracle value");
  }

}
