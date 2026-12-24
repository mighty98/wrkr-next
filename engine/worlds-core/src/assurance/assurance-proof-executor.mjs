import {requestHttpSourceSet,httpSourceSetScopes} from '@thewrkr/worlds-contracts/http-source-set';
import {adapterEvidenceStep,adapterEvidenceDiagnostic} from '@thewrkr/worlds-core/evidence/adapter-evidence-diagnostic';
import {compilerFailureDiagnostic} from '@thewrkr/worlds-core/core/compiler-failure-diagnostic';
import {validateGoSourceRepairBasis,goCompilerSourceRepairContext,planGoCompilerSourceRepair} from '@thewrkr/worlds-contracts/go-source-repair';
import {validateGoCompilerProjectionPages,assembleGoCompilerProjectionPages} from '@thewrkr/worlds-contracts/go-compiler-projection-pages';
import {validateCompilerClosurePage,partitionCompilerClosureBatches,completedCompilerClosure} from '@thewrkr/worlds-contracts/compiler-evidence-closure';
import {deriveGoEvaluationAttemptIndex,validateGoEvaluationAttemptIndex} from '@thewrkr/worlds-core/go/go-evaluation-attempt-index';
import {deriveGoStartupAttemptIndex,validateGoStartupAttemptIndex} from '@thewrkr/worlds-core/go/go-startup-attempt-index';
import {publishCompilerEvidenceSupplement,readCompilerEvidenceSupplement} from '@thewrkr/worlds-contracts/compiler-supplement-transport';
import {compilerSupplementLimits,validateCompilerSupplementManifest,createCompilerSupplementBaselineValidator} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {workerResourceFailure} from '@thewrkr/worlds-contracts/worker-resource-failure';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {MODULE_WORLD_LANGUAGES, moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {rebindModuleWorld} from '@thewrkr/worlds-contracts/module-world';
import { assuranceDigest, verifyAssuranceProofIntent } from "@thewrkr/worlds-core/assurance/assurance-intent";
import {readAdapterEvidence,prepareAdapterEvidence,sealPreparedAdapterEvidence,adapterEvidenceLimits} from '@thewrkr/worlds-core/evidence/adapter-evidence';

function retentionSignal(signal){return AbortSignal.any([AbortSignal.timeout(120000),...(signal?[signal]:[])]);}
function awaitRetention(operation,signal){
  signal?.throwIfAborted();return new Promise((resolve,reject)=>{let done=false;const finish=(ok,value)=>{if(done)return;done=true;signal?.removeEventListener('abort',abort);ok?resolve(value):reject(value);},abort=()=>finish(false,signal.reason??new Error('Retention cancelled'));signal?.addEventListener('abort',abort,{once:true});Promise.resolve().then(operation).then(value=>finish(true,value),error=>finish(false,error));});
}
const validateSupplement=value=>value?.kind==='GoCompilerEvidenceClosurePage'?validateCompilerClosurePage(value):validateCompilerSupplementManifest(value);
const sourceRetentionScope=source=>({tenantId:source.tenantId,repositoryId:source.repositoryId,sourceAccessRef:source.sourceAccessRef,...(source.grantGeneration===undefined?{}:{grantGeneration:source.grantGeneration})});
const validRetentionOutcome=value=>value&&['retained','already-retained','unavailable','not-applicable'].includes(value.status)&&Object.keys(value).every(key=>['status','reason','recordCount','recordDigest'].includes(key))&&(value.reason===undefined||typeof value.reason==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(value.reason))&&(value.recordCount===undefined||Number.isSafeInteger(value.recordCount)&&value.recordCount>=0)&&(value.recordDigest===undefined||/^sha256:[a-f0-9]{64}$/.test(value.recordDigest));
async function materializeRetainedCompilerPages(evidence,read,signal){
  if(evidence?.compilerCallsPages===undefined)return evidence;
  if(evidence.compilerCalls!==undefined)throw Error('Retained compiler evidence has both inline and paged projections');
  const manifest=validateGoCompilerProjectionPages(evidence.compilerCallsPages),pages=[];
  for(const page of manifest.pages){signal?.throwIfAborted();pages.push(await read(page.objectDigest,signal));}
  const compilerCalls=assembleGoCompilerProjectionPages(manifest,pages),{compilerCallsPages,...rest}=evidence;
  return {...rest,compilerCalls};
}

async function publishCompilerSupplements({adapter,evidence,baselineEvidence=evidence,adapterReference,seal,read,signal}){
  if(typeof adapter?.evidenceSupplements!=='function')return {};
  if(typeof read!=='function')return {compilerSupplementDelivery:{version:1,status:'unavailable',published:0,reason:'retained-storage-unavailable'}};
  const refs=[],closureBatches=[],closureObjects=new Map(),requestedKeys=new Set(),admittedKeys=new Set();let closureBytes=0,terminal,iterator,validateBinding;
  const active=retentionSignal(signal);
  try{
    const stream=await awaitRetention(()=>adapter.evidenceSupplements({evidence,baselineEvidence,adapterReference,signal:active}),active);
    if(stream===undefined)return {};
    iterator=stream?.[Symbol.asyncIterator]?.()??stream?.[Symbol.iterator]?.();
    if(!iterator)throw Error('Supplement publication stream is unavailable');
    for(let count=0;;count++){
      const next=await awaitRetention(()=>iterator.next(),active);if(next.done)break;
      const entry=next.value;
      if(terminal||count>32||!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).length!==1)throw Error('Invalid supplement publication stream');
      if(Object.hasOwn(entry,'plan')){
        if(refs.length>=32)throw Error('Supplement publication bound exceeded');
        const manifest=validateSupplement(entry.plan?.manifest);validateBinding??=createCompilerSupplementBaselineValidator(baselineEvidence);validateBinding(manifest.binding);
        if(manifest.binding.baselineEvidenceDigest!==assuranceDigest(baselineEvidence)||adapterReference.adapterEvidenceStored!==true)throw Error('Supplement baseline is not sealed');
        if(manifest.kind!=='GoCompilerEvidenceClosurePage'){
          for(const outcome of manifest.outcomes){requestedKeys.add(outcome.unitKey);if(outcome.status==='admitted')admittedKeys.add(outcome.unitKey);}
        }
        if(manifest.kind==='GoCompilerEvidenceClosurePage'){
          for(const row of [...manifest.headers,...manifest.units]){if(closureObjects.has(row.payloadDigest)){if(closureObjects.get(row.payloadDigest)!==row.payloadBytes)throw Error('Closure object byte identity differs');continue;}closureObjects.set(row.payloadDigest,row.payloadBytes);closureBytes+=row.payloadBytes;}
          if(closureBytes>33554432)throw Error('Closure publication aggregate bound exceeded');
        }
        const reference=await awaitRetention(()=>publishCompilerEvidenceSupplement(entry.plan,{seal,signal:active}),active);
        const batch=await readCompilerEvidenceSupplement(reference,{read,signal:active,expectedBinding:manifest.binding});
        if(manifest.kind==='GoCompilerEvidenceClosurePage')closureBatches.push(batch);
        refs.push(reference);
      }else if(Object.hasOwn(entry,'delivery')){
        const d=entry.delivery;
        if(!d||Object.keys(d).some(k=>!['version','status','reason'].includes(k))||d.version!==1||!['complete','partial','unavailable'].includes(d.status)||(d.reason!==undefined&&(typeof d.reason!=='string'||!/^[a-z][a-z0-9-]{0,63}$/.test(d.reason)))||d.status==='unavailable'&&refs.length)throw Error('Invalid supplement delivery outcome');
        const closurePartition=partitionCompilerClosureBatches(closureBatches);
        for(const group of closurePartition.closureGroups)for(const key of completedCompilerClosure(group).rootUnitKeys)admittedKeys.add(key);
        const partial=closurePartition.pendingClosures.length>0||[...requestedKeys].some(key=>!admittedKeys.has(key));
        terminal={version:1,status:partial&&d.status==='complete'?'partial':d.status,published:refs.length,...(partial&&d.status==='complete'?{reason:'selection-bound'}:d.reason?{reason:d.reason}:{})};
      }else throw Error('Unknown supplement publication entry');
    }
    if(!terminal)throw Error('Supplement publication did not finish');
  }catch(error){
    if(active.aborted)throw error;
    terminal={version:1,status:refs.length?'partial':'unavailable',published:refs.length,reason:'publication-failed'};
  }finally{
    if(iterator?.return){const closing=Promise.resolve().then(()=>iterator.return());closing.catch(()=>{});try{await awaitRetention(()=>closing,active);}catch{}}
  }
  return {...(refs.length?{compilerSupplementRefs:refs}:{}),compilerSupplementDelivery:terminal};
}

const STATUS = new Set(["passed", "diverged", "blocked"]);

// Only fixed worker categories cross the public proof boundary. Raw build
// output, source paths and privateDiagnostic are deliberately never serialized.
const BUILD_FAILURE_ACTIONS = Object.freeze({
  'source-build-cleanup-unconfirmed-at-return':'Inspect the bounded source-build diagnostic and the final request cleanup receipt.',
  'artifact-secret-audit-rejected':'Use a verified owned runtime distribution or remove private key material from the retained artifact.',
  'worker-memory-exhausted':'Retry the pinned build with a larger owned memory lease.',
  'artifact-audit-member-capacity-exceeded':'Increase the bounded artifact member audit capacity.',
  'artifact-audit-capacity-exceeded':'Increase the bounded streaming artifact audit capacity.',
  'repository-lockfile-inconsistent':'Repair the committed dependency lock and select the corrected revision.',
  'worker-storage-exhausted':'Reclaim owned worker storage or increase its storage lease.',
  'worker-control-unavailable':'Restore access to the owned container backend.',
  'build-acquisition-unavailable':'Retry after the owned dependency acquisition path recovers.',
  'repository-build-tool-missing':'Repair the committed build tool declaration or dependency lock.',
  'source-build-diagnostic-required':'Inspect the retained private worker diagnostic to identify the build failure.'
});
/**
 * A world refused as nondeterministic names where its instances differed: as
 * JSON paths of the response, the files and the outside calls, never values.
 */
function worldFailureDiagnostic(error) {
  const differences=error?.details?.differences;
  if(error?.code!=='SERVICE_WORLD_NONDETERMINISTIC'||error.details?.kind!=='service-world-nondeterministic'||!Array.isArray(differences)||differences.length>16||differences.some(item=>typeof item!=='string'||!/^[\x20-\x7e]{1,256}$/u.test(item)))return {};
  return {diagnostic:{kind:'service-world-nondeterministic',differences:[...differences]}};
}
/** A service that stopped before readiness: its exit code, whether it stopped at once, and a bounded, redacted output tail. */
function serviceExitDiagnostic(error) {
  const details=error?.details,exit=details?.exit;
  if(!/^SERVICE_LAUNCH_[A-Z_]+_FAILED$/.test(error?.code??'')||details?.kind!=='service-launch'||!exit||typeof exit!=='object'
    ||!(exit.exitCode===null||Number.isSafeInteger(exit.exitCode))||typeof exit.immediate!=='boolean'||typeof exit.oomKilled!=='boolean'
    ||!Array.isArray(exit.logTail)||exit.logTail.length>12||exit.logTail.some(line=>typeof line!=='string'||!/^[\x20-\x7e\t]{1,200}$/u.test(line)))return {};
  return {diagnostic:{kind:'service-exited',phase:details.phase,exitCode:exit.exitCode,immediate:exit.immediate,oomKilled:exit.oomKilled,logTail:[...exit.logTail],
    ...(exit.immediate?{nextAction:'The service process returned as soon as it started: check that the image runs the built service (a dependency-caching build stage can leave its placeholder binary in place).'}:{})}};
}
function portableBuildFailure(error) {
  const resourceFailure=workerResourceFailure(error?.code);
  if(resourceFailure)return {diagnostic:resourceFailure.details};
  const details=error?.details,category=details?.classification?.kind;
  if(error?.code!=='SOURCE_MATERIALIZATION_FAILED'||!Object.hasOwn(BUILD_FAILURE_ACTIONS,category??'')||!/^sha256:[a-f0-9]{64}$/.test(details?.failureDigest??''))return {};
  return {diagnostic:{category,failureDigest:details.failureDigest,nextAction:BUILD_FAILURE_ACTIONS[category]}};
}

/**
 * the wrkr's execution coordinator for the Resolve assurance protocol.
 * Source resolution and runtime adapters are operator-owned collaborators;
 * the remote request supplies only a bounded proof meaning.  This makes the
 * coordinator reusable by OCI, MicroVM, and future worker backends.
 */
export class AssuranceProofExecutor {
  #jvmSourceDiscovery; #sources; #adapters; #seal; #readEvidence; #surfaces; #resourceDiscovery; #processDiscovery; #moduleDiscovery; #moduleTierDiscovery; #moduleTierLanguages; #networkDiscovery; #storageDiscovery; #networkCalibration; #repositoryAssessment; #buildStorageAdmission;
  constructor({ jvmSourceDiscovery, sourceBroker, adapters, seal = value => assuranceDigest(value), readEvidence, surfaces, resourceDiscovery, processDiscovery, moduleDiscovery, moduleTierDiscovery, moduleTierLanguages = [], networkDiscovery, storageDiscovery, networkCalibration, repositoryAssessment, buildStorageAdmission } = {}) {
    if (!sourceBroker || typeof sourceBroker.resolve !== "function") throw new Error("Assurance executor requires a the wrkr source capability broker");
    if (!adapters || typeof adapters.resolve !== "function") throw new Error("Assurance executor requires an owned runtime adapter registry");
    if (typeof seal !== "function") throw new Error("Assurance executor requires an evidence sealer");
    if(buildStorageAdmission!==undefined){
      const value=buildStorageAdmission;
      if(!value||typeof value.enabled!=='boolean'||(value.enabled?(Object.keys(value).some(k=>!['enabled','policySource','scope','minimumAvailableBytes'].includes(k))||!['daemon-default','operator-explicit'].includes(value.policySource)||value.scope!=='bounded-build-writes'||!Number.isSafeInteger(value.minimumAvailableBytes)||value.minimumAvailableBytes<8*1024**3):(Object.keys(value).some(k=>!['enabled','reason'].includes(k))||value.reason!=='bounded-build-resources-not-configured')))throw Error('Invalid build storage admission capability');
      this.#buildStorageAdmission=Object.freeze({...value});
    }
    if (processDiscovery !== undefined && typeof processDiscovery !== 'function') throw new Error('Process boundary discovery must be a function');
    if (networkDiscovery !== undefined && (typeof networkDiscovery !== 'function' || processDiscovery === undefined)) throw new Error('Network boundary discovery must be a function served alongside process discovery');
    if (moduleTierDiscovery !== undefined && (typeof moduleTierDiscovery !== 'function' || processDiscovery === undefined || !Array.isArray(moduleTierLanguages))) throw new Error('Module tier discovery must be a function served alongside process discovery');
    if (networkCalibration !== undefined && (typeof networkCalibration !== 'function' || networkDiscovery === undefined)) throw new Error('Network calibration must be a function served alongside network discovery');
    if (storageDiscovery !== undefined && (typeof storageDiscovery !== 'function' || processDiscovery === undefined)) throw new Error('Storage boundary discovery must be a function served alongside process discovery');
    if(jvmSourceDiscovery!==undefined&&typeof jvmSourceDiscovery!=="function")throw Error("Java source discovery must be a function");
    this.#jvmSourceDiscovery = jvmSourceDiscovery;
    this.#storageDiscovery = storageDiscovery;
    this.#networkCalibration = networkCalibration;
    if (moduleDiscovery !== undefined && typeof moduleDiscovery !== 'function') throw new Error('Module boundary discovery must be a function');
    this.#moduleDiscovery = moduleDiscovery;
    this.#moduleTierDiscovery = moduleTierDiscovery; this.#moduleTierLanguages = Object.freeze([...moduleTierLanguages]);
    this.#processDiscovery = processDiscovery; this.#networkDiscovery = networkDiscovery; this.#resourceDiscovery = resourceDiscovery; this.#repositoryAssessment = repositoryAssessment; this.#surfaces = surfaces; this.#sources = sourceBroker; this.#adapters = adapters; this.#seal = seal; this.#readEvidence = readEvidence;
  }
  async surface(action,input,options={}) {
    if(!['capability','launch','close','browserLaunch','browserReadDownload','browserClose','browserReconcile','browserActor','browserActorRevoke','deviceCapability','deviceLaunch','deviceAct','deviceClose'].includes(action)||!this.#surfaces)throw new Error('Repository surfaces are unavailable');
    const source=await this.#sources.resolve(input);
    if(input.sourceAccessRef!==source.sourceAccessRef)throw new Error('Repository surface source capability mismatch');
    return this.#surfaces[action](source,input,options);
  }
  async discoverJvmSource(input, options={}) {
    if(typeof this.#jvmSourceDiscovery!=="function")throw Error("Java source authoring is unavailable");
    const source=await this.#sources.resolve(input);
    if(source.sourceAccessRef!==input.sourceAccessRef)throw Error("Java source capability mismatch");
    return this.#jvmSourceDiscovery(source,input,options);
  }
  async discoverModuleResources(input) {
    if(typeof this.#resourceDiscovery !== 'function') throw new Error('Module resource discovery is unavailable');
    const source=await this.#sources.resolve(input);
    if(input.sourceAccessRef!==source.sourceAccessRef)throw new Error('Module resource discovery source capability mismatch');
    return this.#resourceDiscovery(source,input);
  }
  /**
   * The pinned entry's process boundary inventory, the mechanisms that can cut
   * it and the world-author schema; with network discovery, also the network
   * candidates the source proves and the stand-ins this host can admit for them;
   * with storage discovery, also the data stores the source binds through the
   * environment and the pinned engine this host would run for each.
   */
  async discoverBoundaries(input) {
    if (typeof this.#processDiscovery !== 'function') throw new Error('Process boundary discovery is unavailable');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).filter(key => key !== 'observed').sort().join(',') !== 'entryPath,repositoryId,revision,sourceAccessRef,tenantId'
      || typeof input.entryPath !== 'string' || !input.entryPath || input.entryPath.length > 1024 || input.entryPath.startsWith('/') || input.entryPath.includes('\\') || input.entryPath.includes('\0') || input.entryPath.split('/').some(part => !part || part === '.' || part === '..'))
      throw new Error('Invalid process boundary discovery request');
    const source = await this.#sources.resolve(input);
    if (input.sourceAccessRef !== source.sourceAccessRef) throw new Error('Process boundary discovery source capability mismatch');
    const process = this.#processDiscovery(source, { entryPath: input.entryPath });
    // Reviewed observations reach only network discovery, which re-proves their caller sites from the pinned source.
    if (input.observed !== undefined && !this.#networkDiscovery) throw new Error('Reviewed network observations need network discovery');
    // A module adapter of a compiled or static entry language adds the process world's module tier: its inventory, mechanism, manifest and author schema.
    const moduleTier = this.#moduleTierDiscovery ? this.#moduleTierDiscovery(source, { entryPath: input.entryPath }) : null;
    return { ...process, ...(this.#networkDiscovery ? { network: this.#networkDiscovery(source, { entryPath: input.entryPath, ...(input.observed !== undefined ? { observed: input.observed } : {}) }) } : {}), ...(this.#storageDiscovery ? { storage: this.#storageDiscovery(source, { entryPath: input.entryPath }) } : {}), ...(moduleTier ? { moduleTier } : {}) };
  }
  /**
   * The module bindings one entry file imports, for a function proof of
   * `symbol`: the inventory of the trusted module adapter for its language,
   * the adapter manifest and the world-author schema.
   */
  async discoverModuleBoundaries(input) {
    if (typeof this.#moduleDiscovery !== 'function') throw new Error('Module boundary discovery is unavailable');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'entryPath,repositoryId,revision,sourceAccessRef,symbol,tenantId'
      || !validEntryPath(input.entryPath) || typeof input.symbol !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(input.symbol))
      throw new Error('Invalid module boundary discovery request');
    const source = await this.#sources.resolve(input);
    if (input.sourceAccessRef !== source.sourceAccessRef) throw new Error('Module boundary discovery source capability mismatch');
    return this.#moduleDiscovery(source, { entryPath: input.entryPath, symbol: input.symbol });
  }
  /**
   * Moves a reviewed module world to an admitted repair candidate: only when
   * every cut binding is unchanged there (see rebindModuleWorld).
   */
  async rebindModuleWorld(input) {
    if (typeof this.#moduleDiscovery !== 'function' || typeof this.#sources.resolveCandidate !== 'function') throw new Error('Module world rebinding is unavailable');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'inventory,plan,repositoryId,revision,sourceAccessRef,tenantId') throw new Error('Invalid module world rebinding');
    const inventory = validateBoundaryInventory(input.inventory);
    const { base, candidate } = await this.#sources.resolveCandidate(input);
    if (inventory.source.revision !== base.revision) throw new Error('Module world was not discovered at the candidate base revision');
    const fresh = this.#moduleDiscovery(candidate, { entryPath: inventory.entry.path, symbol: inventory.entry.symbol });
    const rebound = rebindModuleWorld({ base: { inventory, plan: input.plan }, candidate: { inventory: fresh.inventory }, registry: moduleAdapterRegistry() });
    return { kind: 'WorldsModuleWorldRebindingAnswer', version: 1, inventory: fresh.inventory, plan: rebound.plan, evidence: rebound.evidence };
  }
  /**
   * Calibrate one network stand-in against the real provider (opt-in on the
   * worker): `{ request, stateMachines? }`, where the request is a
   * WorldsNetworkCalibrationRequest naming any credential only by its
   * SecretStore reference. Returns the sealed calibration receipt.
   */
  async calibrateNetwork(input) {
    if (typeof this.#networkCalibration !== 'function') throw new Error('Network calibration is not enabled on this worker');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['request', 'stateMachines'].includes(key)) || !input.request) throw new Error('Invalid network calibration request');
    return this.#networkCalibration({ request: input.request, stateMachines: input.stateMachines ?? {} });
  }
  async assessRepository(input, { signal } = {}) {
    if (!this.#sources.dynamicGrants || typeof this.#repositoryAssessment !== 'function') throw new Error('ASSESSMENT_UNAVAILABLE');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'grantGeneration,repositoryId,revision,sourceAccessRef,tenantId' || !Number.isSafeInteger(input.grantGeneration) || input.grantGeneration < 1) throw new Error('ASSESSMENT_REQUEST_INVALID');
    const authority = { tenantId: input.tenantId, repositoryId: input.repositoryId, revision: input.revision, sourceAccessRef: input.sourceAccessRef, sourceAuthority: { sourceAccessRef: input.sourceAccessRef, grantGeneration: input.grantGeneration } };
    signal?.throwIfAborted();
    let source;
    try {
      await this.assertSourceAuthority(authority);
      source = await this.#sources.resolve({ tenantId: input.tenantId, repositoryId: input.repositoryId, revision: input.revision });
      if (source.sourceAccessRef !== input.sourceAccessRef || source.grantGeneration !== input.grantGeneration) throw new Error('Source authority changed');
    } catch { throw new Error('ASSESSMENT_SOURCE_NOT_AUTHORIZED'); }
    const assessment = await this.#repositoryAssessment({ repository: source.repository, commit: source.revision, signal });
    signal?.throwIfAborted();
    try { await this.assertSourceAuthority(authority); }
    catch { throw new Error('ASSESSMENT_SOURCE_NOT_AUTHORIZED'); }
    const validStatus = ['preflight-admitted', 'measurement-required', 'discovery-refused'].includes(assessment?.status);
    const validReadiness = Array.isArray(assessment?.readiness) && assessment.readiness.length === 4 && ['source-inspected', 'source-uninspected'].includes(assessment.readiness[0]) && assessment.readiness[1] === 'build-unverified' && assessment.readiness[2] === 'runtime-unverified' && assessment.readiness[3] === 'behavior-unverified';
    const validRoute = assessment?.route === undefined || typeof assessment.route === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(assessment.route);
    const validAction = assessment?.nextAction === undefined || ['materialize-and-verify', 'measured-discovery'].includes(assessment.nextAction);
    const validTargets = (assessment.status === 'discovery-refused' && assessment.targets === undefined) || Array.isArray(assessment?.targets) && assessment.targets.length <= 128 && assessment.targets.every(item => item && typeof item.runtimeId === 'string' && typeof item.runtime === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(item.runtime) && ['admitted', 'measurement-required'].includes(item.preflight));
    const sourceEvidence=assessment?.sourceEvidence;
    const validEvidencePath=path=>typeof path==='string'&&path.length>0&&path.length<=1024&&!path.startsWith('/')&&!path.includes('\\')&&!path.includes('\0')&&!path.split('/').some(part=>!part||part==='.'||part==='..');
    const validSourceEvidence=sourceEvidence&&typeof sourceEvidence==='object'&&!Array.isArray(sourceEvidence)
      &&Object.keys(sourceEvidence).sort().join()==='entries,status'
      &&['complete','bounded','unavailable'].includes(sourceEvidence.status)
      &&Array.isArray(sourceEvidence.entries)&&sourceEvidence.entries.length<=128
      &&sourceEvidence.entries.every(item=>item&&typeof item==='object'&&!Array.isArray(item)&&Object.keys(item).sort().join()==='digest,path'&&validEvidencePath(item.path)&&/^sha256:[a-f0-9]{64}$/u.test(item.digest))
      &&sourceEvidence.entries.every((item,index)=>index===0||sourceEvidence.entries[index-1].path.localeCompare(item.path)<0)
      &&(sourceEvidence.status==='unavailable')===(sourceEvidence.entries.length===0);
    const consistent = assessment.status === 'preflight-admitted'
      ? assessment.readiness?.[0] === 'source-inspected' && assessment.route !== undefined && assessment.nextAction === 'materialize-and-verify' && assessment.targets?.length === 1 && assessment.targets[0].preflight === 'admitted'
      : assessment.status === 'measurement-required'
        ? assessment.readiness?.[0] === 'source-inspected' && assessment.route === undefined && assessment.nextAction === 'measured-discovery' && assessment.targets?.every(item => item.preflight === 'measurement-required')
        : assessment.route === undefined && assessment.nextAction === undefined && assessment.targets === undefined;
    if (!validStatus || !validReadiness || !validRoute || !validAction || !validTargets || !validSourceEvidence || !consistent) throw new Error('ASSESSMENT_RESULT_INVALID');
    const targetId = runtimeId => assuranceDigest({ kind: 'RepositoryAssessmentTarget', tenantId: input.tenantId, repositoryId: input.repositoryId, revision: input.revision, runtimeId });
    const safeCodes = values => [...new Set((Array.isArray(values) ? values : []).filter(value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(value)))].sort();
    return {
      kind: 'RepositorySupportAssessment', version: 1, revision: input.revision,
      status: assessment.status, applicationSupport: 'unverified', verified: false,
      readiness: assessment.readiness,
      reasonCode: safeCodes([assessment.reason?.code])[0] ?? null,
      route: assessment.route ?? null,
      nextAction: assessment.nextAction ?? null,
      targets: (assessment.targets ?? []).map(item => ({ targetId: targetId(item.runtimeId), runtime: item.runtime, preflight: item.preflight, reasonCodes: safeCodes(item.reasonCodes) })),
      uncertaintyCodes: safeCodes(assessment.uncertainties?.map(item => item.code)),
      sourceEvidence,
    };
  }
  browserTarget(id,capability){return this.#surfaces?.browserTarget(id,capability);}
  async initialize(){await this.#surfaces?.initialize();}
  activeSurfacesFor(identity){return this.#surfaces?.activeFor?.(identity)===true;}
  async close(){await this.#surfaces?.closeAll();}
  async rebindCandidate(input) { if (typeof this.#sources.rebindCandidate !== "function") throw new Error("Candidate rebinding is unavailable"); return this.#sources.rebindCandidate(input); }
  async admitCandidate(input) { if (typeof this.#sources.admitCandidate !== "function") throw new Error("Source candidate admission is unavailable"); return this.#sources.admitCandidate(input); }
  async admitDedicatedHostCandidate(input) { if (typeof this.#sources.admitDedicatedHostCandidate !== "function") throw new Error("Dedicated-host candidate admission is unavailable"); return this.#sources.admitDedicatedHostCandidate(input); }
  async admitOperatorCandidate(input) { if (typeof this.#sources.admitOperatorCandidate !== "function") throw new Error("Operator candidate admission is unavailable"); return this.#sources.admitOperatorCandidate(input); }
  async inspectCapabilities(){return {...this.capabilities(),...(this.inspectProcessControlGuests?{processControlGuests:await this.inspectProcessControlGuests()}: {})};}
  capabilities() { const devicePlatforms=this.#surfaces?.devicePlatforms?.()??['linux-desktop-atspi-v2']; const adapters=this.#adapters.capabilities?.()??[];
    const fundedDevicePlatforms=this.#surfaces?.deviceLaunch?devicePlatforms.filter(platform=>adapters.some(adapter=>adapter.id===(platform==='linux-desktop-atspi-v2'?'device-atspi':'device-android'))):[];
    return { evidencePrerequisites:{version:1}, adapters, adapterEvidence:{transport:'chunked-json-v1',...adapterEvidenceLimits}, ...(this.#jvmSourceDiscovery ? {jvmSource:{version:1,scope:"authoring-only"}} : {}), ...(this.#resourceDiscovery ? {moduleResources:{discoveryVersion:"1"}} : {}),...(this.#processDiscovery ? {processWorld:{version:1},serviceWorld:{version:1}} : {}),...(this.#moduleDiscovery ? {moduleWorld:{version:1,languages:[...MODULE_WORLD_LANGUAGES].sort()}} : {}),...(this.#moduleTierDiscovery ? {moduleTier:{version:1,languages:[...this.#moduleTierLanguages]}} : {}),...(this.#networkDiscovery ? {networkWorld:{version:1}} : {}),...(this.#storageDiscovery ? {storageWorld:{version:1}} : {}),...(this.#networkCalibration ? {networkCalibration:{version:1}} : {}),...(this.#surfaces?.deviceLaunch&&devicePlatforms.length ? {deviceSurface:{version:1,platforms:devicePlatforms,observationTrust:devicePlatforms.includes('android-emulator-v1')?'worlds-owned-accessibility-observer':'worlds-sidecar-atspi'}} : {}),...(this.#surfaces?.browserReady?.()===true&&adapters.some(adapter=>adapter.id==='playwright-browser')?{fundedBrowserJob:{version:1,driver:'playwright-browser',controlIsolation:'capability-authenticated-loopback-cdp-v1',settlement:'assurance-proof-job-v1',scope:'owned-repository-same-origin'}}:{}),...(fundedDevicePlatforms.length?{fundedDeviceJob:{version:1,platforms:fundedDevicePlatforms,settlement:'assurance-proof-job-v1'}}:{}),...(this.#buildStorageAdmission?{buildStorageAdmission:this.#buildStorageAdmission}:{}),...(this.operatorProofControls?{operatorProofControls:{...this.operatorProofControls,browserLease:this.#surfaces?.browserReady?.()===true,nativeDeviceProfiles:this.#surfaces?.nativeDeviceProfiles?.()??[]}}:{}) }; }
  async assertSourceAuthority(request) {
    const set=requestHttpSourceSet(request);
    const authority=request?.sourceAuthority;
    if(authority!==undefined&&(!authority||typeof authority!=='object'||Array.isArray(authority)||Object.keys(authority).sort().join(',')!=='grantGeneration,sourceAccessRef'))throw Error('Proof source authority is malformed');
    if(set&&!this.#sources.dynamicGrants)throw Error('HTTP source sets require explicit dynamic grants for both repositories');
    if (!this.#sources.dynamicGrants && request?.sourceAuthority === undefined) return;
    for(const member of httpSourceSetScopes(request)){
      if(typeof member.sourceAccessRef!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(member.sourceAccessRef)||!Number.isSafeInteger(member.grantGeneration)||member.grantGeneration<(set?1:0))throw Error('Proof source authority is missing or invalid');
      if(member.repositoryId===request.repositoryId&&request.sourceAccessRef!==undefined&&request.sourceAccessRef!==member.sourceAccessRef)throw Error('Proof source access reference differs');
      const {grantGeneration:_epoch,...check}=member;
      const observed=await this.#sources.check(check);
      if(observed.status!=='active'||observed.grantGeneration!==member.grantGeneration)throw Error('Proof source grant is inactive or its generation changed');
    }
  }

  async evidence(digest, signal) {
    if (!/^sha256:[a-f0-9]{64}$/.test(digest) || typeof this.#readEvidence !== "function") throw new Error("Retained assurance evidence is unavailable");
    const value = await awaitRetention(() => this.#readEvidence(digest, signal), signal);
    if (assuranceDigest(value) !== digest) throw new Error("Retained assurance evidence failed integrity verification");
    return value;
  }
  retainedEvidence(source,adapterId,{baselineAdapterIds=[adapterId]}={}){
    if(!Array.isArray(baselineAdapterIds)||!baselineAdapterIds.length||baselineAdapterIds.length>8||!baselineAdapterIds.includes(adapterId)||new Set(baselineAdapterIds).size!==baselineAdapterIds.length||baselineAdapterIds.some(id=>typeof id!=='string'||!id||Buffer.byteLength(id)>2048))throw Error('Invalid retained baseline adapter configuration');
    const baselineAdapters=new Set(baselineAdapterIds);
    const authorizedBaseline=node=>baselineAdapters.has(node.adapterRetention?.adapterId)&&assuranceDigest(node.adapterRetention)===assuranceDigest({adapterId:node.adapterRetention.adapterId,scope:sourceRetentionScope(source)});
    const available=typeof this.#readEvidence==='function';
    const readPrepared=async(record,callerSignal,requireScope=true)=>{
      if(!available)throw new Error('Retained scheduling evidence is unavailable');const signal=retentionSignal(callerSignal);
      if(Buffer.byteLength(JSON.stringify(record))>2097152||record?.kind!=='WorldsAdapterSelectionReceipt'||record.version!==1||record.adapterId!==adapterId||assuranceDigest(record.scope)!==assuranceDigest(sourceRetentionScope(source)))throw new Error('Retained scheduling scope differs');
      const node=await this.evidence(record.nodeReceiptDigest,signal),reference=record.adapterReference;
      if(node.source?.repositoryId!==source.repositoryId||node.source?.revision!==record.selection?.identity?.revision||node.status!=='passed'||node.adapterEvidenceDigest!==reference?.adapterEvidenceDigest||node.adapterEvidenceStored!==true||assuranceDigest(node.adapterEvidenceTransport??null)!==assuranceDigest(reference.adapterEvidenceTransport??null))throw new Error('Retained scheduling node receipt differs');
      if(requireScope&&assuranceDigest(node.adapterRetention??null)!==assuranceDigest({adapterId,scope:sourceRetentionScope(source)}))throw new Error('Pending scheduling scope lacks sealed authorization');
      const evidence=await readAdapterEvidence(reference,{read:(digest,readSignal)=>this.evidence(digest,readSignal),signal});return {selection:record.selection,evidence,nodeReceiptDigest:record.nodeReceiptDigest};
    };
    const readBaseline=async(nodeReceiptDigest,callerSignal)=>{
      if(!available)throw new Error('Retained baseline evidence is unavailable');
      const signal=retentionSignal(callerSignal),node=await this.evidence(nodeReceiptDigest,signal);
      if(node.status!=='passed'||node.source?.repositoryId!==source.repositoryId||node.source?.revision!==source.revision||node.adapterEvidenceStored!==true||!authorizedBaseline(node))throw new Error('Retained baseline lacks exact source and adapter scope');
      const adapterReference={adapterEvidenceDigest:node.adapterEvidenceDigest,adapterEvidenceStored:true,...(node.adapterEvidenceTransport?{adapterEvidenceTransport:node.adapterEvidenceTransport}:{})};
      const sealedEvidence=await readAdapterEvidence(adapterReference,{read:(digest,readSignal)=>this.evidence(digest,readSignal),signal});
      const evidence=await materializeRetainedCompilerPages(sealedEvidence,(digest,readSignal)=>this.evidence(digest,readSignal),signal);
      return {evidence,adapterReference,sealedEvidenceDigest:assuranceDigest(sealedEvidence),nodeReceiptDigest,traceIds:node.traceIds??[],adapterId:node.adapterRetention.adapterId};
    };
    // Same-node sealed supplements nominate future native work only. The worker
    // repeats baseline/type membership checks; no graph authority is returned.
    const readEvaluationSupplements=async(nodeReceiptDigest,baselineEvidenceDigest,callerSignal)=>{
      if(!available)throw Error('Retained evaluation supplements are unavailable');
      const signal=retentionSignal(callerSignal),node=await this.evidence(nodeReceiptDigest,signal);
      if(node.status!=='passed'||node.source?.repositoryId!==source.repositoryId||node.source?.revision!==source.revision||node.adapterEvidenceStored!==true||node.adapterEvidenceDigest!==baselineEvidenceDigest||!authorizedBaseline(node))throw Error('Retained evaluation supplements lack exact node and adapter scope');
      const refs=node.compilerSupplementRefs??[];
      if(!Array.isArray(refs)||refs.length>32||new Set(refs.map(ref=>ref?.adapterEvidenceDigest)).size!==refs.length)throw Error('Retained evaluation supplement reference bound differs');
      const batches=[];let bytes=0,examined=0;
      const result=(reason)=>({...partitionCompilerClosureBatches(batches),status:reason?'partial':refs.length?'loaded':'missing',...(reason?{reason}:{}),examinedReferences:examined,deferredReferences:refs.length-examined,bytes,byteLimit:16777216});
      try{
        for(const reference of refs){
          signal.throwIfAborted();
          if(bytes+compilerSupplementLimits.maxManifestBytes>16777216)return result('evaluation-supplement-byte-bound');
          if(reference?.adapterEvidenceTransport!==undefined)throw Error('Retained evaluation supplement manifest must be direct');
          const manifest=validateSupplement(await readAdapterEvidence(reference,{read:(digest,active)=>this.evidence(digest,active),signal}));
          if(manifest.binding.baselineEvidenceDigest!==baselineEvidenceDigest||manifest.binding.nativeIdentity.revision!==source.revision)throw Error('Retained evaluation supplement baseline differs');
          const manifestBytes=Buffer.byteLength(JSON.stringify(manifest));
          const required=manifestBytes+((manifest.kind==='GoCompilerEvidenceClosurePage'||manifest.units.some(unit=>unit.family==='evaluation'))?[...manifest.headers,...manifest.units].reduce((sum,row)=>sum+row.payloadBytes,0):0);
          if(bytes+required>16777216)return result('evaluation-supplement-byte-bound');
          if(manifest.kind==='GoCompilerEvidenceClosurePage'||manifest.units.some(unit=>unit.family==='evaluation')){
            const batch=await readCompilerEvidenceSupplement(reference,{read:(digest,active)=>digest===reference.adapterEvidenceDigest?manifest:this.evidence(digest,active),signal,expectedBinding:manifest.binding});
            batches.push(batch);
          }
          bytes+=required;examined++;
        }
        return result();
      }catch(error){if(callerSignal?.aborted)throw error;if(signal.aborted)return result('evaluation-supplement-deadline');throw error;}
    };
    const loadStartupAttempts=async(recordDigest,callerSignal)=>{
      if(!available)throw Error('Retained startup scheduling evidence is unavailable');const signal=retentionSignal(callerSignal),record=await this.evidence(recordDigest,signal);
      if(Buffer.byteLength(JSON.stringify(record))>2097152||record?.kind!=='WorldsAdapterSelectionReceipt'||record.version!==1||record.adapterId!==adapterId||assuranceDigest(record.scope)!==assuranceDigest(sourceRetentionScope(source)))throw Error('Retained startup scheduling scope differs');
      const node=await this.evidence(record.nodeReceiptDigest,signal),reference=record.adapterReference;
      if(node.status!=='passed'||node.source?.repositoryId!==source.repositoryId||node.source?.revision!==record.selection?.identity?.revision||node.adapterEvidenceStored!==true||node.adapterEvidenceDigest!==reference?.adapterEvidenceDigest||reference?.adapterEvidenceStored!==true||assuranceDigest(node.adapterEvidenceTransport??null)!==assuranceDigest(reference.adapterEvidenceTransport??null) )throw Error('Retained startup node lacks sealed scope and adapter membership');
      if(node.startupAttempts===undefined)return {selection:record.selection,startupAttempts:null};
      if(assuranceDigest(node.adapterRetention??null)!==assuranceDigest({adapterId,scope:sourceRetentionScope(source)}))throw Error('Retained startup commitment lacks sealed scope');
      // Historical revisions are returned only as authenticated metadata; the
      // planner still must compare current source/build/policy before using it.
      const startupAttempts=node.startupAttempts===undefined?null:validateGoStartupAttemptIndex(node.startupAttempts,{source:{...source,revision:node.source.revision},adapterId,selection:record.selection});
      return {selection:record.selection,startupAttempts};
    };
    const loadEvaluationAttempts=async(recordDigest,callerSignal)=>{
      if(!available)throw Error('Retained evaluation scheduling evidence is unavailable');
      const signal=retentionSignal(callerSignal),record=await this.evidence(recordDigest,signal);
      if(Buffer.byteLength(JSON.stringify(record))>2097152||record?.kind!=='WorldsAdapterSelectionReceipt'||record.version!==1||record.adapterId!==adapterId||assuranceDigest(record.scope)!==assuranceDigest(sourceRetentionScope(source)))throw Error('Retained evaluation scheduling scope differs');
      const node=await this.evidence(record.nodeReceiptDigest,signal),reference=record.adapterReference;
      if(node.status!=='passed'||node.source?.repositoryId!==source.repositoryId||node.source?.revision!==record.selection?.identity?.revision||node.adapterEvidenceStored!==true||reference?.adapterEvidenceStored!==true||node.adapterEvidenceDigest!==reference.adapterEvidenceDigest||assuranceDigest(node.adapterEvidenceTransport??null)!==assuranceDigest(reference.adapterEvidenceTransport??null))throw Error('Retained evaluation node lacks sealed adapter membership');
      if(node.evaluationAttempts===undefined)return {selection:record.selection,nodeReceiptDigest:record.nodeReceiptDigest,evaluationAttempts:null};
      if(assuranceDigest(node.adapterRetention??null)!==assuranceDigest({adapterId,scope:sourceRetentionScope(source)}))throw Error('Retained evaluation commitment lacks sealed scope');
      const evaluationAttempts=validateGoEvaluationAttemptIndex(node.evaluationAttempts,{source:{...source,revision:node.source.revision},adapterId,selection:record.selection});
      return {selection:record.selection,nodeReceiptDigest:record.nodeReceiptDigest,evaluationAttempts};
    };
    return Object.freeze({available,readPrepared,readBaseline,readEvaluationSupplements,loadStartupAttempts,loadEvaluationAttempts,load:async(recordDigest,callerSignal)=>readPrepared(await this.evidence(recordDigest,retentionSignal(callerSignal)),callerSignal,false),publishPrepared:async(record,callerSignal)=>{
      const signal=retentionSignal(callerSignal);await readPrepared(record,signal);signal.throwIfAborted();const expected=assuranceDigest(record),sealed=await awaitRetention(()=>this.#seal(record),signal);if(sealed!==expected||assuranceDigest(await this.evidence(sealed,signal))!==expected)throw new Error('Scheduling metadata was not retained');return sealed;
    }});
  }
  async execute(envelope, { signal, resourceScope, onProgress } = {}) {
    const progress=event=>{try{onProgress?.(event);}catch{/* Diagnostics cannot affect proof execution. */}};
    signal?.throwIfAborted();
    const request = envelope?.request;
    if (!request || !Array.isArray(request.proofNodeIds)) throw new Error("Assurance execution request is malformed");
    await this.assertSourceAuthority(request);
    const intent = verifyAssuranceProofIntent(request.proofIntent, { revision: request.revision, proofNodeIds: request.proofNodeIds });
    const source = await this.#sources.resolve({ tenantId: request.tenantId, repositoryId: request.repositoryId, revision: request.revision });
    const sourceSetPlan=requestHttpSourceSet(request);
    const sourceSet=sourceSetPlan?{producer:await this.#sources.resolve({tenantId:request.tenantId,repositoryId:sourceSetPlan.producer.repositoryId,revision:sourceSetPlan.producer.revision})}:undefined;
    progress({stage:'source-resolved'});
    await this.assertSourceAuthority(request);
    const prerequisite=request.schemaVersion===2;
    if(prerequisite){
      if(intent.schemaVersion!==2||Object.keys(envelope).sort().join(',')!=='prerequisite,request'||Object.hasOwn(request,'analysisDigest')||!Array.isArray(request.obligationIds)||request.obligationIds.length||request.sourceAccessRef!==undefined&&request.sourceAccessRef!==source.sourceAccessRef)throw Error('Invalid prerequisite execution envelope');
      const basis=validateGoSourceRepairBasis(envelope.prerequisite);
      if(assuranceDigest(basis)!==assuranceDigest(intent.acquisitionBasis))throw Error('Prerequisite basis differs');
      const prior=await this.retainedEvidence(source,'http-service',{baselineAdapterIds:['http-service','go-native-evaluation']}).readBaseline(basis.baselineNodeDigest,signal);
      if(prior.adapterReference.adapterEvidenceDigest!==basis.baselineEvidenceDigest)throw Error('Prerequisite retained evidence differs');
      const plan=planGoCompilerSourceRepair(goCompilerSourceRepairContext(prior.evidence),basis.sourceFiles),node=intent.nodes[0];
      if(node.driverId==='go-compiler-evidence'){
        if(!Array.isArray(node.input.compilerUnits)||assuranceDigest(node.input.compilerUnits)!==assuranceDigest(plan.staticUnitKeys))throw Error('Prerequisite source units differ');
      }else if(node.driverId==='go-native-evaluation'){
        if(plan.evaluationDemand===null||assuranceDigest(node.input.evaluationDemand)!==assuranceDigest(plan.evaluationDemand))throw Error('Prerequisite native source nomination differs');
      }else throw Error('Unsupported prerequisite adapter');
    }else if(intent.schemaVersion!==1||envelope.prerequisite!==undefined)throw Error('Prerequisite cannot use a proof envelope');
    const obligationIds=prerequisite?[]:envelope.obligationIds;
    const startedAt = new Date().toISOString();
    const outputs = new Map(), receipts = [], optionalEvidenceRetention = [];
    const run = async (node, executionSignal) => {
      executionSignal?.throwIfAborted();
      const started = performance.now();
      let result,preparedEvidence,adapter,input,supplementBaseline,startupAttempts,evaluationAttempts;
      try {
        adapter = await this.#adapters.resolve({ source, node, intent, closure: envelope.closure, obligationIds: obligationIds });
        if (!adapter || typeof adapter.execute !== "function") throw Object.assign(new Error("No owned adapter is available"), { code: "ADAPTER_UNAVAILABLE" });
        input = resolveReferences(node.input, outputs);
        result = await adapter.execute({ execution:{fundingMode:request.fundingMode,executionDeadline:request.executionDeadline,requestId:request.requestId,hostBoot:request.hostBoot,intentDigest:intent.digest,sourceAuthority:request.sourceAuthority}, signal: executionSignal, resourceScope, onProgress:progress, source, sourceSet, node, input, dependencies: new Map(node.dependsOn.map(id => [id, outputs.get(id)])), closure: envelope.closure, obligationIds: obligationIds, retainedEvidence: this.retainedEvidence(source,adapter.retainedBaselineAdapterId??adapter.id,adapter.retainedBaselineAdapterIds===undefined?{}:{baselineAdapterIds:adapter.retainedBaselineAdapterIds}) });
        if (!result || !STATUS.has(result.status)) throw Object.assign(new Error("Invalid adapter result"), { code: "ADAPTER_RESULT_INVALID" });
        if(result.evidenceArtifacts!==undefined){
          if(!Array.isArray(result.evidenceArtifacts)||result.evidenceArtifacts.length<1||result.evidenceArtifacts.length>32)throw Object.assign(new Error('Invalid bounded evidence artifacts'),{code:'ADAPTER_RESULT_INVALID'});
          const seen=new Set();for(const artifact of result.evidenceArtifacts){const artifactDigest=assuranceDigest(artifact);if(seen.has(artifactDigest))throw Object.assign(new Error('Repeated evidence artifact'),{code:'ADAPTER_RESULT_INVALID'});seen.add(artifactDigest);const prepared=adapterEvidenceStep('artifact-evidence-preparation',()=>prepareAdapterEvidence(artifact,artifactDigest),artifact,artifactDigest);const reference=await sealPreparedAdapterEvidence(prepared,this.#seal,executionSignal);if(reference.adapterEvidenceTransport!==undefined||reference.adapterEvidenceDigest!==artifactDigest)throw Object.assign(new Error('Evidence artifact must occupy one sealed object'),{code:'ADAPTER_RESULT_INVALID'});}
        }
        if (result.evidence !== undefined) {
          preparedEvidence=adapterEvidenceStep('evidence-preparation',()=>prepareAdapterEvidence(result.evidence,result.evidenceDigest),result.evidence,result.evidenceDigest);
          if(result.status==='passed'&&typeof adapter.evidenceRetained==='function'){
            startupAttempts=adapterEvidenceStep('startup-attempt-index',()=>deriveGoStartupAttemptIndex(result.evidence,{source,adapterId:adapter.id}),result.evidence,result.evidenceDigest);
            evaluationAttempts=adapterEvidenceStep('evaluation-attempt-index',()=>deriveGoEvaluationAttemptIndex(result.evidence,{source,adapterId:adapter.id}),result.evidence,result.evidenceDigest);
          }
        }
        if(result.status==='passed'&&preparedEvidence&&typeof adapter.evidenceSupplementBaseline==='function'){
          const prior=await adapter.evidenceSupplementBaseline(result.evidence);
          if(prior!==undefined){
            const adapterId=adapter.retainedBaselineAdapterId??adapter.id;
            if(typeof adapterId!=='string'||!adapterId)throw new Error('Static supplement baseline adapter is unavailable');
            supplementBaseline=await this.retainedEvidence(source,adapterId,adapter.retainedBaselineAdapterIds===undefined?{}:{baselineAdapterIds:adapter.retainedBaselineAdapterIds}).readBaseline(prior,executionSignal);
          }
        }
        if (result.traceIds !== undefined && (!Array.isArray(result.traceIds) || result.traceIds.length > 64 || result.traceIds.some(id => typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)))) throw Object.assign(new Error("Invalid adapter trace identifiers"), { code: "ADAPTER_RESULT_INVALID" });
      } catch (error) {
        preparedEvidence=undefined;supplementBaseline=undefined;startupAttempts=undefined;evaluationAttempts=undefined;
        if (error?.code === "CLEANUP_UNCONFIRMED") throw error;
        result = { status: "blocked", output: { failure: { kind: executionSignal?.aborted ? "cancelled" : "adapter-error", code: /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code ?? "") ? error.code : "EXECUTION_FAILED", ...portableBuildFailure(error), ...serviceExitDiagnostic(error), ...worldFailureDiagnostic(error), ...compilerFailureDiagnostic(error), ...adapterEvidenceDiagnostic(error) } } };
      }
      const adapterReference=preparedEvidence?await sealPreparedAdapterEvidence(preparedEvidence,this.#seal,executionSignal):result.evidenceDigest?{adapterEvidenceDigest:result.evidenceDigest,adapterEvidenceStored:false}:{};
      const compilerSupplements=result.status==='passed'&&preparedEvidence?await publishCompilerSupplements({adapter,evidence:result.evidence,baselineEvidence:supplementBaseline?.evidence??result.evidence,adapterReference:supplementBaseline?.adapterReference??adapterReference,seal:this.#seal,read:typeof this.#readEvidence==='function'?(digest,readSignal)=>this.evidence(digest,readSignal):undefined,signal:executionSignal}):{};
      const traces = result.traceIds?.length ? { traceIds: [...new Set(result.traceIds)] } : {};
      const retainedOutput = result.output === undefined ? {} : { outputDigest: await this.#seal(result.output) };
      const nodeEvidence={source:{repositoryId:source.repositoryId,revision:source.revision},...(typeof adapter?.evidenceRetained==='function'?{adapterRetention:{adapterId:adapter.id,scope:sourceRetentionScope(source)}}:{}),nodeId:node.id,status:result.status,...traces,...adapterReference,...(startupAttempts?{startupAttempts}:{}),...(evaluationAttempts?{evaluationAttempts}:{}),...compilerSupplements,...(supplementBaseline?{compilerSupplementBaseline:{version:1,observationKind:'retained-static',scope:sourceRetentionScope(source),adapterId:supplementBaseline.adapterId,nodeReceiptDigest:supplementBaseline.nodeReceiptDigest,adapterReference:supplementBaseline.adapterReference,traceIds:supplementBaseline.traceIds}}:{}),...retainedOutput};
      let nodeEvidenceDigest=await this.#seal(nodeEvidence);
      if(result.status==='passed'&&preparedEvidence&&typeof adapter?.evidenceRetained==='function'){
        const available=typeof this.#readEvidence==='function',baseReceiptDigest=nodeEvidenceDigest;
        const reader=this.retainedEvidence(source,adapter.id);
        const prepare=selection=>{const record={kind:'WorldsAdapterSelectionReceipt',version:1,scope:sourceRetentionScope(source),adapterId:adapter.id,nodeReceiptDigest:baseReceiptDigest,adapterReference,selection};if(Buffer.byteLength(JSON.stringify(record))>2097152)throw new Error('Scheduling metadata exceeds bound');return record;};
        const retention=Object.freeze({...reader,prepare,read:async callerSignal=>{if(!available)throw new Error('Retained scheduling evidence unavailable');const combined=retentionSignal(callerSignal);const saved=await this.evidence(baseReceiptDigest,combined);if(assuranceDigest(saved)!==assuranceDigest(nodeEvidence))throw new Error('Sealed node receipt differs');return readAdapterEvidence(adapterReference,{read:(digest,readSignal)=>this.evidence(digest,readSignal),signal:combined});}});
        let schedulingReuse;try{schedulingReuse=await adapter.evidenceRetained({source,node,input,receipt:{...nodeEvidence,evidenceDigest:baseReceiptDigest},adapterReference,evidenceRetained:retention,signal:executionSignal});if(!validRetentionOutcome(schedulingReuse))throw new Error('Invalid optional retention result');}catch{schedulingReuse={status:'unavailable',reason:executionSignal?.aborted?'cancelled':'retention-failed'};}
        try{nodeEvidenceDigest=await this.#seal({...nodeEvidence,baseReceiptDigest,schedulingReuse});}catch{nodeEvidenceDigest=baseReceiptDigest;schedulingReuse={status:'unavailable',reason:'optional-status-not-retained'};}
        optionalEvidenceRetention.push({nodeId:node.id,...schedulingReuse});
      }
      const receipt = Object.freeze({ nodeId: node.id, driverId: node.driverId, status: result.status, ...traces, durationMs: performance.now() - started, evidenceDigest: nodeEvidenceDigest, ...retainedOutput });
      receipts.push(receipt);
      if (result.status === "passed") outputs.set(node.id, structuredClone(result.output));
      return result.status;
    };
    const sequence = ordered(intent.nodes);
    try {
      for (const node of sequence.filter(node => node.role !== "cleanup")) {
        if (await run(node, signal) !== "passed") break;
      }
    } finally {
      // Resource release remains executable even after product failure or cancellation.
      for (const node of sequence.filter(node => node.role === "cleanup").reverse()) await run(node);
    }
    if(sourceSetPlan)await this.assertSourceAuthority(request);
    const status = receipts.length === intent.nodes.length && receipts.every(item => item.status === "passed") ? "passed" : receipts.some(item => item.status === "diverged") ? "diverged" : "blocked";
    const acquisition = intent.kind === "qa-evidence-acquisition-intent";
    const body = { kind: acquisition ? "WorldsEvidenceAcquisitionReceipt" : "WorldsAssuranceExecutionReceipt", ...(acquisition ? {observationKind:intent.nodes.length===1&&["go-native-evaluation","rust-definition-survival"].includes(intent.nodes[0].driverId)?"static-native-acquisition":"retained-static",proofSatisfied:false} : {}), version: prerequisite?2:1, status, startedAt, finishedAt: new Date().toISOString(), source: { repositoryId: source.repositoryId, revision: source.revision }, ...(request.sourceAuthority?{sourceAuthority:{...request.sourceAuthority}}:{}), ...(request.fundingMode==='dedicated-host'?{fundingMode:'dedicated-host'}:{}), ...(prerequisite?{prerequisiteDigest:assuranceDigest(envelope.prerequisite)}:{analysisDigest:request.analysisDigest}), proofIntentDigest: intent.digest, ...(envelope.closure?.digest ? { closureDigest: envelope.closure.digest } : {}), obligations: [...obligationIds].sort(), nodes: receipts };
    return Object.freeze({ ...(acquisition?{purpose:"evidence-acquisition",proofSatisfied:false}:{}), evidenceDigest: await this.#seal(body), status, proofNodeIds: receipts.map(item => item.nodeId), nodes: receipts, startedAt: body.startedAt, finishedAt: body.finishedAt, receipt: body, ...(optionalEvidenceRetention.length?{optionalEvidenceRetention}:{}) });
  }
}
function ordered(nodes) {
  const byId = new Map(nodes.map(node => [node.id, node])), done = new Set(), result = [];
  while (result.length < nodes.length) { const next = nodes.filter(node => !done.has(node.id) && node.dependsOn.every(id => done.has(id))).sort((a, b) => a.id.localeCompare(b.id))[0]; if (!next || next.dependsOn.some(id => !byId.has(id))) throw new Error("Proof intent dependency graph is not executable"); done.add(next.id); result.push(next); }
  return result;
}
function resolveReferences(value, outputs) {
  if (Array.isArray(value)) return value.map(item => resolveReferences(item, outputs));
  if (!value || typeof value !== "object") return value;
  if (Object.hasOwn(value, "$from")) {
    if (!outputs.has(value.$from)) throw new Error("Proof input references an unavailable output");
    let result = outputs.get(value.$from);
    for (const key of value.path ?? []) {
      if (result === null || typeof result !== "object" || !Object.hasOwn(result, key)) throw new Error("Proof input references an unavailable output path");
      result = result[key];
    }
    return structuredClone(result);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveReferences(item, outputs)]));
}

function validEntryPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.startsWith('/') && !value.includes('\\') && !value.includes('\0') && !value.split('/').some(part => !part || part === '.' || part === '..');
}
