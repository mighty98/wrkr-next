import {privateMode} from '@thewrkr/worlds-core/core/host-platform';
import {httpSourceSetScopes,requestHttpSourceSet} from '@thewrkr/worlds-contracts/http-source-set';
import {validateJvmSourceFactsRequest} from '@thewrkr/worlds-contracts/jvm-source-facts';
import {validateRepositoryBrowserInput} from '@thewrkr/worlds-contracts/repository-browser-proof';
import {validateNativeGoInvocation} from '@thewrkr/worlds-contracts/native-entry-witness';
import {validateNativeEntryPolicy} from '@thewrkr/worlds-worker/core/native-go-entry-execution';
import {recoverSourceImageCustody} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import {MaterializationCache} from '@thewrkr/worlds-store/core/materialization-cache';
import {lstatIdentity,sameFileIdentity} from '@thewrkr/worlds-store/core/file-identity';
import {readSourceBuildImageArtifact} from '@thewrkr/worlds-worker/build/source-build-artifact';
import {workerResourceFailure} from '@thewrkr/worlds-contracts/worker-resource-failure';
import {acquireDaemonWriter} from '@thewrkr/worlds-core/core/daemon-writer';
// MicroVM placement (hostile-code isolation) is part of the wrkr cloud: ee/proof passes its manager class.
import {SourceBundlePermits} from '@thewrkr/worlds-core/core/source-bundle-permits';
import {createAssuranceRequestScope,withAssuranceRequestScope,recoverAssuranceRequestScope,readAssuranceMutationObligation} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {recoverAssuranceContainerLeaseFile} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {recoverAssuranceSourceLeaseFile} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {recoverBuildLease} from '@thewrkr/worlds-worker/build/build-resources';
import {recoverBuildStorageAdmission} from '@thewrkr/worlds-worker/build/build-storage-admission';
import {recoverOwnedImageWrite} from '@thewrkr/worlds-worker/container/image-write-operation';
import {proxyHttpUpgrade} from '@thewrkr/worlds-core/core/http-upgrade-proxy';
import http from "node:http";
import {planSnapshotRetention} from "@thewrkr/worlds-store/core/snapshot-retention-plan";
import {RetentionPins} from "@thewrkr/worlds-store/core/retention-pins";
import { BuildJobs } from "@thewrkr/worlds-worker/build/build-jobs";
import { ControlQueue } from "@thewrkr/worlds-store/core/control-queue";
import { AssuranceLane, hostAssuranceConcurrency } from "@thewrkr/worlds-core/assurance/assurance-lane";
import { ServiceRerun } from "@thewrkr/worlds-boundary/service/service-rerun";
import { ServiceResolver } from "@thewrkr/worlds-boundary/service/service-resolution";
import { EmulatorCatalog } from "@thewrkr/worlds-boundary/core/emulator-catalog";
import { ProviderStatePool } from "@thewrkr/worlds-boundary/provider/provider-state-pool";
import { generateServiceCandidate } from "@thewrkr/worlds-boundary/service/service-candidate-generator";
import { bindRepositoryCapabilities } from "@thewrkr/worlds-intake/repository/repository-capability-bindings";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { WorldServices } from "@thewrkr/worlds-core/core/world-services";
import { WorldRuntime } from "@thewrkr/worlds-core/core/runtime";
import { PhysicalDirectoryFence } from "@thewrkr/worlds-store/physical/physical-directory-fence";
import { LeaseScheduler } from "@thewrkr/worlds-core/core/scheduler";
import { DockerBackend } from "@thewrkr/worlds-worker/container/oci";
import { compileWorkloadPack } from "@thewrkr/worlds-core/core/workload";
import { atomicWrite, exclusiveLock } from "@thewrkr/worlds-store/core/persistence";
import { assuranceDigest, verifyAssuranceProofIntent } from "@thewrkr/worlds-core/assurance/assurance-intent";
import { TRUSTED_PRODUCT_ISOLATION, admitDedicatedTenantHost, validateIsolation } from "@thewrkr/worlds-contracts/isolation";
import { admitOwnerTerminalPlan, admitTerminalPlan } from "@thewrkr/worlds-contracts/process-world";
import { admitOwnerContainerDelivery } from "@thewrkr/worlds-contracts/owner-container-delivery";
import { assertDockerEngineId } from "@thewrkr/worlds-worker/container/docker-engine-identity";

const EVIDENCE_MAX_EXECUTION_MS = 30 * 60 * 1000;
const EVIDENCE_MAX_LEASE_HORIZON_MS = 24 * 60 * 60 * 1000;
const ASSURANCE_PROGRESS_MAX_RUNS = 323; // Up to three baseline runs plus two replicas of 160 batch cases.
const ASSURANCE_PROGRESS_PHASES = new Set(['preparing', 'created', 'inputs-ready', 'execution-requested', 'execution-finished', 'observed', 'cleanup-started', 'cleaned']);
const ASSURANCE_PROGRESS_STAGES = new Set(['executor-running', 'source-resolved', 'materializing', 'image-ready', 'guest-preparing', 'run-plan', 'run', 'sealing-output']);
// A dedicated host serves one tenant. Every tenant-scoped assurance route names
// its tenant in one of these places; the probe below carries no tenant at all.
const TENANTLESS_ASSURANCE_ROUTES = new Set(["/v1/assurance/candidate-projection/readiness"]);
const requestTenants = body => [body?.tenantId, body?.request?.tenantId, body?.manifest?.tenantId, body?.candidateRequest?.tenantId].filter(value => value !== undefined);
function parseEvidenceExecutionDeadline(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : null;
}

export function publishDaemonMetadata(directory, info, { maxBytes, physicalFence } = {}) {
  if (physicalFence !== undefined && typeof physicalFence.withAdmission !== "function")
    throw new Error("Invalid daemon metadata physical directory fence");
  const file = path.join(directory, "daemon.json"), existing = fs.existsSync(file) ? fs.lstatSync(file) : null;
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error("Daemon metadata target must be regular");
  const publish = () => atomicWrite(file, info, { maxBytes });
  if (physicalFence) return physicalFence.withAdmission({ writer: "daemon-metadata", maximumWriteBytes: Buffer.byteLength(JSON.stringify(info, null, 2)) + (existing?.size ?? 0) }, publish).result;
  return publish();
}

/** The control credential identifies one protected daemon state directory, not
 * one process lifetime.  Peers such as Resolve survive a daemon restart, so a
 * fresh random token here would turn a recoverable restart into an outage. */
function daemonControlToken(directory, name = ".daemon-control-token") {
  const file = path.join(directory, name);
  const read = () => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !privateMode(stat))
      throw new Error("Daemon control token must be a private regular file");
    const value = fs.readFileSync(file, "utf8").trim();
    if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error("Daemon control token is invalid");
    return value;
  };
  try { return read(); }
  catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const value = randomBytes(32).toString("hex");
  try {
    const handle = fs.openSync(file, "wx", 0o600);
    try { fs.writeFileSync(handle, value + "\n", { encoding: "utf8" }); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    return value;
  } catch (error) {
    if (error?.code === "EEXIST") return read();
    throw error;
  }
}
export async function startDaemon({
  directory,
  backend = new DockerBackend(),
  port = 0,
  reapMs = 1000,
  maxPendingOperations = 32,
  browserLaunchOptions = {},
  browserLauncher,
  secretStore,
  snapshotStorageMaxBytes,
  physicalDirectoryMinFreeBytes,
  buildStagingStorageMaxBytes,
  // The async build lane (/v1/builds). By default it matches the host's
  // measured assurance concurrency so submitted builds for independent
  // revisions (e.g. a base and a head world) run up to the same lane the
  // proof executions use, instead of one at a time. Each build is still
  // independently leased, resource-reserved on the scheduler and verified-cleaned,
  // so the scheduler's CPU/memory capacity remains the real safety bound. An
  // explicit --max-active-builds still overrides. (A placement provider does not
  // reach this async lane for its separately-paid hosts, so it needs no special case.)
  maxActiveBuilds = hostAssuranceConcurrency(),
  evidenceStoragePolicy,
  journalStoragePolicy,
  rerunRecordStoragePolicy,
  resolutionRecordStoragePolicy,
  modelRecordStoragePolicy,
  catalogueReceiptStoragePolicy,
  providerStateStoragePolicy,
  maxRetainedWorlds,
  maxRetainedCreationRequests,
  maxRetainedEventBytes,
  worldRecordStoragePolicy,
  buildRecordStorageMaxBytes,
  daemonMetadataMaxBytes,
  assuranceExecutor,
  microvmPlacementProvider,
  MicrovmPlacementManager,
  recordPhysicalUsage,
  operatorFundedCandidates = false,
  isolation: isolationInput = TRUSTED_PRODUCT_ISOLATION,
  // Assurance executions that run at once; by default the host's CPU and
  // memory headroom (assurance-lane.mjs). A placement provider's attempts are
  // separately paid hosts, so they stay one at a time unless configured.
  assuranceConcurrency = microvmPlacementProvider && process.env.WORLDS_ASSURANCE_CONCURRENCY === undefined ? 1 : hostAssuranceConcurrency(),
  schedulerCapacity = {
    cpu: Number(process.env.WORLDS_SCHEDULER_CPU ?? 8),
    memoryMb: Number(process.env.WORLDS_SCHEDULER_MEMORY_MB ?? 8192),
  },
} = {}) {
  if (!directory) throw new Error("Daemon directory required");
  if (assuranceExecutor !== undefined && (!assuranceExecutor || typeof assuranceExecutor.execute !== "function")) throw new Error("Invalid assurance proof executor");
  if(microvmPlacementProvider!==undefined&&typeof assuranceExecutor?.assertSourceAuthority!=='function')throw new Error('MicroVM placement route requires assurance source authority validation');
  if(recordPhysicalUsage!==undefined&&typeof recordPhysicalUsage!=='function')throw new Error('Physical usage recorder must be an operator-owned function');
  if(recordPhysicalUsage!==undefined&&!microvmPlacementProvider)throw new Error('Physical usage recorder requires a MicroVM placement provider');
  const isolation = validateIsolation(isolationInput);
  const dedicatedTenant = isolation.class === "dedicated-tenant-vm" ? isolation : null;
  if (operatorFundedCandidates && (process.env.NODE_ENV === "production" || dedicatedTenant
    || !assuranceExecutor?.sourceGrants || assuranceExecutor.operatorProofControls?.version !== 1
    || assuranceExecutor.operatorProofControls.egress !== "denied"
    || assuranceExecutor.operatorProofControls.funding !== undefined
    || backend.capabilities().egress !== "deny-only"))
    throw new Error("Operator-funded candidates require a nonproduction local daemon with dynamic source grants and bounded runtime controls.");
  if (dedicatedTenant) {
    // Re-admit at startup: a restarted daemon must not serve past its host lifetime.
    admitDedicatedTenantHost({ tenantId: isolation.tenantId, hostExpiresAt: isolation.hostExpiresAt, buildEgress: isolation.egress.build }, Date.now());
    if (!assuranceExecutor) throw new Error("A dedicated tenant host requires an assurance executor");
    if (backend.capabilities().egress !== "deny-only") throw new Error("A dedicated tenant host requires runtime egress to be denied");
  }
  const hostExpiry = dedicatedTenant ? Date.parse(dedicatedTenant.hostExpiresAt) : Infinity;
  directory = path.resolve(directory);
  const daemonWriter = acquireDaemonWriter(directory);
  const unlock = () => daemonWriter.release();
  let server, timer, services, scheduler, builds, pins, runtime, microvmManager, sourceBundlePermits;
  const upgradeConnections=new Set();
  const streams = new Set();
  const assuranceRequests = new Map();
  const assuranceAdmissions = new Set();
  const sourceSetAdmissions = new Map();
  const sourceOperations = new Map();
  const withSourceOperation = async (identity, operation) => {
    const key = JSON.stringify([identity?.tenantId, identity?.repositoryId]);
    sourceOperations.set(key, (sourceOperations.get(key) ?? 0) + 1);
    try { return await operation(); }
    finally { const count = sourceOperations.get(key) - 1; if (count) sourceOperations.set(key, count); else sourceOperations.delete(key); }
  };
  const assuranceLedger = path.join(directory, 'assurance-executions');
  fs.mkdirSync(assuranceLedger,{recursive:true,mode:0o700});
  const assuranceFile = key => path.join(assuranceLedger,`${createHash('sha256').update(key).digest('hex')}.json`);
  const microvmRequest = key => {const [tenantId,repositoryId,requestId]=JSON.parse(key);return {tenantId,repositoryId,requestId};};
  const microvmSettled = (key,record) => {const attempt=microvmManager?.inspectRequest(microvmRequest(key));return attempt?.phase==='settled'&&(!record.result||attempt.resultValidated===true&&attempt.result!==undefined&&assuranceDigest(attempt.result)===assuranceDigest(record.result));};
  const readAssurance = key => {try{const record=JSON.parse(fs.readFileSync(assuranceFile(key),'utf8'));return record.executionSettled===true&&(record.mutationUncertain===true||record.microvmAttempt===true&&!microvmSettled(key,record))?{...record,executionSettled:false}:record;}catch(error){if(error.code==='ENOENT')return null;throw error;}};
  const saveAssurance = (key,record) => {if(record.executionSettled===true&&record.mutationUncertain===true)throw Error('External mutation may still commit after proof settlement');if(record.microvmAttempt===true&&record.executionSettled===true&&!microvmSettled(key,record))throw Error('MicroVM attempt effects are not settled');atomicWrite(assuranceFile(key),{key,...record});};
  const sourceSetUnsettled = identity => {
    const matches=scopes=>Array.isArray(scopes)&&scopes.some(scope=>scope.tenantId===identity.tenantId&&scope.repositoryId===identity.repositoryId);
    if([...sourceSetAdmissions.values()].some(matches))return true;
    for(const name of fs.readdirSync(assuranceLedger)){
      if(!/^[a-f0-9]{64}\.json$/u.test(name))continue;
      const retained=JSON.parse(fs.readFileSync(path.join(assuranceLedger,name),'utf8'));
      if(matches(retained.sourceSetScopes)&&readAssurance(retained.key)?.executionSettled!==true)return true;
    }
    return false;
  };
  const recoveryObligation=(key,record)=>{
    if(!record?.scopeFile||record.executionSettled===true||assuranceRequests.has(key)||assuranceAdmissions.has(key))return null;
    try{return readAssuranceMutationObligation(record.scopeFile,microvmRequest(key));}
    catch{return null;} // An unreadable scope stays unsettled; it never grants recovery.
  };
  const recoverRequestResource=async resource=>{
                  if(resource.kind==='source-image-custody'){return recoverSourceImageCustody({backend,recordFile:resource.recordFile,id:resource.id,engineId:resource.engineId});}
                  if(resource.kind==='materialization'){const cache=new MaterializationCache({directory:path.dirname(path.dirname(resource.recordFile))});return cache.recoverOperation(resource,{validatePublished:reference=>readSourceBuildImageArtifact(reference)});}
                  if(resource.kind==='image-write'){const record=JSON.parse(fs.readFileSync(resource.recordFile,'utf8'));if(record.id!==resource.id||record.engineId!==resource.engineId)throw new Error('Image write incarnation changed');return recoverOwnedImageWrite({backend,scheduler,receiptFile:resource.recordFile,settledOwner:true});}
                  if(resource.kind==='build-storage'){const record=JSON.parse(fs.readFileSync(resource.recordFile,'utf8'));if(record.id!==resource.id||record.startedAt!==resource.startedAt||record.engineId!==resource.engineId)throw new Error('Storage admission incarnation changed');const result=await recoverBuildStorageAdmission({backend,receiptFile:resource.recordFile,scheduler,settledOwner:true});return {verified:result.status==='released'||result.status==='not-granted'};}
                  if(resource.kind==='container')return recoverAssuranceContainerLeaseFile({backend,file:resource.recordFile,id:resource.id});
                  if(resource.kind==='source')return recoverAssuranceSourceLeaseFile({file:resource.recordFile,id:resource.id});
                  if(resource.kind==='build'){const record=JSON.parse(fs.readFileSync(resource.recordFile,'utf8'));if(record.id!==resource.id||record.startedAt!==resource.startedAt||record.engineId!==resource.engineId)throw new Error('Build resource incarnation changed');const result=await recoverBuildLease({backend,receiptFile:resource.recordFile,scheduler,settledOwner:true});return {verified:result.cleanup?.verified===true};}
                  if(resource.kind==='world'){if(path.resolve(resource.recordFile)!==path.resolve(runtime.file))throw new Error('Resource world belongs to another runtime');const result=await runtime.destroy(resource.id);if(result.cleanup?.verified===true){let reservation;try{reservation=scheduler.get(resource.id);}catch(error){if(error.code!=='UNKNOWN')throw error;}if(reservation&&reservation.status!=='released'){if(reservation.owner!==runtime.schedulerOwner)throw new Error('World scheduler owner changed');scheduler.release(reservation.id,{fence:reservation.fence,cleanupVerified:true,cleanupEvidence:result.cleanup});}}return {verified:result.cleanup?.verified===true};}
                  if(resource.kind==='temporary-file'||resource.kind==='temporary-directory'){let exact;try{exact=lstatIdentity(resource.path);}catch(error){if(error.code==='ENOENT')return {verified:true};throw error;}const info=exact.stat;if(!(resource.kind==='temporary-directory'?info.isDirectory():info.isFile())||info.isSymbolicLink()||!sameFileIdentity(exact,resource))throw new Error('Temporary resource identity changed');if(resource.kind==='temporary-directory'){if(!/^(?:worlds-sanitized|worlds-build|assurance-materialize)-[A-Za-z0-9_-]+$/.test(path.basename(resource.path)))throw new Error('Unowned temporary directory');fs.rmSync(resource.path,{recursive:true});}else fs.unlinkSync(resource.path);return {verified:true};}
                  if(['docker-container','docker-volume','docker-image'].includes(resource.kind)){
                    await assertDockerEngineId(backend,resource.engineId,'Resource engine identity changed');
                    const target=resource.kind==='docker-image'?resource.tag:resource.name;
                    const prefix=resource.kind==='docker-image'?['image']:resource.kind==='docker-volume'?['volume']:[];
                    let info;try{info=JSON.parse(await backend.run([...prefix,'inspect',target]))[0];}catch(error){if(/No such (?:container|object|image|volume)/i.test(error.message))return {verified:true};throw error;}
                    const labels=resource.kind==='docker-volume'?info.Labels:info.Config?.Labels;
                    if(!resource.label||labels?.[resource.label.key]!==resource.label.value)throw new Error('Resource ownership label changed');
                    await backend.run(resource.kind==='docker-container'?['rm','-f',target]:[...prefix,'rm',target]);
                    try{await backend.run([...prefix,'inspect',target]);}catch(error){if(/No such (?:container|object|image|volume)/i.test(error.message))return {verified:true};throw error;}
                    throw new Error('Owned Docker resource remained after cleanup');
                  }
                  throw new Error('Unsupported request resource kind');
  };
  try {
    const physicalDirectoryFence=physicalDirectoryMinFreeBytes===undefined?undefined:new PhysicalDirectoryFence({directory,minFreeBytes:physicalDirectoryMinFreeBytes});
    scheduler = new LeaseScheduler({
      directory: path.join(directory, "scheduler"),
      capacity: schedulerCapacity,
      physicalFence: physicalDirectoryFence,
      autoTickMs: 0,
    });
    runtime = new WorldRuntime({
      directory,
      backend,
      secretStore,
      scheduler,
      snapshotStorageMaxBytes,
      physicalDirectoryFence,
      maxRetainedWorlds,
      maxRetainedCreationRequests,
      maxRetainedEventBytes,
      worldRecordStoragePolicy,
    });
    await backend.available();
    await runtime.recover();
    const queue = new ControlQueue({ maxPending: maxPendingOperations });
    const serial = fn => queue.run(fn);
    // Assurance executions run beside the control queue (AssuranceLane); the
    // worlds they create or destroy still take the queue like every world mutation.
    const queuedWorld = new Set(['create', 'destroy', 'exec']);
    assuranceExecutor?.attachWorldRuntime?.(new Proxy(runtime, { get(target, property) {
      const value = target[property];
      if (typeof value !== 'function') return value;
      return queuedWorld.has(property) ? (...args) => serial(() => value.apply(target, args)) : value.bind(target);
    } }));
    builds = new BuildJobs({directory:path.join(directory,"builds"),backend,scheduler,stagingStorageMaxBytes:buildStagingStorageMaxBytes,recordStorageMaxBytes:buildRecordStorageMaxBytes,maxActive:maxActiveBuilds,physicalFence:runtime.physicalDirectoryFence});
    await builds.recover();
    services = new WorldServices({
      runtime,
      directory,
      browserLaunchOptions,
      browserLauncher,
      evidenceStoragePolicy,
      journalStoragePolicy,
    });
    pins=new RetentionPins({directory:path.join(directory,"retention-pins"),physicalFence:runtime.physicalDirectoryFence});
    const catalogue = new EmulatorCatalog({ directory: path.join(directory, "models"),recordStoragePolicy:modelRecordStoragePolicy,receiptStoragePolicy:catalogueReceiptStoragePolicy,providerStateStoragePolicy,physicalFence:runtime.physicalDirectoryFence });
    const resolver = new ServiceResolver({directory:path.join(directory,"resolutions"),catalog:catalogue,recordStoragePolicy:resolutionRecordStoragePolicy,candidateGenerator:value=>value?.source?value:generateServiceCandidate(value),physicalFence:runtime.physicalDirectoryFence});
    const reruns=new ServiceRerun({directory:path.join(directory,"reruns"),runtime,services,catalog:catalogue,resolver,recordStoragePolicy:rerunRecordStoragePolicy,physicalFence:runtime.physicalDirectoryFence});
    const token = daemonControlToken(directory);
    const sourceGrantToken = assuranceExecutor?.sourceGrants ? daemonControlToken(directory, ".daemon-source-grants-token") : null;
    const sourceProvisionToken = assuranceExecutor?.provisionSourceBundle ? daemonControlToken(directory, '.daemon-source-provision-token') : null;
    if(microvmPlacementProvider){
      if(!assuranceExecutor?.sourceGrants||typeof assuranceExecutor.checkSourceCapability!=='function'||['provisionBegin','provisionChunk','provisionActivate'].some(name=>typeof microvmPlacementProvider[name]!=='function'))throw Error('Scoped source provisioning requires dynamic authority and a private host provider');
      sourceBundlePermits=new SourceBundlePermits(path.join(directory,'source-bundle-permits'),{maxBundleBytes:Number(process.env.WORLDS_SOURCE_BUNDLE_MAX_BYTES??4*1024**3)});
    }
    const assuranceLane = new AssuranceLane({ concurrency: assuranceConcurrency, maxPending: maxPendingOperations });
    const execution = { version: 1, concurrency: assuranceLane.concurrency };
    await assuranceExecutor?.initialize?.();
    if(microvmPlacementProvider&&typeof MicrovmPlacementManager!=='function')throw Error('MicroVM placement is part of the wrkr cloud (ee/proof), not the open-source runner');
    if(microvmPlacementProvider)microvmManager=new MicrovmPlacementManager({directory:path.join(directory,'microvm-attempts'),provider:microvmPlacementProvider,writerFence:daemonWriter.authority,assertSourceAuthority:request=>assuranceExecutor.assertSourceAuthority(request),recordPhysicalUsage});
    server = http.createServer(async (req, res) => {
      const send = (status, value) => {
        if (!res.destroyed) {
          res.writeHead(status, {
            "content-type": "application/json",
            "cache-control": "no-store",
          });
          res.end(JSON.stringify(value));
        }
      };
      const auth = req.headers.authorization ?? "";
      const sourceGrantRoute = ["/v1/assurance/source-grants", "/v1/assurance/source-grants/observe", "/v1/assurance/source-grants/revoke"].includes(req.url?.split("?")[0]);
      const sourceProvisionRoute = ["/v1/assurance/source-bundles/begin", "/v1/assurance/source-bundles/chunk", "/v1/assurance/source-bundles/activate"].includes(req.url?.split('?')[0]);
      const sourcePermitRoute=req.url?.split('?')[0]==='/v1/assurance/source-bundles/permits';
      const scopedSourceProvision=sourceProvisionRoute&&sourceBundlePermits!==undefined;
      const expected = scopedSourceProvision?null:`Bearer ${sourceProvisionRoute&&sourceProvisionToken?sourceProvisionToken:(sourceGrantRoute||sourcePermitRoute)&&sourceGrantToken?sourceGrantToken:token}`;
      if (scopedSourceProvision?!/^Bearer [a-f0-9]{64}$/u.test(auth):Buffer.byteLength(auth) !== Buffer.byteLength(expected) ||
        !timingSafeEqual(Buffer.from(auth), Buffer.from(expected)))
        return send(401, { error: "Unauthorized" });
      if (req.headers.origin)
        return send(403, {
          error: "Browser origins cannot invoke control API",
        });
      try {
        const url = new URL(req.url, "http://localhost");
        // A source-bound assurance closure carries its obligation witnesses.
        // Keep ordinary commands small while allowing the bounded proof plane
        // to carry the same 64 MiB envelope its consumer accepts.
        const bodyLimit = req.method === "POST" && ["/v1/assurance/proofs","/v1/assurance/evidence-acquisitions"].includes(url.pathname) ? 64 * 1024 * 1024 : url.pathname==='/v1/assurance/source-bundles/chunk' ? 12 * 1024 * 1024 : 1024 * 1024;
        const rejectOversize = () => {
          res.setHeader("connection", "close");
          res.once("finish", () => req.destroy());
          send(413, { error: "Request too large", code: "REQUEST_TOO_LARGE", maximumBytes: bodyLimit });
        };
        let oversized = Number(req.headers["content-length"]) > bodyLimit;
        let size = 0,
          chunks = [];
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > bodyLimit) {
            oversized = true;
            chunks = [];
          }
          // Drain rejected uploads without retaining them before responding.
          // Closing during a client's write can turn a useful 413 into EPIPE
          // and make the caller uncertain whether execution was admitted.
          if (!oversized) chunks.push(chunk);
        }
        if (oversized) { rejectOversize(); return; }
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
        if (dedicatedTenant && req.method === "POST" && url.pathname.startsWith("/v1/assurance/") && !TENANTLESS_ASSURANCE_ROUTES.has(url.pathname)) {
          const tenants = requestTenants(body);
          if (!tenants.length || tenants.some(tenant => tenant !== dedicatedTenant.tenantId))
            return send(403, { error: "This dedicated host serves one tenant only", code: "DEDICATED_TENANT_MISMATCH" });
        }
        if(req.method==='POST'&&url.pathname==='/v1/assurance/proofs/provenance'){
          const valid=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
          if(!microvmManager||Object.keys(body).sort().join(',')!=='repositoryId,requestId,tenantId'||![body.tenantId,body.repositoryId,body.requestId].every(valid))throw Error('Invalid physical proof provenance lookup');
          const attempt=microvmManager.inspectRequest(body);
          if(attempt.phase!=='settled'||attempt.resultValidated!==true||attempt.settlement?.provenance?.purpose!=='proof')throw Error('Physical proof provenance is unavailable or unsettled');
          return send(200,attempt.settlement.provenance);
        }
        if(url.pathname==='/v1/assurance/source-bundles/permits'){
          if(req.method!=='POST'||!sourceBundlePermits||Object.keys(body).sort().join(',')!=='manifest')throw Error('Scoped source bundle permit issuance is unavailable');
          const manifest=sourceBundlePermits.validate(body.manifest);
          return send(200,await withSourceOperation(manifest,async()=>{
            const observed=await assuranceExecutor.checkSourceCapability({tenantId:manifest.tenantId,repositoryId:manifest.repositoryId,sourceAccessRef:manifest.sourceAccessRef,revision:manifest.revision});
            if(observed?.status!=='active'||observed.grantGeneration!==manifest.grantGeneration)throw Error('Source bundle permit grant epoch is not active');
            return sourceBundlePermits.issue(manifest);
          }));
        }
        if(sourceProvisionRoute){
          if(req.method!=='POST'||!assuranceExecutor?.provisionSourceBundle&&!sourceBundlePermits)throw Error('Source bundle provisioning is unavailable');
          const manifest=body?.manifest,scope={tenantId:manifest?.tenantId,repositoryId:manifest?.repositoryId};
          return send(200,await withSourceOperation(scope,async()=>{
            if(sourceBundlePermits){
              sourceBundlePermits.authorize(auth.slice(7),manifest);
              const observed=await assuranceExecutor.checkSourceCapability({tenantId:manifest.tenantId,repositoryId:manifest.repositoryId,sourceAccessRef:manifest.sourceAccessRef,revision:manifest.revision});
              if(observed?.status!=='active'||observed.grantGeneration!==manifest.grantGeneration)throw Error('Source bundle permit grant epoch is no longer active');
            }
            const provision=sourceBundlePermits?{begin:value=>microvmPlacementProvider.provisionBegin(value),chunk:(value,index,bytes)=>microvmPlacementProvider.provisionChunk(value,index,bytes),activate:value=>microvmPlacementProvider.provisionActivate(value)}:assuranceExecutor.provisionSourceBundle;
            if(url.pathname==='/v1/assurance/source-bundles/begin'&&Object.keys(body).sort().join(',')==='manifest'){
              sourceBundlePermits?.admitTransfer(auth.slice(7),manifest,'begin');
              return provision.begin(manifest);
            }
            if(url.pathname==='/v1/assurance/source-bundles/activate'&&Object.keys(body).sort().join(',')==='manifest'){
              sourceBundlePermits?.admitTransfer(auth.slice(7),manifest,'activate');
              return provision.activate(manifest);
            }
            if(url.pathname==='/v1/assurance/source-bundles/chunk'&&Object.keys(body).sort().join(',')==='dataBase64,index,manifest'&&typeof body.dataBase64==='string'&&/^[A-Za-z0-9+/]+={0,2}$/u.test(body.dataBase64)&&Number.isSafeInteger(body.index)){
              const bytes=Buffer.from(body.dataBase64,'base64');
              if(bytes.toString('base64')!==body.dataBase64)throw Error('Source bundle chunk encoding is not canonical');
              sourceBundlePermits?.admitTransfer(auth.slice(7),manifest,'chunk',body.index,bytes);
              return provision.chunk(manifest,body.index,bytes);
            }
            throw Error('Guest source bundle request is invalid');
          }));
        }
        if (sourceGrantRoute) {
          if (req.method !== "POST" || !assuranceExecutor?.sourceGrants) throw new Error("Source-grant control is unavailable");
          if (url.pathname === "/v1/assurance/source-grants/observe") return send(200, assuranceExecutor.sourceGrants.observe(body));
          if (url.pathname === "/v1/assurance/source-grants/revoke") {
            const scope = JSON.stringify([body?.tenantId, body?.repositoryId]);
            if (sourceSetUnsettled(body) || sourceOperations.has(scope) || [...assuranceAdmissions, ...assuranceRequests.keys()].some(key => { try { const [tenant, repository] = JSON.parse(key); return tenant === body?.tenantId && repository === body?.repositoryId; } catch { return true; } }) || microvmManager?.hasUnsettledScope(body) || assuranceExecutor.activeSurfacesFor?.(body)) throw Object.assign(new Error("Source grant has active proof or repository surface work"), { code: "BUSY" });
            return send(200, await assuranceExecutor.sourceGrants.revoke(body));
          }
          return send(200, assuranceExecutor.sourceGrants.issue(body));
        }
        if (req.method === "GET" && url.pathname === "/v1/events") {
          const backlog = runtime.eventLog(
            Number(
              url.searchParams.get("after") ??
                req.headers["last-event-id"] ??
                0,
            ),
          );
          if (req.headers.accept !== "text/event-stream")
            return send(200, backlog);
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
          });
          // Establish an idle subscription before the first lifecycle event.
          res.flushHeaders();
          const emit = (event) => {
            if (res.writableLength > 1024 * 1024) {
              res.destroy();
              return;
            }
            res.write(
              `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`,
            );
          };
          backlog.events.forEach(emit);
          runtime.events.on("event", emit);
          streams.add(res);
          res.on("close", () => {
            runtime.events.off("event", emit);
            streams.delete(res);
          });
          return;
        }
        const parts = url.pathname.split("/").filter(Boolean);
        // Status reads bypass the mutation queue. Transitional state is
        // intentional; these reads neither renew leases nor certify completion.
        if (req.method === "GET") {
          if (url.pathname === "/v1/model-record-storage") return send(200, catalogue.recordPool ? catalogue.recordPool.status() : {configured:false});
          if (url.pathname === "/v1/catalogue-receipt-storage") return send(200, catalogue.receiptPool ? catalogue.receiptPool.status() : {configured:false});
          if (url.pathname === "/v1/provider-state-storage") return send(200, catalogue.providerStatePool ? catalogue.providerStatePool.status() : {configured:false});
          if (url.pathname === "/v1/resolution-record-storage") return send(200, resolver.recordPool ? resolver.recordPool.status() : {configured:false});
          if (url.pathname === "/v1/rerun-record-storage") return send(200, reruns.recordPool ? reruns.recordPool.status() : {configured:false});
          if (url.pathname === "/v1/journal-storage") return send(200, services.journalPool ? services.journalPool.status() : {configured:false});
          if (url.pathname === "/v1/build-record-storage") return send(200, builds.recordStore ? builds.recordStore.status() : {configured:false});
          if (url.pathname === "/v1/build-staging-storage") return send(200, builds.stagePool ? await builds.stagePool.status() : {configured:false,scope:"Shared build staging quota is not configured"});
          if (url.pathname === "/v1/builds") return send(200, builds.list());
          if(parts.length===3&&parts[0]==="v1"&&parts[1]==="builds")return send(200,builds.get(parts[2]));
          if (url.pathname === "/v1/control") return send(200, queue.status());
          if (url.pathname === "/v1/worker-lifecycle") return send(200, {
            kind: "WorldsWorkerLifecycle", version: 1,
            activeAssuranceRequests: assuranceRequests.size,
            assuranceLane: assuranceLane.status(),
            activeBuilds: builds.active.size,
            pendingBuildAdmissions: builds.pendingAdmissions,
            control: queue.status(),
          });
          if (url.pathname === "/v1/retention-pins") return send(200,pins.status());
          if (url.pathname === "/v1/record-storage") return send(200,runtime.recordStorageStatus());
          if (url.pathname === "/v1/storage") return send(200, runtime.snapshotStorage?.status() ?? { configured: false, scope: "Snapshot aggregate quota is not configured" });
          if (url.pathname === "/v1/evidence-storage") return send(200, services.evidencePool?.status() ?? {configured:false,scope:'Shared evidence quota is not configured'});
          if (url.pathname === "/v1/scheduler") return send(200, scheduler.status());
          // Resolve consumes the assurance capability surface directly during
          // startup. Keep that narrow contract available without requiring a
          // caller to understand or depend on the broader daemon inventory.
          if (url.pathname === "/v1/assurance/capabilities") {
            // Release verification must see one coherent substrate snapshot.
            // Adapter availability alone says nothing about hostile-code isolation.
            const substrate = runtime.capabilities();
            return send(200, {
              hostileCode: substrate.hostileCode === true,
              isolationClasses: substrate.isolationClasses,
              isolation,
              execution,
              assurance: await (assuranceExecutor?.inspectCapabilities?.() ?? assuranceExecutor?.capabilities?.() ?? { adapters: [] }),
            });
          }
          if (url.pathname === "/v1/capabilities") return send(200, {
            ...runtime.capabilities(), isolation, execution, browser: services.browser.capabilities(), assuranceProof: Boolean(assuranceExecutor), assurance: await (assuranceExecutor?.inspectCapabilities?.() ?? assuranceExecutor?.capabilities?.() ?? { adapters: [] }),
          });
          if (url.pathname === "/v1/worlds") return send(200, runtime.list());
          if (parts.length === 3 && parts[0] === "v1" && parts[1] === "worlds")
            return send(200, runtime.get(parts[2]));
        }
        if(req.method==="POST"&&parts.length===4&&parts[0]==="v1"&&parts[1]==="builds"&&parts[3]==="cancel")return send(200,builds.cancel(parts[2]));
        if (req.method === "POST" && parts.length === 4 && parts[0] === 'v1' && parts[1] === 'assurance' && parts[2] === 'surfaces') {
          if(!['capability','launch','close','browserLaunch','browserReadDownload','browserClose','browserReconcile','browserActor','browserActorRevoke','deviceCapability','deviceLaunch','deviceAct','deviceClose'].includes(parts[3])||!body||Object.keys(body).some(key=>!['tenantId','repositoryId','sourceAccessRef','revision','sourcePath','sourcePaths','runtimeId','sessionId','browserId','guid','maximumBytes','runId','pass','fundingMode','executionDeadline','hostBoot','origin','platform','plan','deviceId','requestId','nodeId','intentDigest','actorProfile','environment','stateJson','grantGeneration'].includes(key)))throw new Error('Invalid repository surface request');
          if(['browserLaunch','capability','browserActor'].includes(parts[3]) && (dedicatedTenant || body.fundingMode!==undefined)) {
            const controls=assuranceExecutor.operatorProofControls, deadline=Date.parse(body.executionDeadline);
            if(!dedicatedTenant || body.fundingMode!=='dedicated-host' || !Number.isFinite(deadline) || deadline<=Date.now() || deadline>Date.now()+30*60*1000 || deadline>hostExpiry || !/^[a-f0-9-]{36}$/u.test(body.hostBoot??'') || parts[3]==='browserLaunch'&&!/^explorer-[a-f0-9]{32}$/u.test(body.runId??'') || body.sessionId!==undefined
              || controls?.funding!=='dedicated-host' || parts[3]==='browserLaunch'&&(controls.browserLease!==true || controls.browserCpu!==1 || controls.browserMemoryMiB!==768) || controls.serviceCpu!==1 || controls.serviceMemoryMiB!==1024 || controls.egress!=='denied') throw new Error('Dedicated surface execution requires an exact bounded funding binding and its owned service');
          }
          const controller=new AbortController();const disconnected=()=>{if(!res.writableEnded)controller.abort(new Error('Surface consumer disconnected'));};res.once('close',disconnected);
          const materializeBrowser=parts[3]==='browserLaunch'&&body.runId!==undefined?async(run,onFailure)=>{
            const identity={tenantId:body.tenantId,repositoryId:body.repositoryId,requestId:randomUUID()};
            const scopeFile=path.join(assuranceLedger,`browser-preparation-${identity.requestId}.resources.json`);
            const engineId=(await backend.identity?.())?.id;
            const scope=await createAssuranceRequestScope(scopeFile,identity,engineId,daemonWriter.authority,{sourceAccessRef:body.sourceAccessRef,grantGeneration:body.grantGeneration},backend);
            try{
              const runtime=await withAssuranceRequestScope(scope,run);
              // Materialization's returned runtime now owns its source-image
              // lease. Build/source resources keep their own durable journals;
              // this failure-only scope must never reclaim that live lease.
              if(scope.record.pendingMutations.length){await runtime.releaseImage?.();throw new Error('Browser materialization has an unsettled external mutation');}
              fs.unlinkSync(scopeFile);return runtime;
            }
            catch(error){
              const cleanup=await recoverAssuranceRequestScope(scopeFile,{identity,recover:recoverRequestResource,settledOwner:true,writerFence:daemonWriter.authority,engineId,backend});
              onFailure(cleanup);throw error;
            }
          }:undefined;
          try{return send(200,await withSourceOperation(body,()=>assuranceExecutor.surface(parts[3],body,{signal:controller.signal,...(materializeBrowser?{materializeBrowser}:{})})));}finally{res.removeListener('close',disconnected);}
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/boundaries/discover") {
          if(typeof assuranceExecutor?.discoverBoundaries!=="function" || !body || typeof body!=="object" || Array.isArray(body) || Object.keys(body).filter(key=>key!=="observed").sort().join(",")!=="entryPath,repositoryId,revision,sourceAccessRef,tenantId") throw new Error("Invalid boundary discovery request");
          return send(200,await withSourceOperation(body,()=>assuranceExecutor.discoverBoundaries(body)));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/module-boundaries/discover") {
          if(typeof assuranceExecutor?.discoverModuleBoundaries!=="function" || !body || typeof body!=="object" || Array.isArray(body) || Object.keys(body).sort().join(",")!=="entryPath,repositoryId,revision,sourceAccessRef,symbol,tenantId") throw new Error("Invalid module boundary discovery request");
          return send(200,await withSourceOperation(body,()=>assuranceExecutor.discoverModuleBoundaries(body)));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/module-worlds/rebind") {
          if(typeof assuranceExecutor?.rebindModuleWorld!=="function" || !body || typeof body!=="object" || Array.isArray(body) || Object.keys(body).sort().join(",")!=="inventory,plan,repositoryId,revision,sourceAccessRef,tenantId") throw new Error("Invalid module world rebinding");
          return send(200,await withSourceOperation(body,()=>assuranceExecutor.rebindModuleWorld(body)));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/network-calibrations") {
          if (typeof assuranceExecutor?.calibrateNetwork !== "function") return send(404, { error: "Network calibration is not enabled on this worker" });
          return send(200, await assuranceExecutor.calibrateNetwork(body));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/jvm-source/discover") {
          validateJvmSourceFactsRequest(body);
          const controller=new AbortController();const disconnected=()=>{if(!res.writableEnded)controller.abort(Error('Java authoring consumer disconnected'));};res.once('close',disconnected);
          try{return send(200,await withSourceOperation(body,()=>assuranceExecutor.discoverJvmSource(body,{signal:controller.signal})));}
          finally{res.off('close',disconnected);}
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/module-resources/discover") {
          if(typeof assuranceExecutor?.discoverModuleResources!=="function" || !body || Object.keys(body).some(key=>!["tenantId","repositoryId","sourceAccessRef","revision","entrypointPath"].includes(key))) throw new Error("Invalid module resource discovery request");
          return send(200,await withSourceOperation(body,()=>assuranceExecutor.discoverModuleResources(body)));
        }
        if (req.method === 'POST' && url.pathname === '/v1/assurance/repository-assessment') {
          if (typeof assuranceExecutor?.assessRepository !== 'function' || !body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'grantGeneration,repositoryId,revision,sourceAccessRef,tenantId') return send(400, { error: 'Invalid repository assessment request', code: 'ASSESSMENT_REQUEST_INVALID' });
          const controller = new AbortController();
          const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Assessment consumer disconnected')); };
          res.once('close', disconnected);
          try { return send(200, await withSourceOperation(body, () => assuranceExecutor.assessRepository(body, { signal: controller.signal }))); }
          catch (error) {
            if (error?.code === 'ASSESSMENT_BUSY') return send(503, { error: 'Repository assessment capacity is busy', code: 'ASSESSMENT_BUSY' });
            if (error?.message === 'ASSESSMENT_REQUEST_INVALID') return send(400, { error: 'Invalid repository assessment request', code: 'ASSESSMENT_REQUEST_INVALID' });
            if (error?.message === 'ASSESSMENT_SOURCE_NOT_AUTHORIZED') return send(403, { error: 'Repository source grant is not active', code: 'ASSESSMENT_SOURCE_NOT_AUTHORIZED' });
            return send(503, { error: 'Repository assessment unavailable', code: 'ASSESSMENT_UNAVAILABLE' });
          }
          finally { res.removeListener('close', disconnected); }
        }
        if(req.method==='POST'&&url.pathname==='/v1/assurance/source-capability/check'){
          if(typeof assuranceExecutor?.checkSourceCapability!=='function')throw Error('Source capability check is unavailable');
          return send(200,await assuranceExecutor.checkSourceCapability(body));
        }
        if(req.method==='POST'&&url.pathname==='/v1/assurance/base-artifact-readiness'){
          if(typeof microvmPlacementProvider?.baseReadiness!=='function'||!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='grantGeneration,repositoryId,sourceAccessRef,tenantId')throw Error('Reusable base readiness requires exact MicroVM source authority');
          // The host's isolation travels with its readiness. A consumer may
          // accept an uncertified base only from a live host pinned to its tenant.
          return send(200,{...await microvmPlacementProvider.baseReadiness(body),isolation});
        }
        if(req.method==='POST'&&url.pathname==='/v1/assurance/physical-host-cap-readiness'){
          if(typeof microvmPlacementProvider?.physicalCapReadiness!=='function'||!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='attemptId,expiresAt,grantGeneration,leaseId,repositoryId,sourceAccessRef,tenantId')throw Error('Physical host-cap readiness requires exact MicroVM quote and source authority');
          return send(200,await microvmPlacementProvider.physicalCapReadiness(body));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/candidates/rebind") {
          if (typeof assuranceExecutor?.rebindCandidate !== "function" || !body || Object.keys(body).some(key => !["tenantId", "repositoryId", "sourceAccessRef", "revision", "boundaryBindings", "controls"].includes(key))) throw new Error("Invalid candidate boundary rebinding");
          return send(200, await withSourceOperation(body,()=>assuranceExecutor.rebindCandidate(body)));
        }
        if(req.method==='POST'&&url.pathname==='/v1/assurance/candidate-projection/readiness'){
          if(typeof assuranceExecutor?.probeCandidateProjection!=='function')throw Error('Shared candidate projection is unavailable');
          return send(200,assuranceExecutor.probeCandidateProjection(body));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/candidates/prepare") {
          if (!body || typeof body !== 'object' || Array.isArray(body))
            throw Error('Signed guest candidate preparation is unavailable');
          if(typeof assuranceExecutor?.prepareGuestCandidate==='function')
            return send(200, await withSourceOperation(body,()=>assuranceExecutor.prepareGuestCandidate(body)));
          if(typeof microvmPlacementProvider?.prepareCandidate!=='function'||typeof assuranceExecutor?.assertSourceAuthority!=='function')
            throw Error('Signed candidate host placement is unavailable');
          await assuranceExecutor.assertSourceAuthority({tenantId:body.tenantId,repositoryId:body.repositoryId,
            revision:body.baseRevision,sourceAccessRef:body.sourceAccessRef,
            sourceAuthority:{sourceAccessRef:body.sourceAccessRef,grantGeneration:body.grantGeneration}});
          return send(200,await withSourceOperation(body,()=>microvmPlacementProvider.prepareCandidate(body)));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/candidates/status") {
          if (!body || typeof body !== 'object' || Array.isArray(body))
            throw Error('Guest candidate status is unavailable');
          if(typeof assuranceExecutor?.guestCandidateStatus==='function')return send(200,assuranceExecutor.guestCandidateStatus(body));
          if(typeof microvmPlacementProvider?.candidateStatus!=='function')
            throw Error('Candidate host recovery is unavailable');
          return send(200,await microvmPlacementProvider.candidateStatus(body));
        }
        if(req.method==='POST'&&url.pathname==='/v1/assurance/candidates/export'){
          if(!body||typeof body!=='object'||Array.isArray(body))throw Error('Candidate delta export is unavailable');
          if(typeof assuranceExecutor?.exportGuestCandidateDelta==='function')
            return send(200,await withSourceOperation(body,()=>assuranceExecutor.exportGuestCandidateDelta(body)));
          if(typeof microvmPlacementProvider?.exportCandidateDelta!=='function'||typeof assuranceExecutor?.assertSourceAuthority!=='function'
            ||Object.keys(body).sort().join(',')!=='candidateRequest,offset'||!Number.isSafeInteger(body.offset)||body.offset<0)
            throw Error('Candidate host delta export is unavailable');
          const request=body.candidateRequest;
          if(!request||typeof request!=='object'||Array.isArray(request))throw Error('Candidate export request is invalid');
          await assuranceExecutor.assertSourceAuthority({tenantId:request.tenantId,repositoryId:request.repositoryId,
            revision:request.baseRevision,sourceAccessRef:request.sourceAccessRef,
            sourceAuthority:{sourceAccessRef:request.sourceAccessRef,grantGeneration:request.grantGeneration}});
          return send(200,await withSourceOperation(request,()=>microvmPlacementProvider.exportCandidateDelta(request,body.offset)));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/candidates" && body?.fundingMode === "operator") {
          const { fundingMode: _fundingMode, executionDeadline, ...candidate } = body;
          if (!operatorFundedCandidates || typeof assuranceExecutor?.admitOperatorCandidate !== "function"
            || Object.keys(candidate).sort().join(",") !== "baseRevision,expectedTree,patch,patchDigest,repositoryId,sourceAccessRef,tenantId")
            throw new Error("Invalid operator candidate admission");
          const now = Date.now(), deadline = parseEvidenceExecutionDeadline(executionDeadline);
          if (deadline === null || deadline <= now || deadline - now > EVIDENCE_MAX_EXECUTION_MS)
            throw Object.assign(new Error("Operator candidate deadline must be within 30 minutes"), { code: "EXECUTION_DEADLINE_INVALID" });
          return send(200, await withSourceOperation(candidate, () => assuranceExecutor.admitOperatorCandidate(candidate)));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/candidates" && body?.fundingMode !== undefined) {
          // A selected change on a dedicated tenant VM: the worker's compute
          // hold funds it, within one bounded deadline this host outlives.
          const { fundingMode, executionDeadline, ...candidate } = body;
          if (fundingMode !== "dedicated-host" || typeof assuranceExecutor?.admitDedicatedHostCandidate !== "function"
            || Object.keys(candidate).sort().join(",") !== "baseRevision,expectedTree,patch,patchDigest,repositoryId,sourceAccessRef,tenantId") throw new Error("Invalid dedicated-host candidate admission");
          if (!dedicatedTenant) throw Object.assign(new Error("Dedicated-host funding requires a dedicated tenant host"), { code: "DEDICATED_HOST_FUNDING_UNAVAILABLE" });
          const now = Date.now(), deadline = parseEvidenceExecutionDeadline(executionDeadline);
          if (deadline === null || deadline <= now || deadline - now > EVIDENCE_MAX_EXECUTION_MS) throw Object.assign(new Error("Dedicated-host candidate deadline must be in the future and at most 30 minutes ahead"), { code: "EXECUTION_DEADLINE_INVALID" });
          if (now >= hostExpiry) throw Object.assign(new Error("Dedicated host has expired"), { code: "DEDICATED_HOST_EXPIRED" });
          if (deadline > hostExpiry) throw Object.assign(new Error("Dedicated-host candidate deadline would pass the dedicated host expiry"), { code: "EXECUTION_DEADLINE_PAST_HOST_EXPIRY" });
          return send(200, await withSourceOperation(candidate, () => assuranceExecutor.admitDedicatedHostCandidate(candidate)));
        }
        if (req.method === "POST" && url.pathname === "/v1/assurance/candidates") {
          if (typeof assuranceExecutor?.admitCandidate !== "function" || !body || Object.keys(body).some(key => !["tenantId", "repositoryId", "sourceAccessRef", "baseRevision", "patch", "patchDigest"].includes(key))) throw new Error("Invalid source candidate admission");
          return send(200, await withSourceOperation(body,()=>assuranceExecutor.admitCandidate(body)));
        }
        if (req.method === "POST" && parts.length === 5 && parts[0] === "v1" && parts[1] === "assurance" && ["proofs","evidence-acquisitions"].includes(parts[2]) && parts[4] === "cancel") {
          const requestId = decodeURIComponent(parts[3]);
          const identity = item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(item);
          if (!identity(requestId) || !identity(body.tenantId) || !identity(body.repositoryId) || Object.keys(body).some(key => !["tenantId", "repositoryId"].includes(key))) throw new Error("Invalid assurance cancellation identity");
          const key=JSON.stringify([body.tenantId,body.repositoryId,requestId]);
          const prior=readAssurance(key);
          const purpose=parts[2]==="evidence-acquisitions"?"evidence-acquisition":"proof";
          if(prior&&(prior.purpose??"proof")!==purpose)throw new Error("Assurance request purpose differs");
          const active = assuranceRequests.get(key);
          saveAssurance(key,{...prior,purpose,cancelled:true,executionSettled:prior?.executionSettled===true||!prior&&!active});
          if (!active) {
            let settled=prior?.executionSettled===true||!prior;
            if(!settled&&prior.phase==='preparing-scope'&&!fs.existsSync(prior.scopeFile)){settled=true;saveAssurance(key,{...readAssurance(key),executionSettled:true});}
            if(!settled&&prior.scopeFile){
              try{
                if(prior.microvmAttempt===true)await microvmManager.reconcileRequest(microvmRequest(key));
                const cleanup=await recoverAssuranceRequestScope(prior.scopeFile,{identity:{tenantId:body.tenantId,repositoryId:body.repositoryId,requestId},recover:recoverRequestResource,settledOwner:true,writerFence:daemonWriter.authority,engineId:(await backend.identity?.())?.id,backend});
                const retired=cleanup.recoveredMutation?.kind==='GcpProofHostBootRetirement';
                settled=prior.mutationUncertain!==true||retired;
                saveAssurance(key,{...readAssurance(key),executionSettled:settled,mutationUncertain:prior.mutationUncertain===true&&!retired,recovered:true});
              }catch{/* Unknown or live ownership remains explicitly pending. */}
            }
            const obligation=settled?null:recoveryObligation(key,readAssurance(key));
            return send(200,{status:settled?'cancelled':'interrupted',executionSettled:settled,...(obligation?{recoveryObligation:obligation}:{})});
          }
          active.controller.abort(new Error("Assurance execution cancelled by caller"));
          if(prior?.microvmAttempt===true){
            if(active.started)return send(200,{status:'interrupted',executionSettled:false});
            try{
              microvmManager.abandonUnstarted(active.envelope);
              await recoverAssuranceRequestScope(prior.scopeFile,{identity:microvmRequest(key),recover:recoverRequestResource,settledOwner:true,writerFence:daemonWriter.authority,engineId:(await backend.identity?.())?.id,backend});
              saveAssurance(key,{...readAssurance(key),executionSettled:true});
              return send(200,{status:'cancelled',executionSettled:true});
            }catch{return send(200,{status:'interrupted',executionSettled:false});}
          }
          // Bypass the mutation queue: queued work must be cancellable too.
          // Settlement includes executor finally blocks and sandbox cleanup.
          if (active.started) {
            try { await active.done; } catch {}
            while(assuranceRequests.has(key))await new Promise(resolve=>setTimeout(resolve,10));
            if(readAssurance(key)?.executionSettled!==true)return send(200,{status:'interrupted',executionSettled:false});
          } else {
            // The queued closure checks this already-aborted signal before
            // allocating any resource. Reconcile its admitted scope now rather
            // than waiting behind unrelated work or acknowledging cleanup early.
            try {
              await recoverAssuranceRequestScope(prior.scopeFile,{identity:{tenantId:body.tenantId,repositoryId:body.repositoryId,requestId},recover:recoverRequestResource,settledOwner:true,writerFence:daemonWriter.authority,engineId:(await backend.identity?.())?.id,backend});
              saveAssurance(key,{...readAssurance(key),executionSettled:true});
            } catch { return send(200,{status:'interrupted',executionSettled:false}); }
          }
          return send(200, { status: "cancelled", executionSettled: true });
        }
        if (req.method === "POST" && parts.length === 5 && parts[0] === "v1" && parts[1] === "assurance" && ["proofs","evidence-acquisitions"].includes(parts[2]) && parts[4] === "reconcile") {
          const requestId = decodeURIComponent(parts[3]);
          const identity = item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(item);
          if (!identity(requestId) || !identity(body?.tenantId) || !identity(body?.repositoryId) || Object.keys(body ?? {}).some(key => !["tenantId", "repositoryId"].includes(key))) throw new Error("Invalid assurance reconciliation identity");
          const key=JSON.stringify([body.tenantId,body.repositoryId,requestId]), retained=readAssurance(key);
          if(!retained) return send(200,{status:'absent'});
          if((retained.purpose??"proof")!==(parts[2]==="evidence-acquisitions"?"evidence-acquisition":"proof"))throw new Error("Assurance request purpose differs");
          if(retained.key!==key) throw new Error('Assurance reconciliation identity mismatch');
          if(retained.microvmAttempt===true&&retained.mutationUncertain!==true&&!retained.executionSettled&&!assuranceRequests.has(key)&&!assuranceAdmissions.has(key)){
            try{
              await microvmManager.reconcileRequest(microvmRequest(key));
              if(retained.scopeFile&&fs.existsSync(retained.scopeFile))await recoverAssuranceRequestScope(retained.scopeFile,{identity:microvmRequest(key),recover:recoverRequestResource,settledOwner:true,writerFence:daemonWriter.authority,engineId:(await backend.identity?.())?.id,backend});
              saveAssurance(key,{...readAssurance(key),executionSettled:true,recovered:true});
            }catch{/* Unknown guest effects or resource ownership remain explicit. */}
          }
          const current=readAssurance(key);
          if(current.result && current.executionSettled===true) return send(200,{status:'completed',executionSettled:true,result:current.result});
          const obligation=recoveryObligation(key,current);
          return send(200,{status:current.cancelled?'cancelled':assuranceRequests.has(key)||assuranceAdmissions.has(key)?'running':'interrupted',executionSettled:current.executionSettled===true,...(obligation?{recoveryObligation:obligation}:{})});
        }
        if (req.method === "POST" && ["/v1/assurance/proofs","/v1/assurance/evidence-acquisitions"].includes(url.pathname)) {
          if (!assuranceExecutor) throw new Error("Assurance proof execution is not configured on this daemon.");
          const purpose=url.pathname.endsWith("/evidence-acquisitions")?"evidence-acquisition":"proof";
          {const refusal=assuranceProofRequestRefusal(body,purpose);if(refusal)throw Object.assign(new Error(`Invalid assurance proof request: ${refusal}.`),{code:"ASSURANCE_PROOF_REQUEST_INVALID"});}
          const fundingMode=body.request.fundingMode;
          if(purpose==='proof'&&(fundingMode==='operator'||fundingMode==='dedicated-host')){
            // Both lanes run only built-in drivers with pinned, resource-bound
            // builds and fixed guest limits. Native device guests and their
            // independent observers are owned by this daemon's surface manager.
            // Neither funding lane grants runtime egress.
            const controls=assuranceExecutor.operatorProofControls;
            const nodes=body.request.proofIntent.nodes;
            const boundedTerminal=node=>{
              if(node.input?.terminal===undefined)return true;
              try{
                admitTerminalPlan(node.input.terminal,{plan:{inputs:{stdin:node.input.world?.inputs?.stdin}}});
                return true;
              }catch{return false;}
            };
            const boundedOwnerDelivery=node=>{
              const input=node.input;
              if(typeof input?.scriptPath!=='string'||!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(input.scriptPath)
                ||input.runtimeId!==`container:${input.scriptPath}`||input.world?.kind!=='WorldsWorldPlan'
                ||Object.keys(input).some(key=>!['scriptPath','runtimeId','world','ownerDelivery','terminal'].includes(key)))return false;
              try{
                const delivery=admitOwnerContainerDelivery(input.ownerDelivery);
                if(input.terminal!==undefined)admitOwnerTerminalPlan(input.terminal,delivery);
                return true;
              }catch{return false;}
            };
            const boundedSourceBoundRuntime=input=>input.runtimeId===undefined
              ||typeof input.scriptPath==='string'
                &&/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(input.scriptPath)
                &&input.runtimeId===`container:${input.scriptPath}`;
            const nativeCapability=assuranceExecutor.capabilities().fundedDeviceJob;
            const boundedNativeDevice=node=>{
              const platform=node.driverId==='device-atspi'?'linux-desktop-atspi-v2'
                :node.driverId==='device-android'?'android-emulator-v1':null;
              const value=node.input;
              return platform!==null&&node.role==='trigger'
                &&nativeCapability?.version===1&&nativeCapability.settlement==='assurance-proof-job-v1'
                &&nativeCapability.platforms.includes(platform)
                &&value&&typeof value==='object'&&!Array.isArray(value)
                &&Object.keys(value).sort().join(',')==='app,plan,platform,revision,sourcePaths'
                &&value.platform===platform&&value.revision===body.request.revision
                &&typeof value.app==='string'&&value.app.length>0
                &&Array.isArray(value.plan)&&value.plan.length>0&&value.plan.length<=32
                &&Array.isArray(value.sourcePaths)&&value.sourcePaths.length>0&&value.sourcePaths.length<=128;
            };
            const boundedBrowser=node=>{
              if(node.driverId!=='playwright-browser'||node.role!=='trigger'||node.input?.revision!==body.request.revision)return false;
              const capability=assuranceExecutor.capabilities().fundedBrowserJob;
              if(capability?.version!==1||capability.scope!=='owned-repository-same-origin'||capability.settlement!=='assurance-proof-job-v1'||controls.browserCpu!==1||controls.browserMemoryMiB!==768)return false;
              try{validateRepositoryBrowserInput(node.input);return true;}catch{return false;}
            };
            const boundedNativeEntry=node=>{
              if(node.driverId!=='repository-runtime'||!['trigger','observation'].includes(node.role)||node.code!=='executed')return false;
              const capability=assuranceExecutor.capabilities().adapters.find(adapter=>adapter.id==='repository-runtime');
              if(!capability?.inputModes?.includes('native-go-entry')||capability.nativeGoEntry?.version!==1)return false;
              try{
                validateNativeGoInvocation(node.input);
                const policy=validateNativeEntryPolicy(capability.nativeGoEntry.policy);
                return policy.cpus<=controls.processCpu&&policy.memoryMiB<=controls.processMemoryMiB
                  &&policy.timeoutMs<=EVIDENCE_MAX_EXECUTION_MS;
              }catch{return false;}
            };
            const boundedDriver=node=>['http-service','value','equal','service-match'].includes(node.driverId)
              ||boundedNativeDevice(node)
              ||boundedBrowser(node)
              ||boundedNativeEntry(node)
              ||node.driverId==='repository-runtime'&&controls?.processCpu===1&&controls?.processMemoryMiB===1024
                &&(node.input?.ownerDelivery!==undefined?boundedOwnerDelivery(node):typeof node.input?.scriptPath==='string'
                  &&node.input.world?.kind==='WorldsWorldPlan'
                  &&Object.keys(node.input).every(key=>['scriptPath','runtimeId','world','terminal','moduleTier','networkWorld','storageWorld','batch','attributeResolution','registryResolution'].includes(key))
                  &&boundedSourceBoundRuntime(node.input)
                  &&boundedTerminal(node));
            if(fundingMode==='dedicated-host'&&!dedicatedTenant)throw Object.assign(Error('Dedicated-host funding requires a dedicated tenant host'),{code:'DEDICATED_HOST_FUNDING_UNAVAILABLE'});
            if(!assuranceExecutor.sourceGrants||!body.request.sourceAuthority||body.request.sourceAuthority.grantGeneration<1
              ||!controls||controls.version!==1||controls.egress!=='denied'||controls.maxWallMs!==EVIDENCE_MAX_EXECUTION_MS
              ||!Number.isFinite(controls.buildCpu)||controls.buildCpu<=0||!Number.isSafeInteger(controls.buildMemoryMiB)||controls.buildMemoryMiB<256
              ||controls.serviceCpu!==1||controls.serviceMemoryMiB!==1024
              ||(fundingMode==='dedicated-host'?controls.funding!=='dedicated-host'||controls.buildEgress!==dedicatedTenant.egress.build:controls.funding!==undefined||!['denied','dependency-install'].includes(controls.buildEgress))
              ||nodes.some(node=>!boundedDriver(node)))
              throw Error(fundingMode==='dedicated-host'?'Dedicated-host proof lacks bounded built-in service controls':'Operator-funded local proof lacks bounded built-in service controls');
          }
          const respondAsync=purpose==='evidence-acquisition'&&String(req.headers.prefer??'').split(',').some(preference=>/^respond-async(?:\s*;.*)?$/iu.test(preference.trim()));
          const key = JSON.stringify([body.request.tenantId, body.request.repositoryId, body.request.requestId]);
          const inputDigest=assuranceDigest(body);
          const retained=readAssurance(key);
          if(retained){
            if(retained.inputDigest!==inputDigest||retained.purpose!==purpose)throw Object.assign(new Error('Assurance request identity has different or unverified input'),{code:'CONFLICT'});
            const status=retained.result&&retained.executionSettled===true?'completed':retained.cancelled?'cancelled':assuranceRequests.has(key)||assuranceAdmissions.has(key)?'running':'interrupted';
            return send(status==='running'?202:200,{kind:'WorldsAssuranceAdmission',version:1,requestId:body.request.requestId,inputDigest,status,executionSettled:retained.executionSettled===true,...(status==='completed'?{result:retained.result}:{})});
          }
          if(respondAsync&&body.request.fundingMode===undefined)throw new Error('Async evidence acquisition requires an explicit funding mode');
          const admissionTime=Date.now();
          const boundedExecution=purpose==='evidence-acquisition'||fundingMode==='operator'||fundingMode==='dedicated-host';
          const requestedDeadline=boundedExecution&&body.request.executionDeadline!==undefined?parseEvidenceExecutionDeadline(body.request.executionDeadline):undefined;
          if(boundedExecution&&body.request.executionDeadline!==undefined&&(requestedDeadline===null||requestedDeadline<=admissionTime||requestedDeadline-admissionTime>EVIDENCE_MAX_LEASE_HORIZON_MS))throw Object.assign(new Error('Assurance execution deadline is expired or exceeds the lease horizon'),{code:'EXECUTION_DEADLINE_INVALID'});
          if(fundingMode==='dedicated-host'&&requestedDeadline-admissionTime>EVIDENCE_MAX_EXECUTION_MS)throw Object.assign(new Error('Dedicated-host execution deadline must be at most 30 minutes ahead'),{code:'EXECUTION_DEADLINE_INVALID'});
          if(admissionTime>=hostExpiry)throw Object.assign(new Error('Dedicated host has expired'),{code:'DEDICATED_HOST_EXPIRED'});
          if(requestedDeadline!==undefined&&requestedDeadline>hostExpiry)throw Object.assign(new Error('Assurance execution deadline would pass the dedicated host expiry'),{code:'EXECUTION_DEADLINE_PAST_HOST_EXPIRY'});
          // A paid lease may remain valid for retries after this worker's
          // maximum run. Its exact expiry stays bound to the input digest;
          // this admission's actual work is always capped at 30 minutes.
          // A dedicated host also bounds every execution by its own deletion time.
          const executionBound=Math.min(boundedExecution?Math.min(requestedDeadline??Infinity,admissionTime+EVIDENCE_MAX_EXECUTION_MS):Infinity,hostExpiry);
          const executionDeadline=Number.isFinite(executionBound)?executionBound:undefined;
          if (assuranceRequests.has(key) || assuranceAdmissions.has(key)) throw Object.assign(new Error("Assurance request is already being admitted or executed"), { code: "CONFLICT" });
          const sourceSetScopes=requestHttpSourceSet(body.request)?httpSourceSetScopes(body.request):null;
          if(sourceSetScopes&&microvmManager)throw Error('Live HTTP source sets require co-located source grants on the owned OCI host');
          assuranceAdmissions.add(key);
          if(sourceSetScopes)sourceSetAdmissions.set(key,sourceSetScopes);
          const controller = new AbortController();
          // Admission transferred ownership to this durable request. A broken
          // consumer connection must not cancel it: the consumer can reattach
          // through reconciliation. Explicit cancellation and daemon shutdown
          // still abort this controller and await owned-resource cleanup.
          const active = { controller, done: null, started: false, ...(microvmManager?{envelope:body}:{}) };
          let scope;
          try {
            if(assuranceExecutor.sourceGrants && typeof assuranceExecutor.assertSourceAuthority!=='function')throw new Error('Dynamic proof authority validation is unavailable');
            await assuranceExecutor.assertSourceAuthority?.(body.request);
            // Cancellation can publish a tombstone while the asynchronous
            // source check runs. Never replace that durable cancellation with
            // a newly admitted execution of the same request identity.
            if(readAssurance(key))throw Object.assign(new Error('Assurance request changed during authority admission'),{code:'CONFLICT'});
            if(executionDeadline!==undefined&&executionDeadline<=Date.now())throw Object.assign(new Error('Evidence execution deadline expired during admission'),{code:'EXECUTION_DEADLINE_INVALID'});
            saveAssurance(key,{purpose,inputDigest,...(sourceSetScopes?{sourceSetScopes}:{}),cancelled:false,executionSettled:false,phase:"preparing-scope",scopeFile:assuranceFile(key)+".resources.json",...(executionDeadline!==undefined?{executionDeadline:new Date(executionDeadline).toISOString(),...(requestedDeadline!==undefined?{requestedExecutionDeadline:body.request.executionDeadline}:{})}:{}),...(microvmManager?{microvmAttempt:true}:{})});
            scope=await createAssuranceRequestScope(assuranceFile(key)+'.resources.json',{tenantId:body.request.tenantId,repositoryId:body.request.repositoryId,requestId:body.request.requestId},(await backend.identity?.())?.id,daemonWriter.authority,body.request.sourceAuthority,backend);
          }
          finally { assuranceAdmissions.delete(key); sourceSetAdmissions.delete(key); }
          saveAssurance(key,{...readAssurance(key),phase:'scope-ready'});
          // Executions share a bounded lane, not the control mutation queue:
          // each owns its request scope, worlds and sessions.
          const done = assuranceLane.run(JSON.stringify([body.request.tenantId, body.request.repositoryId, body.request.revision]), async () => {
            controller.signal.throwIfAborted();
            active.started = true;
            if(readAssurance(key)?.cancelled)throw new Error('Assurance execution cancelled before allocation');
            if(executionDeadline!==undefined&&Date.now()>=executionDeadline)throw new Error('Evidence execution deadline expired before allocation');
            await assuranceExecutor.assertSourceAuthority?.(body.request);
            // This is diagnostic state, never proof evidence. Only fixed phase
            // names, bounded indices, source/image identities and timestamps
            // enter the durable ledger; source bytes and observations cannot.
            const onProgress = event => {
              try {
                if(!event||!ASSURANCE_PROGRESS_STAGES.has(event.stage))return;
                const current=readAssurance(key);
                if(!current||current.cancelled||current.executionSettled||current.result)return;
                const previous=current.progress??{kind:'WorldsAssuranceExecutionProgress',version:1,source:{repositoryId:body.request.repositoryId,revision:body.request.revision},attemptIndex:0,declaredTotalRuns:null,baselineRuns:null,completedRuns:0,runs:[]};
                const now=new Date().toISOString();
                const progress={...previous,stage:event.stage,updatedAt:now,remainingBudgetMs:executionDeadline===undefined?null:Math.max(0,executionDeadline-Date.now())};
                if(event.stage==='materializing'&&event.attemptIndex===1&&progress.attemptIndex===0){
                  progress.priorAttempt={attemptIndex:0,declaredTotalRuns:progress.declaredTotalRuns,completedRuns:progress.completedRuns,image:progress.image??null,finishedAt:now,runs:progress.runs};
                  progress.attemptIndex=1;progress.declaredTotalRuns=null;progress.baselineRuns=null;progress.completedRuns=0;progress.runs=[];delete progress.image;
                }
                if(event.attemptIndex!==undefined&&event.attemptIndex!==progress.attemptIndex)return;
                if(event.stage==='image-ready'&&/^sha256:[a-f0-9]{64}$/u.test(event.image??''))progress.image=event.image;
                if(event.stage==='run-plan'&&Number.isSafeInteger(event.totalRuns)&&event.totalRuns>=1&&event.totalRuns<=ASSURANCE_PROGRESS_MAX_RUNS
                    &&Number.isSafeInteger(event.baselineRuns)&&event.baselineRuns>=1&&event.baselineRuns<=3){progress.declaredTotalRuns=event.totalRuns;progress.baselineRuns=event.baselineRuns;}
                if(event.stage==='run'&&ASSURANCE_PROGRESS_PHASES.has(event.phase)&&Number.isSafeInteger(event.runIndex)&&event.runIndex>=0&&event.runIndex<ASSURANCE_PROGRESS_MAX_RUNS
                    &&(event.kind==='baseline'&&event.runIndex<(progress.baselineRuns??0)&&event.caseIndex===undefined||event.kind==='batch'&&Number.isSafeInteger(event.caseIndex)&&event.caseIndex>=0&&event.caseIndex<160&&event.replicaIndex>=0&&event.replicaIndex<=1&&event.runIndex===progress.baselineRuns+event.caseIndex*2+event.replicaIndex)){
                  const runs=[...progress.runs];
                  let run=runs.find(item=>item.index===event.runIndex);
                  if(!run){run={index:event.runIndex,kind:event.kind,...(event.kind==='batch'?{caseIndex:event.caseIndex,replicaIndex:event.replicaIndex}:{}),phases:{}};runs.push(run);runs.sort((a,b)=>a.index-b.index);}
                  run={...run,phases:{...run.phases,[event.phase]:now}};
                  runs[runs.findIndex(item=>item.index===event.runIndex)]=run;
                  progress.runs=runs;
                  progress.completedRuns=runs.filter(item=>item.phases.cleaned!==undefined).length;
                }
                if(Buffer.byteLength(JSON.stringify(progress))>524288)return;
                saveAssurance(key,{...current,progress});
              }catch{/* Progress persistence must not change proof or cleanup semantics. */}
            };
            onProgress({stage:'executor-running'});
            const result = await withAssuranceRequestScope(scope,()=>microvmManager?microvmManager.execute(body,{signal:controller.signal,validateResult:value=>validAssuranceProofResult(value,body.request.proofNodeIds,purpose,body.request.schemaVersion===2?body.prerequisite:undefined)}):assuranceExecutor.execute(body, { signal: controller.signal, resourceScope:scope.record.identity, onProgress }));
            controller.signal.throwIfAborted();
            if(executionDeadline!==undefined&&Date.now()>=executionDeadline)throw new Error('Evidence execution deadline expired before result sealing');
            if (!validAssuranceProofResult(result, body.request.proofNodeIds,purpose,body.request.schemaVersion===2?body.prerequisite:undefined)) throw new Error("Assurance proof executor returned an invalid or incomplete sealed result.");
            // The caller may lose its own durable write after this point. Seal
            // the validated result at the execution owner before cleanup and
            // response transmission so reconciliation never invents a pass or
            // repeats an effect merely because the consumer ran out of space.
            saveAssurance(key,{...readAssurance(key),phase:'result-ready',result});
            return result;
          });
          active.done = done;
          assuranceRequests.set(key, active);
          if(executionDeadline!==undefined){
            active.deadlineTimer=setTimeout(()=>{
              try{
                const current=readAssurance(key);
                if(current&&!current.result&&!current.executionSettled)saveAssurance(key,{...current,cancelled:true,expired:true});
              }catch{/* Abort still prevents further owned work if the ledger is unavailable. */}
              controller.abort(new Error('Evidence execution deadline expired'));
            },Math.max(0,executionDeadline-Date.now()));
            active.deadlineTimer.unref();
          }
          // The execution owner outlives the HTTP exchange. Async admission
          // only changes when the consumer receives its response; the same
          // result sealing, resource recovery and cancellation rules apply.
          const completion=(async()=>{
            try {
              let failure,result;
              try { result=await done; }catch(error){failure=error;}
              const mutationUncertain=failure?.code==='CLEANUP_UNCONFIRMED'&&failure.mutationUncertain===true;
              if(mutationUncertain)saveAssurance(key,{...readAssurance(key),executionSettled:false,mutationUncertain:true});
              try {
                await recoverAssuranceRequestScope(scope.file,{identity:scope.record.identity,recover:recoverRequestResource,settledOwner:true,writerFence:daemonWriter.authority,engineId:(await backend.identity?.())?.id,backend});
                if(microvmManager&&result!==undefined)await microvmManager.settle(body);
                saveAssurance(key,{...readAssurance(key),executionSettled:!mutationUncertain,...(mutationUncertain?{mutationUncertain:true}:{})});
              }catch(error){saveAssurance(key,{...readAssurance(key),executionSettled:false});failure=Object.assign(new Error('Assurance request resource cleanup remains unconfirmed',{cause:error}),{code:'CLEANUP_UNCONFIRMED'});}
              if(failure)throw failure;
              return result;
            }
            finally { clearTimeout(active.deadlineTimer); assuranceRequests.delete(key); }
          })();
          active.completion=completion;
          if(respondAsync){
            // Detached rejections remain observable as interrupted durable
            // records through reconciliation, never as unhandled promises.
            completion.catch(()=>{});
            return send(202,{kind:'WorldsAssuranceAdmission',version:1,requestId:body.request.requestId,inputDigest,status:'running',executionSettled:false});
          }
          return send(200,await completion);
        }
        const result = await serial(async () => {
          if(req.method==='POST'&&url.pathname==='/v1/retention-plan'){
            if(!body||Object.keys(body).length)throw new Error('Retention plan takes no input');return planSnapshotRetention({runtime,pins});
          }
          if(req.method==='POST'&&url.pathname==='/v1/retention-pins/acquire'){
            if(!body||Object.keys(body).some(k=>!['requestKey','artifact','consumer','reason'].includes(k)))throw new Error('Invalid pin acquisition input');
            return pins.acquire(body.requestKey,{artifact:body.artifact,consumer:body.consumer,reason:body.reason});
          }
          if(req.method==='POST'&&url.pathname==='/v1/retention-pins/release'){
            if(!body||Object.keys(body).some(k=>k!=='requestKey'))throw new Error('Invalid pin release input');return pins.release(body.requestKey);
          }
          if(req.method==="POST"&&url.pathname==="/v1/builds")return builds.submit(body);
          if (req.method === "GET" && url.pathname === "/v1/scheduler")
            return scheduler.status();
          if (req.method === "POST" && url.pathname === "/v1/service-reruns") return reruns.run(body);
          if (req.method === "POST" && url.pathname === "/v1/service-resolutions") {
            if(!body.request||Object.keys(body).some(k=>!["request","candidate","semantics"].includes(k))||((body.candidate===undefined)===(body.semantics===undefined))) throw new Error("Resolution requires exactly one candidate or semantics input");
            services.verifyServiceGap(body.request);
            return resolver.resolve(body.request,{resolveEvidence:async()=>body.candidate??body.semantics});
          }
          if (req.method === "POST" && url.pathname === "/v1/models/generate") {
            const candidate = generateServiceCandidate(body);
            return { candidate, description: catalogue.describe(candidate) };
          }
          if (req.method === "POST" && url.pathname === "/v1/models/describe")
            return catalogue.describe(body);
          if (req.method === "POST" && url.pathname === "/v1/models/admit")
            return catalogue.ensure(body);
          if (req.method === "GET" && parts.length === 3 && parts[0] === "v1" && parts[1] === "models")
            return catalogue.get(decodeURIComponent(parts[2]));
          if (req.method === "POST" && url.pathname === "/v1/repository-capabilities") {
            if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["discovery", "modelIds"].includes(key)) || !Array.isArray(body.modelIds) || body.modelIds.length > 128 || body.modelIds.some(id => typeof id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(id)) || new Set(body.modelIds).size !== body.modelIds.length) throw new Error("Repository capability binding requires one discovery and distinct validated model IDs.");
            return bindRepositoryCapabilities({ discovery: body.discovery, models: body.modelIds.map(modelId => catalogue.get(modelId)) });
          }
          if (req.method === "POST" && url.pathname === "/v1/twins")
            return runtime.forkTwins(
              body.checkpoint,
              body.baselinePlan,
              body.candidatePlan,
              { ttlMs: body.ttlMs },
            );
          if (req.method === "POST" && url.pathname === "/v1/plan")
            return compileWorkloadPack(body.pack, body.options);
          if (req.method === "GET" && url.pathname.startsWith("/v1/assurance/evidence/")) {
            if (typeof assuranceExecutor?.evidence !== "function") throw new Error("Retained assurance evidence is not configured");
            return assuranceExecutor.evidence(decodeURIComponent(url.pathname.slice("/v1/assurance/evidence/".length)));
          }
          if (parts[0] !== "v1" || parts[1] !== "worlds")
            throw new Error("Unknown route");
          if (parts.length === 2 && req.method === "GET") return runtime.list();
          if (parts.length === 2 && req.method === "POST")
            return runtime.create(body.plan, {
              ttlMs: body.ttlMs,
              checkpoint: body.checkpoint,
              requestKey: body.requestKey,
              migration: body.migration,
            });
          const id = parts[2];
          if (req.method === "POST" && parts.length === 4 && parts[3] === "service-observations")
            return services.captureServiceGap(id,body);
          if (req.method === "POST" && parts[3] === "browser-cases")
            return services.browserCase(id, body);
          if (req.method === "POST" && parts[3] === "cases")
            return services.executeCase(id, body);
          if (req.method === "POST" && parts[3] === "browser")
            return services.browserAction(id, body);
          if (req.method === "POST" && parts[3] === "seal")
            return services.seal(id);
          if (parts.length === 3 && req.method === "GET")
            return runtime.get(id);
          if (parts.length === 3 && req.method === "DELETE")
            return services.teardown(id);
          if (req.method === "POST" && parts[3] === "exec")
            return runtime.exec(id, body.component, body.argv, {
              timeoutMs: body.timeoutMs,
            });
          if (req.method === "POST" && parts[3] === "heartbeat")
            return runtime.heartbeat(id, body.ttlMs);
          if (req.method === "POST" && parts[3] === "snapshot")
            return runtime.snapshot(id);
          throw new Error("Unknown route");
        });
        send(200, result);
      } catch (e) {
        const resourceFailure=workerResourceFailure(e.code);
        if(resourceFailure){const {status,...body}=resourceFailure;send(status,body);return;}
        send(["BUSY", "PENDING", "CONFLICT", "BUILD_STAGE_POOL_FULL", "RECORD_POOL_FULL", "RECORD_POOL_MISSING", "RECORD_BYTES_FULL", "JOURNAL_POOL_FULL", "JOURNAL_STORAGE_FULL", "JOURNAL_INCOMPLETE", "BUILD_RECORD_STORAGE_FULL", "BUILD_RECORD_GROWTH_FULL", "WORLD_RECORD_STORAGE_FULL", "WORLD_RECORD_GROWTH_FULL"].includes(e.code) ? 409 : 400, {
          error: e.message,
          ...(e.code ? { code: e.code, details: e.details } : {}),
        });
      }
    });
    server.on('upgrade',(request,socket,head)=>{
      try{const auth=request.headers.authorization??'',expected=`Bearer ${token}`;if(Buffer.byteLength(auth)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(auth),Buffer.from(expected)))throw new Error('Unauthorized');
        const url=new URL(request.url,'http://localhost'),match=/^\/v1\/assurance\/browser\/([a-f0-9-]{36})\/cdp$/.exec(url.pathname);if(!match||!/^([a-f0-9]{64})$/.test(url.searchParams.get('cap')??''))throw new Error('Invalid browser capability');
        const target=assuranceExecutor.browserTarget(match[1],url.searchParams.get('cap'));if(!target)throw new Error('Browser unavailable');let close;close=proxyHttpUpgrade(request,socket,head,{...target,onClose:event=>{upgradeConnections.delete(close);process.stderr.write(`WORLDS_CDP_RELAY_CLOSE=${JSON.stringify({hop:'worlds-upgrade',browserId:match[1],...event})}\n`);}});upgradeConnections.add(close);
      }catch{socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 10000;
    server.maxConnections = 64;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    const info = {
      url: `http://127.0.0.1:${server.address().port}`,
      token,
      pid: process.pid,
      version: "worlds.dev/v1alpha1",
    };
    publishDaemonMetadata(directory, info, { maxBytes: daemonMetadataMaxBytes, physicalFence: runtime.physicalDirectoryFence });
    timer = setInterval(
      () =>
        queue.maintain(() =>
          (async () => {
            scheduler.expire();
            for (const w of runtime.list())
              if (
                w.status !== "destroyed" &&
                (w.expiresAt <= Date.now() || runtime.reservationExpired(w))
              ) {
                try {
                  await services.teardown(w.id);
                } catch {}
              }
            await runtime.reconcileReservations({ onlyExpired: true });
          })(),
        ).catch(() => {}),
      reapMs,
    );
    timer.unref();
    let closing;
    return {
      runtime,
      scheduler,
      services,
      builds,
      pins,
      catalogue,
      resolver,
      reruns,
      info,
      close: () =>
        (closing ??= (async () => {
          const failures = [];
          const retained = (stage, error) => {
            // The guest serial is an operator diagnostic channel. Keep it
            // useful without printing tenant paths, provider responses, or
            // arbitrary error text during shutdown.
            const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(error.code) ? error.code : 'UNCLASSIFIED';
            process.stderr.write(`WORLDS_DAEMON_CLOSE_UNCERTAIN stage=${stage} code=${code}\n`);
            failures.push(error);
          };
          clearInterval(timer);
          try {
            for (const active of assuranceRequests.values()) active.controller.abort(new Error("the wrkr daemon is shutting down"));
            for (const stream of streams) stream.end();
            for (const close of upgradeConnections) close();
            await new Promise((resolve) => server.close(resolve));
            await queue.idle();
            await Promise.allSettled([...assuranceRequests.values()].map(active=>active.completion??active.done));
            for (const w of runtime.list())
              if (w.status !== "destroyed") {
                try {
                  await services.teardown(w.id);
                } catch (error) {
                  retained('service-teardown', error);
                }
              }
            try { await assuranceExecutor?.close?.(); } catch(error) { retained('assurance-executor', error); }
            try { await builds.close(); } catch(error) { retained('build-jobs', error); }
            try {
              for (const result of await runtime.reconcileReservations())
                if (result.error) retained('runtime-reservation', new Error(result.error));
            } catch (error) {
              retained('runtime-reconciliation', error);
            }
          } finally {
            try {
              await services.close();
            } catch (error) {
              retained('services-close', error);
            }
            try {
              scheduler.close();
            } catch (error) {
              retained('scheduler-close', error);
            }
            try{pins?.close();}catch(error){retained('pins-close', error);}
            fs.rmSync(path.join(directory, "daemon.json"), { force: true });
            unlock();
          }
          if (failures.length)
            throw new AggregateError(
              failures,
              "Daemon shutdown retained resources requiring recovery",
            );
        })()),
    };
  } catch (e) {
    clearInterval(timer);
    server?.close();
    try{await builds?.close();}catch(error){e=new AggregateError([e,error],"Daemon startup and build recovery failed");}
    try {
      await services?.close();
    } finally {
      try{pins?.close();}finally{scheduler?.close();unlock();}
    }
    throw e;
  }
}

// The refusal names which admission rule failed, bounded and without request values, so a caller is never
// left with an anonymous 400. Verifier messages are fixed text; any value-bearing detail is cut by the bound.
function boundedRefusal(error){return String(error?.message??error??'unknown').replace(/[ -]/gu,' ').slice(0,240);}
function assuranceProofRequestRefusal(value,purpose="proof") {
  const validSourceAuthority=request=>{
    const authority=request?.sourceAuthority;
    if(authority===undefined)return true;
    const id=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(value);
    return authority&&typeof authority==='object'&&!Array.isArray(authority)&&Object.keys(authority).sort().join(',')==='grantGeneration,sourceAccessRef'&&id(authority.sourceAccessRef)&&Number.isSafeInteger(authority.grantGeneration)&&authority.grantGeneration>=0&&(request.sourceAccessRef===undefined||request.sourceAccessRef===authority.sourceAccessRef);
  };
  if(value?.request?.schemaVersion===2){
    if(purpose!=="evidence-acquisition"||!value||Object.keys(value).sort().join(',')!=="prerequisite,request")return 'a schema-2 request is only a prerequisite evidence acquisition';
    const r=value.request,id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(x);
    if(Object.keys(r).some(k=>!['schemaVersion','requestId','tenantId','repositoryId','revision','sourceAccessRef','sourceAuthority','proofNodeIds','obligationIds','proofIntent','executionDeadline','fundingMode'].includes(k))||![r.requestId,r.tenantId,r.repositoryId,r.revision].every(id)||(r.sourceAccessRef!==undefined&&!id(r.sourceAccessRef))||!validSourceAuthority(r)||!Array.isArray(r.proofNodeIds)||r.proofNodeIds.length!==1||!r.proofNodeIds.every(id)||!Array.isArray(r.obligationIds)||r.obligationIds.length||r.proofIntent?.schemaVersion!==2||(r.executionDeadline!==undefined&&parseEvidenceExecutionDeadline(r.executionDeadline)===null)||(r.fundingMode!==undefined&&!['paid','operator'].includes(r.fundingMode))||(r.fundingMode==='paid'&&r.executionDeadline===undefined))return 'prerequisite acquisition request fields are invalid';
    try{const intent=verifyAssuranceProofIntent(r.proofIntent,{revision:r.revision,proofNodeIds:r.proofNodeIds});return assuranceDigest(value.prerequisite)===assuranceDigest(intent.acquisitionBasis)?null:'prerequisite differs from the intent acquisition basis';}catch(error){return `proof intent: ${boundedRefusal(error)}`;}
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["request", "analysis", "closure", "obligationIds"].includes(key))) return 'request envelope has unsupported fields';
  const request = value.request, analysis = value.analysis, closure = value.closure;
  if(request?.hostBoot!==undefined&&(request.fundingMode!=='dedicated-host'||!(/^[a-f0-9-]{36}$/u.test(request.hostBoot))))return 'hostBoot requires dedicated-host funding and a boot id';
  if(request?.executionDeadline!==undefined&&parseEvidenceExecutionDeadline(request.executionDeadline)===null)return 'executionDeadline is invalid';
  if(request?.fundingMode!==undefined&&!(purpose==='evidence-acquisition'?['paid','operator']:['operator','dedicated-host']).includes(request.fundingMode))return 'fundingMode is not admitted for this purpose';
  if(purpose==='proof'&&(request?.fundingMode!==undefined)!==(request?.executionDeadline!==undefined))return 'fundingMode and executionDeadline must be given together';
  if(request?.fundingMode==='paid'&&request.executionDeadline===undefined)return 'paid funding requires an executionDeadline';
  const id = item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(item);
  if (!(request && request.schemaVersion === 1 && validSourceAuthority(request) && [request.requestId, request.tenantId, request.repositoryId, request.revision, request.analysisDigest].every(id)
    && Array.isArray(request.proofNodeIds) && request.proofNodeIds.length > 0 && request.proofNodeIds.length <= 1024 && new Set(request.proofNodeIds).size === request.proofNodeIds.length && request.proofNodeIds.every(id)
    && Array.isArray(value.obligationIds) && (purpose === "evidence-acquisition" || value.obligationIds.length > 0) && value.obligationIds.length <= 65536 && new Set(value.obligationIds).size === value.obligationIds.length && value.obligationIds.every(id)
    && analysis && analysis.digest === request.analysisDigest && analysis.repositoryId === request.repositoryId && analysis.revision === request.revision && typeof analysis.graphDigest === "string" && /^[a-f0-9]{64}$/.test(analysis.graphDigest)
    && closure && closure.apiVersion === "worlds.dev/v1alpha1" && closure.kind === "CausalClosurePlan" && typeof closure.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(closure.digest))) return 'request identity, node ids, obligations, analysis, or closure are invalid';
  if(purpose==="evidence-acquisition"&&JSON.stringify(request.obligationIds)!==JSON.stringify(value.obligationIds))return 'obligationIds differ between request and envelope';
  if(request.proofIntent?.kind!==(purpose==="evidence-acquisition"?"qa-evidence-acquisition-intent":"qa-proof-intent"))return 'proof intent kind does not match the request purpose';
  try { verifyAssuranceProofIntent(request.proofIntent, {revision: request.revision, proofNodeIds: request.proofNodeIds}); return null; } catch (error) { return `proof intent: ${boundedRefusal(error)}`; }
}
function validAssuranceProofResult(value, requestedNodeIds,purpose="proof",prerequisite) {
  if(prerequisite!==undefined){if(value?.receipt?.version!==2||value.receipt.prerequisiteDigest!==assuranceDigest(prerequisite)||Object.hasOwn(value.receipt,'analysisDigest')||Object.hasOwn(value.receipt,'closureDigest'))return false;}
  else if(value?.receipt?.version===2)return false;
  if(purpose==="evidence-acquisition"?(value?.purpose!==purpose||value?.proofSatisfied!==false||value?.receipt?.kind!=="WorldsEvidenceAcquisitionReceipt"||value?.receipt?.proofSatisfied!==false):(value?.purpose==="evidence-acquisition"||value?.receipt?.kind==="WorldsEvidenceAcquisitionReceipt"))return false;
  if (!value || typeof value !== "object" || typeof value.evidenceDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.evidenceDigest) || !["passed", "diverged", "blocked"].includes(value.status) || !Array.isArray(value.proofNodeIds) || new Set(value.proofNodeIds).size !== value.proofNodeIds.length || value.proofNodeIds.some(id => !requestedNodeIds.includes(id))) return false;
  return value.status !== "passed" || value.proofNodeIds.length === requestedNodeIds.length;
}
