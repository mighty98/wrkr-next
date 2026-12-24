import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import fs from "node:fs";
import { Redactor, assertNoRetainedPrivateKeyBytes } from "@thewrkr/worlds-core/core/secrets";
import { EventEmitter } from "node:events";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  atomicWrite,
  readJson,
  digest,
  identifier,
} from "@thewrkr/worlds-store/core/persistence";
import { canonicalJson } from "@thewrkr/worlds-core/core/kernel";
import { verifyPlan, stateCompatibilityDigest } from "@thewrkr/worlds-core/core/workload";
import { compileCheckpointMigration } from '@thewrkr/worlds-core/state/checkpoint-migration';
import { importOwnedCheckpoint, validateOwnedCheckpointArchives } from '@thewrkr/worlds-core/state/checkpoint-import';
import { WorldRecordStore } from '@thewrkr/worlds-store/world/world-record-store';
import { boundRecentEvents, recentEventBytes } from '@thewrkr/worlds-store/core/recent-events';
import { SnapshotStorage } from '@thewrkr/worlds-store/core/snapshot-storage';
import { PhysicalDirectoryFence } from '@thewrkr/worlds-store/physical/physical-directory-fence';
import {restoreSourceBuildImage} from '@thewrkr/worlds-worker/build/source-build-artifact';

async function auditRetainedCheckpointArchive(file) {
  let tail = Buffer.alloc(0)
  for await (const chunk of fs.createReadStream(file, { flags: fs.constants.O_RDONLY })) {
    const window = tail.length ? Buffer.concat([tail, chunk]) : chunk
    assertNoRetainedPrivateKeyBytes(window, { label: 'retained checkpoint archive' })
    tail = window.subarray(Math.max(0, window.length - 96))
  }
}

// Preserve references held across awaits while reconciling a rejected candidate.
function reconcileRuntimeState(current,durable){
  const pending=[[current,durable]];
  while(pending.length){const [target,source]=pending.pop();
    for(const key of Object.keys(target))if(!Object.hasOwn(source,key))delete target[key];
    for(const [key,value]of Object.entries(source)){
      const old=Object.hasOwn(target,key)?target[key]:undefined;
      if(value&&typeof value==='object'&&old&&typeof old==='object'&&Array.isArray(old)===Array.isArray(value))pending.push([old,value]);
      else Object.defineProperty(target,key,{value:structuredClone(value),enumerable:true,writable:true,configurable:true});
    }
    if(Array.isArray(target))target.length=source.length;
  }
}

function readinessInspect(info) {
  const state = info?.State ?? {};
  return {
    running: state.Running === true,
    status: typeof state.Status === "string" ? state.Status : null,
    exitCode: Number.isInteger(state.ExitCode) ? state.ExitCode : null,
    oomKilled: state.OOMKilled === true,
    error: typeof state.Error === "string" ? state.Error : "",
    startedAt: typeof state.StartedAt === "string" ? state.StartedAt : null,
    finishedAt: typeof state.FinishedAt === "string" ? state.FinishedAt : null,
  };
}

function redactReadiness(readiness, redactor) {
  const redact = value => redactor.redact(value ?? "", { maxBytes: 4096 });
  const attempt = value => ({
    ...value,
    stdout: redact(value.stdout),
    stderr: redact(value.stderr),
    error: redact(value.error),
    ...(value.inspect ? { inspect: { ...value.inspect, error: redact(value.inspect.error) } } : {}),
  });
  return {
    ...readiness,
    stdout: redact(readiness.stdout),
    stderr: redact(readiness.stderr),
    error: redact(readiness.error),
    ...(readiness.lastProbe ? { lastProbe: attempt(readiness.lastProbe) } : {}),
    ...(Array.isArray(readiness.attempts) ? { attempts: readiness.attempts.map(attempt) } : {}),
    ...(readiness.inspect ? { inspect: { ...readiness.inspect, error: redact(readiness.inspect.error) } } : {}),
  };
}

/** Single-writer durable coordinator. Persist intent before every external allocation. */
export class WorldRuntime {
  constructor({
    directory,
    backend,
    secretStore,
    scheduler,
    snapshotStorageMaxBytes,
    physicalDirectoryMinFreeBytes,
    physicalDirectoryFence,
    maxRetainedWorlds,
    maxRetainedCreationRequests,
    maxRetainedEventBytes,
    worldRecordStoragePolicy,
    now = () => Date.now(),
  }) {
    this.directory = path.resolve(directory);
    this.backend = backend;
    this.secretStore = secretStore;
    this.scheduler = scheduler;
    this.redactors = new Map();
    this.creationPromises = new Map();
    this.pendingWorldRecords = 0;
    this.snapshotPromises = new Map();
    this.destructionPromises = new Map();
    this.now = now;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if(physicalDirectoryFence!==undefined&&physicalDirectoryMinFreeBytes!==undefined)throw new Error('Supply a physical directory fence or its minimum, not both');
    if(physicalDirectoryFence!==undefined&&typeof physicalDirectoryFence.withAdmission!=='function')throw new Error('Invalid physical directory fence');
    this.physicalDirectoryFence=physicalDirectoryFence??(physicalDirectoryMinFreeBytes!==undefined?new PhysicalDirectoryFence({directory:this.directory,minFreeBytes:physicalDirectoryMinFreeBytes}):undefined);
    this.secretDirectory = path.join(this.directory, "secret-handles");
    fs.mkdirSync(this.secretDirectory, { recursive: true, mode: 0o700 });
    this.file = path.join(this.directory, "worlds.json");
    this.state = readJson(this.file, {
      version: 1,
      worlds: {},
      events: [],
      sequence: 0,
    });
    if (snapshotStorageMaxBytes !== undefined || this.state.snapshotStorageConfigured || SnapshotStorage.configured(this.directory)) {
      if (!Number.isSafeInteger(backend.maxArchiveBytes) || backend.maxArchiveBytes < 1) throw new Error("Snapshot storage requires a backend archive byte ceiling");
      this.snapshotStorage = new SnapshotStorage({ directory: this.directory, maxBytes: snapshotStorageMaxBytes, requireExisting: this.state.snapshotStorageConfigured === true, physicalFence:this.physicalDirectoryFence });
      this.state.snapshotStorageConfigured = true;
    }
    if (this.state.schedulerConfigured && !scheduler)
      throw new Error("This runtime requires its configured scheduler");
    this.state.coordinatorId ??= randomUUID();
    if (scheduler) this.state.schedulerConfigured = true;
    this.schedulerOwner = `runtime:${this.state.coordinatorId}`;
    this.state.creationRequests ??= {};
    const suppliedRetention={maxRetainedWorlds,maxRetainedCreationRequests};
    const retained=this.state.recordRetention??{maxRetainedWorlds:maxRetainedWorlds??10000,maxRetainedCreationRequests:maxRetainedCreationRequests??10000};
    for(const key of Object.keys(suppliedRetention)){
      if(!Number.isSafeInteger(retained[key])||retained[key]<1)throw new Error('Invalid retained record policy');
      if(suppliedRetention[key]!==undefined&&suppliedRetention[key]!==retained[key])throw new Error('Retained record policy differs from persisted policy');
    }
    const eventLimit=this.state.maxRetainedEventBytes??maxRetainedEventBytes??1048576;
    if(!Number.isSafeInteger(eventLimit)||eventLimit<4096)throw new Error('Invalid recent event budget');
    if(maxRetainedEventBytes!==undefined&&maxRetainedEventBytes!==eventLimit)throw new Error('Recent event policy differs from persisted policy');
    this.state.maxRetainedEventBytes=eventLimit;
    this.state.recordRetention=retained;

    this.state.events=boundRecentEvents(this.state.events??[],{maxBytes:this.state.maxRetainedEventBytes}).events;
    this.state.sequence ??= 0;
    this.events = new EventEmitter();
    if(worldRecordStoragePolicy||this.state.worldRecordStorage||this.state.worldRecordLimits){
      const supplied=worldRecordStoragePolicy??{};
      const limits=this.state.worldRecordLimits??{allowanceBytes:supplied.worldAllowanceBytes??1048576,cleanupBytes:supplied.cleanupBytes??262144};
      if(!Number.isSafeInteger(limits.allowanceBytes)||!Number.isSafeInteger(limits.cleanupBytes)||limits.cleanupBytes<0||limits.allowanceBytes<=limits.cleanupBytes)throw new Error('Invalid world record growth limits');
      if(supplied.worldAllowanceBytes!==undefined&&supplied.worldAllowanceBytes!==limits.allowanceBytes||supplied.cleanupBytes!==undefined&&supplied.cleanupBytes!==limits.cleanupBytes)throw new Error('World record growth policy differs');
      this.state.worldRecordLimits=limits;
      this.recordStore=new WorldRecordStore({file:this.file,initialState:this.state,policy:{maxBytes:supplied.maxBytes,eventMaxBytes:eventLimit,controlReserveBytes:supplied.controlReserveBytes},physicalFence:this.physicalDirectoryFence});
      if(!this.state.worldRecordStorage)this.state=this.recordStore.state();
    }
    this.persist();
  }
  recordStorageStatus() {
    return {...this.state.recordRetention,...(this.recordStore?{worldRecordBytes:this.recordStore.status()}:{}),maxRetainedEventBytes:this.state.maxRetainedEventBytes,eventBytes:recentEventBytes(this.state.events),events:this.state.events.length,worlds:Object.keys(this.state.worlds).length,creationRequests:Object.keys(this.state.creationRequests).length,pendingWorldRecords:this.pendingWorldRecords,scope:'Retained world/key counts and recent-event array byte ceiling; not a total worlds.json or physical quota. Cleanup and existing-key lookup remain available.'};
  }
  admitWorldRecord() {
    if(Object.keys(this.state.worlds).length+this.pendingWorldRecords>=this.state.recordRetention.maxRetainedWorlds)throw Object.assign(new Error('Retained world record limit reached'),{code:'RECORD_STORAGE_FULL'});
  }
  persist() {
    if(!this.recordStore)return this.persistFallback(this.state);
    try {this.recordStore.commit(this.state);}
    catch(error){reconcileRuntimeState(this.state,this.recordStore.state());throw error;}
  }
  persistFallback(candidate) {
    const existing=fs.existsSync(this.file)?fs.lstatSync(this.file):null;
    if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Runtime record file must be regular');
    const publish=()=>atomicWrite(this.file,candidate);
    if(this.physicalDirectoryFence)return this.physicalDirectoryFence.withAdmission({writer:'runtime-record',maximumWriteBytes:Buffer.byteLength(JSON.stringify(candidate,null,2))+(existing?.size??0)},publish).result;
    return publish();
  }
  emit(type, worldId, details = {}) {
    const sequence=this.state.sequence+1;
    let event={...details,sequence,type,worldId,at:this.now()};
    if(recentEventBytes([event])>this.state.maxRetainedEventBytes)
      event={sequence,type,worldId,at:event.at,detailsOmitted:true,detailsDigest:digest(details)};
    if(recentEventBytes([event])>this.state.maxRetainedEventBytes)throw new Error('Event identity exceeds recent event budget');
    const bounded=boundRecentEvents([...this.state.events,event],{maxBytes:this.state.maxRetainedEventBytes});
    // Publish the candidate before advancing the event cursor in memory.
    try { const candidate={...this.state,events:bounded.events,sequence};if(this.recordStore)this.recordStore.commit(candidate);else this.persistFallback(candidate); }
    catch (error) {
      // A rename may have succeeded before directory fsync reported failure.
      try { if(this.recordStore)reconcileRuntimeState(this.state,this.recordStore.state());else {const durable=readJson(this.file);this.state.events=durable.events;this.state.sequence=durable.sequence;} }
      catch (readError) { error.eventRecoveryError=readError.message; }
      throw error;
    }
    this.state.events=bounded.events;this.state.sequence=sequence;
    this.events.emit("event", event);
    return event;
  }
  eventLog(after = 0) {
    if (!Number.isSafeInteger(after) || after < 0)
      throw new Error("Invalid event cursor");
    const oldest = this.state.events[0]?.sequence ?? 0;
    if (after && after < oldest - 1)
      throw new Error("Event cursor expired; fetch current world inventory");
    return {
      oldestSequence: oldest,
      lastSequence: this.state.sequence,
      events: this.state.events
        .filter((e) => e.sequence > after)
        .map((e) => structuredClone(e)),
    };
  }
  capabilities() {
    const capabilities = this.backend.capabilities();
    return {
      ...capabilities,
      features: [...new Set([...(capabilities.features ?? []), "idempotent-create"] )],
      pristineReuse: {
        supported: false,
        reason: "Pristine certificates are not yet bound to runtime lease allocation",
      },
    };
  }
  async assertBackendIdentity() {
    if (typeof this.backend.identity !== "function") {
      if (this.state.backendIdentity || this.capabilities().features?.includes("stable-engine-identity"))
        throw new Error("Runtime backend identity cannot be verified");
      // In-memory/custom backends without this capability retain their explicit
      // unbound contract; they cannot inherit an engine-bound coordinator.
      return;
    }
    const observed = await this.backend.identity();
    if (!observed || Object.keys(observed).some(key => !["kind", "id"].includes(key)) || [observed.kind, observed.id].some(value => typeof value !== "string" || !value || value.length > 256 || /[\s\0]/.test(value)))
      throw new Error("Invalid runtime backend identity");
    const identity = { kind: observed.kind, id: observed.id };
    if (this.state.backendIdentity) {
      if (this.state.backendIdentity.kind !== identity.kind || this.state.backendIdentity.id !== identity.id)
        throw new Error("Runtime backend identity mismatch; use the original engine");
      return identity;
    }
    if (this.list().some(world => world.status !== "destroyed") || this.scheduler?.recover().some(lease => lease.owner === this.schedulerOwner))
      throw new Error("Legacy live ownership has no backend identity; verified migration is required");
    // Persist before the reservation-to-world-journal crash window or allocation.
    this.state.backendIdentity = identity;
    this.persist();
    return identity;
  }
  list() {
    return Object.values(this.state.worlds).map((x) => structuredClone(x));
  }
  get(id) {
    identifier(id);
    const w = Object.hasOwn(this.state.worlds, id)
      ? this.state.worlds[id]
      : null;
    if (!w) throw new Error("Unknown world");
    return structuredClone(w);
  }
  record(id, status, detail = {}) {
    const w = this.state.worlds[id];
    Object.assign(w, detail, { status, updatedAt: this.now() });
    this.emit(`world.${status}`, id);
    return this.get(id);
  }
  admit(plan) {
    verifyPlan(plan);
    const caps = this.capabilities();
    if (!caps.isolationClasses.includes(plan.isolationClass))
      throw new Error(`Unsupported isolation ${plan.isolationClass}`);
    if (plan.egress?.mode === "allowlist") {
      if (
        !plan.publicEgress ||
        caps.egress !== "allowlisted-tls-connect" ||
        !Array.isArray(plan.egress.destinations) ||
        !plan.egress.destinations.length
      )
        throw new Error(
          "Explicit real-provider egress requires backend proxy and destinations",
        );
      for (const d of plan.egress.destinations)
        if (
          typeof d.hostname !== "string" ||
          !/^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/.test(d.hostname) ||
          !Number.isInteger(d.port) ||
          d.port < 1 ||
          d.port > 65535
        )
          throw new Error("Invalid egress destination");
    } else if (plan.publicEgress || plan.egress?.mode !== "deny")
      throw new Error(
        "Real-provider egress lane unavailable on this backend; refusing unrestricted network",
      );
    for (const cap of plan.requiredCapabilities ?? [])
      if (!caps.features.includes(cap))
        throw new Error(`Missing runtime capability ${cap}`);
    for (const b of plan.boundaries) {
      if (
        b.fidelity === "real-managed" &&
        plan.egress?.mode === "allowlist" &&
        plan.egress.destinations.some(
          (d) =>
            d.hostname === b.destination?.hostname &&
            d.port === b.destination?.port,
        )
      )
        continue;
      if (!plan.components.some((c) => c.id === b.componentId))
        throw new Error("Boundary requires selected executable componentId");
      if (
        ![
          "function-fake",
          "contract-mock",
          "record-replay",
          "stateful-simulator",
        ].includes(b.fidelity)
      )
        throw new Error(
          "Boundary fidelity requires unimplemented live/emulator attestation",
        );
    }
  }
  creationRequest(requestKey) {
    if(typeof requestKey!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestKey)) throw new Error("Invalid creation request key");
    return structuredClone(this.state.creationRequests[digest(requestKey)] ?? null);
  }
  async create(plan, { ttlMs = 300000, checkpoint, requestKey, migration, wait = false, signal, timeoutMs } = {}) {
    if (requestKey === undefined) return this.createFresh(plan, { ttlMs, checkpoint, migration, wait, signal, timeoutMs });
    if (typeof requestKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestKey))
      throw new Error("Creation requestKey must be 1..128 opaque ASCII identifier characters");
    this.admit(plan);
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 86400000)
      throw new Error("Lease TTL must be 1 second to 24 hours");
    const key = digest(requestKey);
    const inputDigest = digest(canonicalJson({ plan, ttlMs, checkpoint: checkpoint ?? null, ...(migration ? { migration } : {}) }));
    const prior = this.state.creationRequests[key];
    const conflict = message => Object.assign(new Error(message), { code: "CONFLICT" });
    if (prior) {
      if (prior.inputDigest !== inputDigest) throw conflict("Creation request key has different inputs");
      if (this.creationPromises.has(key)) return this.creationPromises.get(key);
      if (prior.status === "failed") throw conflict("Previous creation did not complete; inspect owned worlds before using a new request key");
      if (!prior.worldId) throw conflict("Creation request was interrupted before world binding; inspect recovery before using a new request key");
      await this.assertBackendIdentity();
      // Return current state, including destroyed/expired state; never renew or recreate.
      return this.get(prior.worldId);
    }
    this.admitWorldRecord();
    if(Object.keys(this.state.creationRequests).length>=this.state.recordRetention.maxRetainedCreationRequests)throw Object.assign(new Error('Retained creation request limit reached'),{code:'RECORD_STORAGE_FULL'});
    this.state.creationRequests[key] = { inputDigest, status: "pending", worldId: null, ...(this.recordStore?{terminalPadding:"xx"}:{}) };
    this.persist();
    const worldIntentWitness=process.env.WORLDS_WORLD_INTENT_CRASH_WITNESS;
    if (worldIntentWitness&&fs.existsSync(worldIntentWitness+'.arm')) {
      fs.writeFileSync(worldIntentWitness, JSON.stringify({requestKey, requestDigest:key, inputDigest, status:'pending', worldId:null, ownerPid:process.pid}), {flag:'wx',mode:0o600});
      for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
    const pending = (async () => {
      try {
        const world = await this.createFresh(plan, { ttlMs, checkpoint, migration, creationRequest: key, wait, signal, timeoutMs });
        this.state.creationRequests[key].status = "completed";
        if(this.recordStore)this.state.creationRequests[key].terminalPadding="";
        this.persist();
        return world;
      } catch (error) {
        this.state.creationRequests[key].status = "failed";
        if(this.recordStore)this.state.creationRequests[key].terminalPadding="";
        this.persist();
        throw error;
      } finally { this.creationPromises.delete(key); }
    })();
    this.creationPromises.set(key, pending);
    return pending;
  }
  async createFresh(plan, options = {}) {
    this.admitWorldRecord();this.pendingWorldRecords++;const slot={pending:true};
    try{return await this.#createFreshAdmitted(plan,options,slot);}finally{if(slot.pending)this.pendingWorldRecords--;}
  }
  async #createFreshAdmitted(plan, { ttlMs = 300000, checkpoint, creationRequest, migration, wait = false, signal, timeoutMs } = {}, slot) {
    this.admit(plan);
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 86400000)
      throw new Error("Lease TTL must be 1 second to 24 hours");
    await this.assertBackendIdentity();
    let migrationPlan;
    if (migration) {
      // Migration reads retained archives and writes only destination OCI volumes.
      // Any later snapshot of those volumes obtains its own storage reservation.
      if (!checkpoint || !migration.sourcePlan || !migration.contract || Object.keys(migration).some(key => !['sourcePlan', 'contract'].includes(key))) throw new Error('Explicit checkpoint migration inputs required');
      migrationPlan = compileCheckpointMigration(migration.contract, {sourcePlan: migration.sourcePlan, destinationPlan: plan, checkpoint});
      if (typeof this.backend.migrateCheckpointStep !== 'function') throw new Error('Backend lacks pre-start checkpoint migration');
      await this.validateCheckpoint(checkpoint, migration.sourcePlan);
      for (const step of migrationPlan.steps) if (await this.backend.resolve(step.image) !== step.image) throw new Error('Migration image content identity mismatch');
    } else if (checkpoint) await this.validateCheckpoint(checkpoint, plan);
    const artifacts = {};
    for (const c of plan.components) {
      let resolved;
      // A local content ID is already a selected OCI artifact. Docker cannot
      // re-apply --platform to that ID, whereas tags and digests still need
      // platform selection before identity is fixed.
      const resolveOptions = c.platform && !/^sha256:[a-f0-9]{64}$/.test(c.image) ? { platform: c.platform } : {};
      try { resolved = await this.backend.resolve(c.image, resolveOptions); }
      catch (error) {
        const capsule=c.sourceBuild?.executionCapsule;
        const reference=capsule?.materializations?.find(candidate=>candidate?.kind==='oci-archive-v1');
        if(!reference)throw error;
        const restored=await restoreSourceBuildImage({backend:this.backend,reference});
        if(restored.image!==c.image)throw new Error('Source image artifact does not bind declared component image');
        resolved=await this.backend.resolve(c.image, resolveOptions);
      }
      if (!c.image.includes("@") && resolved !== c.image)
        throw new Error("Image content identity mismatch");
      const info = this.backend.artifactInfo
        ? await this.backend.artifactInfo(c.image, c.platform ? { platform: c.platform } : {})
        : { imageId: resolved };
      if (c.platform) {
        const [os, architecture] = c.platform.split('/');
        const requestedArchitecture = architecture.split('/')[0];
        if (info.os !== os || info.architecture !== requestedArchitecture)
          throw new Error(`Image platform does not match declared component platform '${c.platform}'`);
      }
      if (c.sourceRevision && info.sourceRevision !== c.sourceRevision)
        throw new Error("Artifact source revision mismatch");
      if (c.workerOwnedRuntime && (info.protocolRuntimeSource !== c.workerOwnedRuntime.sourceDigest || info.protocolRuntimeDockerfile !== c.workerOwnedRuntime.dockerfileDigest))
        throw new Error('Worker-owned runtime image provenance mismatch');
      artifacts[c.id] = { reference: c.image, ...info };
    }
    const secretValues = plan.components.flatMap((c) =>
      Object.values(c.secretEnv ?? {}).map((ref) => {
        if (!this.secretStore) throw new Error("Secret store unavailable");
        const value = this.secretStore.get(ref, {
          scope: { namespace: plan.workload },
        });
        if (typeof value !== "string" || /[\r\n\0]/.test(value))
          throw new Error("Environment secret must be single-line text");
        return value;
      }),
    );
    const overhead = {...(this.backend.resourceOverhead?.(plan) ?? { cpu: 0, memoryMb: 0 })};
    if (migrationPlan) {
      overhead.cpu += Math.max(...migrationPlan.steps.map(step => step.resources.cpus));
      overhead.memoryMb += Math.max(...migrationPlan.steps.map(step => step.resources.memoryMb));
    }
    if (!Number.isFinite(overhead.cpu) || overhead.cpu < 0 || !Number.isSafeInteger(overhead.memoryMb) || overhead.memoryMb < 0)
      throw new Error("Invalid backend resource overhead");
    const id = `w-${randomUUID()}`;
    if(this.recordStore){
      const candidate=structuredClone(this.state);
      candidate.worlds[id]={id,plan,artifacts,status:'allocating',createdAt:this.now(),expiresAt:this.now()+ttlMs,containers:{},endpoints:{},checkpoint:checkpoint?.digest??null};
      if(creationRequest)candidate.creationRequests[creationRequest].worldId=id;
      const admitted=this.recordStore.admitWorld(candidate,id,this.state.worldRecordLimits);
      this.state.worlds[id]=admitted.worlds[id];
      this.state.worldRecordStorage=admitted.worldRecordStorage;
      if(creationRequest)this.state.creationRequests[creationRequest].worldId=id;
      if(slot.pending){slot.pending=false;this.pendingWorldRecords--;}
    }
    if(!this.recordStore){this.state.worlds[id]={id,plan,artifacts,status:'allocating',createdAt:this.now(),expiresAt:this.now()+ttlMs,containers:{},endpoints:{},checkpoint:checkpoint?.digest??null};this.persist();}
    registerAssuranceResource({kind:'world',recordFile:this.file,id});
    let reservation;
    try { reservation = this.scheduler
      ? await this.scheduler.reserve(
          {
            id,
            owner: this.schedulerOwner,
            cpu: plan.components.reduce(
              (sum, c) => sum + (c.resources?.cpus ?? 1),
              overhead.cpu,
            ),
            memoryMb: plan.components.reduce(
              (sum, c) => sum + (c.resources?.memoryMb ?? 256),
              overhead.memoryMb,
            ),
            resources: plan.resourceAccess?.length
              ? plan.resourceAccess
              : [{ path: `/world/${id}`, mode: "write" }],
            ttlMs,
          },
          { wait, signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
        )
      : null;
    } catch(error) {
      if(this.state.worlds[id]){
        try { await this.destroy(id); }
        catch(cleanup){error.cleanupError=cleanup.message??String(cleanup);}
      }
      throw error;
    }
    this.redactors.set(id, new Redactor({ values: secretValues }));
    this.state.worlds[id] = {
      id,
      plan,
      artifacts,
      status: "allocating",
      createdAt: this.now(),
      expiresAt: reservation?.expiresAt ?? this.now() + ttlMs,
      containers: {},
      endpoints: {},
      checkpoint: checkpoint?.digest ?? null,
      ...(migrationPlan ? {migration: {contract: migrationPlan, status: "pending", steps: []}} : {}),
      ...(reservation
        ? {
            reservation: {
              id: reservation.id,
              owner: reservation.owner,
              fence: reservation.fence,
              cpu: reservation.cpu,
              memoryMb: reservation.memoryMb,
              resources: reservation.resources,
              overhead: structuredClone(overhead),
            },
          }
        : {}),
    };
    if(slot.pending){slot.pending=false;this.pendingWorldRecords--;}
    if (creationRequest) this.state.creationRequests[creationRequest].worldId = id;
    try {
      // The request-to-world binding and reservation fence become durable together.
      // The reservation is already durable. Persist its fence before the first external allocation.
      this.emit("world.allocating", id);
      await this.backend.network(id, { egress: plan.egress });
      const volumes = [
        ...new Set(
          plan.components.flatMap((c) => (c.volumes ?? []).map((v) => v.name)),
        ),
      ].sort();
      for (const name of volumes) {
        await this.backend.volume(id, name);
        if (checkpoint) {
          const item = checkpoint.volumes.find((x) => x.name === name);
          await this.backend.restoreVolume(id, name, item.file);
        }
      }
      if (migrationPlan) {
        const state = this.state.worlds[id].migration;
        state.status = 'running'; this.persist();
        for (const step of migrationPlan.steps) {
          this.assertReservation(this.get(id));
          const remaining = this.state.worlds[id].expiresAt - this.now();
          if (remaining <= 0) throw new Error('World lease expired during migration');
          const intent = {id: step.id, role: step.role, status: 'pending'};
          state.steps.push(intent); this.persist();
          const result = await this.backend.migrateCheckpointStep(id, step, plan.digest, {
            timeoutMs: Math.min(remaining, step.timeoutMs), parentWorldId: checkpoint.worldId,
            onAllocated: containerId => { intent.containerId = containerId; this.persist(); },
          });
          Object.assign(intent, result);
          if (result.exitCode !== 0 || result.stdoutDigest !== step.expectedStdoutDigest || !result.cleanupVerified) {
            intent.status = 'failed'; this.persist(); throw new Error('Checkpoint migration step failed independent acceptance or cleanup');
          }
          intent.status = 'completed'; this.persist();
        }
        // Recheck immutable source archives after destination-only operations.
        await this.validateCheckpoint(checkpoint, migration.sourcePlan);
        state.status = 'validated'; this.persist();
      }
      for (const componentId of plan.startOrder) {
        const c = plan.components.find((x) => x.id === componentId);
        let handle, cid;
        try {
          if (Object.keys(c.secretEnv ?? {}).length)
            handle = this.secretStore.materializeEnvFile(c.secretEnv, {
              scope: { namespace: plan.workload },
              directory: this.secretDirectory,
            });
          cid = await this.backend.create(id, c, plan.digest, {
            parentWorldId: checkpoint?.worldId,
            checkpointMigrationDigest: migrationPlan?.digest,
            egress: plan.egress,
            componentIds: plan.components.map((c) => c.id),
            secretEnvFile: handle?.path,
          });
        } finally {
          handle?.close();
        }
        this.state.worlds[id].containers[c.id] = cid;
        this.persist();
        await this.backend.start(cid);
        await this.ready(cid, c, this.state.worlds[id].expiresAt);
        if (c.revisionProbe) {
          const remaining = this.state.worlds[id].expiresAt - this.now();
          if (remaining <= 0) throw new Error("World lease expired during allocation");
          const probe = await this.backend.exec(cid, c.revisionProbe.command, { timeoutMs: Math.min(30000, remaining) });
          if (
            probe.exitCode !== 0 ||
            probe.stdout.trim() !== c.revisionProbe.expected
          )
            throw new Error("Served revision probe mismatch");
          this.state.worlds[id].artifacts[c.id].servedRevision =
            probe.stdout.trim();
        }
        this.state.worlds[id].endpoints[c.id] = await this.backend.endpoints(
          cid,
          c.ports,
        );
        this.persist();
      }
      if (this.state.worlds[id].expiresAt <= this.now())
        throw new Error("World lease expired during allocation");
      this.assertReservation(this.get(id));
      return this.record(id, "ready");
    } catch (e) {
      const failure = e instanceof Error ? e : new Error(String(e));
      try {
        this.endMigration(id, "failed", "world-creation-failed");
        const failureLogs = {};
        for (const [name, cid] of Object.entries(this.state.worlds[id].containers))
          failureLogs[name] = this.redactors.get(id).redact(
            (await this.backend.logs?.(cid).catch(() => "(unavailable)")) ?? "",
            { maxBytes: 65536 },
          );
        const readiness = failure.readiness && redactReadiness(failure.readiness, this.redactors.get(id));
        this.record(id, "failed", { error: failure.message, failureLogs, ...(readiness ? { readiness } : {}) });
      } catch (evidenceError) {
        failure.failureEvidenceError = evidenceError.message ?? String(evidenceError);
      }
      // Evidence failure must not prevent an attempt at the normal owned
      // destruction path. That path still requires durable intent and cleanup.
      try {
        await this.destroy(id);
      } catch (cleanup) {
        failure.cleanupError = cleanup.message ?? String(cleanup);
        try { this.record(id, "tainted", { cleanupError: failure.cleanupError }); }
        catch (evidenceError) { failure.cleanupEvidenceError = evidenceError.message ?? String(evidenceError); }
      }
      throw failure;
    }
  }

  async ready(cid, c, expiresAt = Infinity) {
    const deadline = Math.min(this.now() + (c.health?.timeoutMs ?? 30000), expiresAt);
    let lastProbe = { exitCode: null, stdout: "", stderr: "", error: "", durationMs: null };
    const attempts = [];
    const failure = (message, inspect) => {
      const error = new Error(message);
      error.readiness = {
        componentId: c.id,
        containerId: cid,
        timeoutMs: c.health?.timeoutMs ?? 30000,
        probeTimeoutMs: c.health?.probeTimeoutMs ?? 30000,
        attempts,
        lastProbe,
        ...(inspect ? { inspect } : {}),
      };
      return error;
    };
    do {
      if (this.now() >= expiresAt) throw failure("World lease expired during allocation");
      const info = await this.backend.inspect(cid);
      const initialInspect = readinessInspect(info);
      if (!initialInspect.running)
        throw failure(`${c.id} exited before readiness`, initialInspect);
      if (this.now() >= expiresAt) throw failure("World lease expired during allocation", initialInspect);
      if (!c.health) return;
      const startedAt = this.now(), started = performance.now();
      let attempt;
      try {
        const remaining = deadline - this.now();
        if (remaining <= 0) break;
        const probe = await this.backend.exec(cid, c.health.command, {
          timeoutMs: Math.min(c.health.probeTimeoutMs ?? 30000, remaining),
        });
        lastProbe = { exitCode: probe.exitCode, stdout: probe.stdout ?? "", stderr: probe.stderr ?? "", error: "", durationMs: probe.durationMs ?? null };
        attempt = { attempt: attempts.length + 1, startedAt, finishedAt: this.now(), durationMs: probe.durationMs ?? performance.now() - started, outcome: "exit", ...lastProbe };
        const outputMatches = c.health.stdoutIncludes === undefined ||
          (typeof probe.stdout === 'string' && probe.stdout.includes(c.health.stdoutIncludes));
        attempt.inspect = readinessInspect(await this.backend.inspect(cid));
        attempts.push(attempt);
        if (probe.exitCode === 0 && outputMatches && this.now() < expiresAt) return;
      } catch (error) {
        const execution = error?.execution;
        lastProbe = {
          exitCode: null,
          stdout: typeof execution?.stdout === "string" ? execution.stdout : "",
          stderr: typeof execution?.stderr === "string" ? execution.stderr : "",
          error: error instanceof Error ? error.message : String(error),
          durationMs: Number.isFinite(execution?.durationMs) ? execution.durationMs : performance.now() - started,
          ...(typeof execution?.kind === "string" ? { executionKind: execution.kind } : {}),
          ...(Number.isSafeInteger(execution?.timeoutMs) ? { executionTimeoutMs: execution.timeoutMs } : {}),
        };
        attempt = { attempt: attempts.length + 1, startedAt, finishedAt: this.now(), outcome: "error", ...lastProbe };
        attempt.inspect = readinessInspect(await this.backend.inspect(cid).catch(() => null));
        attempts.push(attempt);
        // A bounded probe can time out while the cell is still starting.
        // Re-inspect and retry within the component's overall readiness budget.
      }
      if (this.now() < deadline) await new Promise((r) => setTimeout(r, Math.min(100, deadline - this.now())));
    } while (this.now() < deadline);
    if (this.now() >= expiresAt) throw failure("World lease expired during allocation");
    throw failure(`${c.id} readiness timeout`);
  }
  async exec(id, component, argv, { timeoutMs = 30000 } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 1800000)
      throw new Error("Exec timeout must be 100ms to 30 minutes");
    let w = this.get(id);
    if (w.status !== "ready" || w.expiresAt <= this.now())
      throw new Error("World not ready or lease expired");
    this.assertReservation(w);
    const cid = w.containers[component];
    if (!cid) throw new Error("Unknown component");
    await this.assertBackendIdentity();
    w = this.get(id);
    if (w.status !== "ready" || w.expiresAt <= this.now())
      throw new Error("World not ready or lease expired");
    this.assertReservation(w);
    this.emit("exec.started", id, { component });
    try {
      const remaining = w.expiresAt - this.now();
      if (remaining <= 0) throw new Error("World lease expired before exec");
      const raw = await this.backend.exec(cid, argv, { timeoutMs: Math.min(timeoutMs, remaining) });
      if (w.expiresAt <= this.now()) throw new Error("World lease expired during exec");
      const redact = this.redactors.get(id) ?? new Redactor();
      const result = {
        ...raw,
        stdout: redact.redact(raw.stdout ?? "", { maxBytes: 1024 * 1024 }),
        stderr: redact.redact(raw.stderr ?? "", { maxBytes: 1024 * 1024 }),
      };
      this.emit("exec.finished", id, { component, exitCode: result.exitCode });
      return result;
    } catch (e) {
      this.emit("exec.failed", id, { component });
      throw e;
    }
  }
  assertReservation(world) {
    if (!world.reservation) return;
    const lease = this.scheduler?.get(world.reservation.id);
    if (
      !lease ||
      lease.owner !== this.schedulerOwner ||
      lease.fence !== world.reservation.fence ||
      lease.status !== "active" ||
      lease.expiresAt <= this.now()
    )
      throw new Error("World scheduler lease is not active");
  }
  reservationExpired(world) {
    if (!world.reservation) return false;
    const lease = this.scheduler?.get(world.reservation.id);
    return !lease || lease.status !== "active" || lease.expiresAt <= this.now();
  }
  heartbeat(id, ttlMs = 300000) {
    const w = this.get(id);
    if (w.status !== "ready" || w.expiresAt <= this.now())
      throw new Error("Cannot renew expired or non-ready world");
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 86400000)
      throw new Error("Invalid TTL");
    this.assertReservation(w);
    const lease = w.reservation
      ? this.scheduler.renew(w.reservation.id, {
          fence: w.reservation.fence,
          ttlMs,
        })
      : null;
    this.state.worlds[id].expiresAt = lease?.expiresAt ?? this.now() + ttlMs;
    this.persist();
    return this.get(id);
  }
  /**
   * Cooperative preemption is deliberately destruction-before-replacement.
   * The scheduler records the request but retains the lease until this owned
   * world has proven cleanup, so a waiting world can never overlap it.
   */
  async preempt(id, { reason = 'cooperative-preemption' } = {}) {
    const world = this.get(id);
    if (!world.reservation || !this.scheduler)
      throw Object.assign(new Error('World has no schedulable lease'), { code: 'UNSUPPORTED' });
    const request = this.scheduler.requestPreemption(world.reservation.id, { reason });
    this.emit('world.preemption-requested', id, { reason, fence: world.reservation.fence });
    const destroyed = await this.destroy(id);
    return { policy: 'cooperative-destroy-before-replacement', request, destroyed };
  }
  releaseReservation(world, cleanup) {
    if (!world.reservation) return;
    const lease = this.scheduler?.get(world.reservation.id);
    if (!lease || lease.owner !== this.schedulerOwner)
      throw new Error("Scheduler reservation ownership mismatch");
    this.scheduler.release(world.reservation.id, {
      fence: world.reservation.fence,
      cleanupVerified: cleanup.verified,
      cleanupEvidence: cleanup,
    });
  }
  async destroy(id, options = {}) {
    const input = structuredClone(options), inputKey = canonicalJson(input), existing = this.destructionPromises.get(id);
    if (existing) { if (existing.inputKey !== inputKey) throw new Error("Concurrent destruction inputs differ"); return existing.work; }
    const work = this.destroyFresh(id,input);this.destructionPromises.set(id,{work,inputKey});
    try { return await work; } finally { this.destructionPromises.delete(id); }
  }
  endMigration(id, status, reason) {
    const migration = this.state.worlds[id]?.migration;
    if (!migration || !["pending", "running"].includes(migration.status)) return;
    const previousStatus = migration.status;
    // Preserve every step receipt/intent; termination does not certify cleanup.
    migration.status = migration.steps.some(step => step.status === "failed") ? "failed" : status;
    migration.termination = { previousStatus, reason, at: this.now() };
    this.persist();
  }
  settleWorldRecord(id) {
    if(!this.recordStore||!Object.hasOwn(this.state.worldRecordStorage.reservations,id))return;
    const lease=this.scheduler?.list().find(item=>item.id===id);
    if(lease&&lease.status!=='released')return;
    if(lease&&lease.owner!==this.schedulerOwner)throw new Error('World record scheduler ownership differs');
    const state=this.recordStore.settleDestroyed(id,{schedulerLease:lease,schedulerAbsent:!!this.scheduler&&!lease});
    this.state.worldRecordStorage=state.worldRecordStorage;
  }
  async destroyFresh(id, { additionalCleanup } = {}) {
    await this.snapshotPromises.get(id)?.catch(() => {});
    this.get(id);
    await this.assertBackendIdentity();
    if(this.recordStore&&Object.hasOwn(this.state.worldRecordStorage.reservations,id)){
      const state=this.recordStore.beginCleanup(id);this.state.worldRecordStorage=state.worldRecordStorage;
    }
    this.endMigration(id, "interrupted", "world-destruction");
    const w = this.get(id);
    const additional = additionalCleanup ?? w.cleanup?.additionalCleanup;
    if (
      w.status === "destroyed" &&
      (!w.reservation ||
        this.scheduler?.get(w.reservation.id).status === "released") &&
      additional?.verified !== false &&
      !this.snapshotStorage?.hasPending(id)
    ) {this.settleWorldRecord(id);return w;}
    this.record(id, "destroying");
    let cleanup;
    try {
      const backendCleanup = await this.backend.destroy(id);
      cleanup = { ...backendCleanup, verified: backendCleanup.verified === true && additional?.verified !== false, ...(additional ? { additionalCleanup: structuredClone(additional) } : {}) };
      this.state.worlds[id].cleanup = cleanup;
      this.persist();
      if (!cleanup.verified) throw new Error("Resource residue remains");
      this.releaseReservation(w, cleanup);
      if (this.snapshotStorage?.hasPending(id)) this.snapshotStorage.settleDestroyedWorld(id, { cleanupVerified: true });
      this.redactors.delete(id);
      const destroyed=this.record(id, "destroyed", {cleanup,containers:{},endpoints:{}});
      this.settleWorldRecord(id);return destroyed;
    } catch (e) {
      cleanup ??= { verified: false, ...(additional ? { additionalCleanup: structuredClone(additional) } : {}) };
      try { this.record(id, "tainted", { cleanup, cleanupError: e.message }); }
      catch (evidenceError) { e.cleanupEvidenceError = evidenceError.message ?? String(evidenceError); }
      throw e;
    }
  }
  async reconcileReservations({
    skipIds = new Set(),
    onlyExpired = false,
  } = {}) {
    if (!this.scheduler) return [];
    await this.assertBackendIdentity();
    const results = [];
    for (const lease of this.scheduler.recover()) {
      if (
        lease.owner !== this.schedulerOwner ||
        skipIds.has(lease.id) ||
        (onlyExpired && lease.expiresAt > this.now())
      )
        continue;
      const world = this.state.worlds[lease.id];
      if (world && world.status !== "destroyed") continue;
      try {
        identifier(lease.id);
        if (!/^w-[a-f0-9-]{36}$/.test(lease.id))
          throw new Error("Reservation does not name an owned world");
        if (typeof this.backend.inventory !== "function")
          throw new Error(
            "Ownership inventory is required to reconcile an orphan reservation",
          );
        const inspect = async () => {
          const inventory = await this.backend.inventory(lease.id);
          if (
            !inventory ||
            ["containers", "networks", "volumes"].some(
              (key) => !Array.isArray(inventory[key]),
            )
          )
            throw new Error("Invalid ownership inventory");
          return inventory;
        };
        let residue = await inspect();
        if (Object.values(residue).some((items) => items.length)) {
          const cleanup = await this.backend.destroy(lease.id);
          if (!cleanup.verified)
            throw new Error("Orphan resource cleanup is not verified");
          residue = await inspect();
        }
        if (Object.values(residue).some((items) => items.length))
          throw new Error("Orphan resource residue remains");
        const cleanup = {
          verified: true,
          residue,
          recovery: world
            ? "destroyed-world-reservation"
            : "reservation-before-world-journal",
        };
        this.scheduler.release(lease.id, {
          fence: lease.fence,
          cleanupVerified: true,
          cleanupEvidence: cleanup,
        });
        this.emit("world.reservation-recovered", lease.id, { orphan: !world });
        results.push({
          id: lease.id,
          orphan: !world,
          cleanup,
          reservationReleased: true,
        });
      } catch (error) {
        this.emit("world.reservation-recovery-failed", lease.id, {
          error: error.message,
        });
        results.push({
          id: lease.id,
          error: error.message,
          reservationReleased: false,
        });
      }
    }
    return results;
  }
  async recover() {
    await this.assertBackendIdentity();
    for (const name of fs.readdirSync(this.secretDirectory))
      if (/^pwsecret-[a-zA-Z0-9]+$/.test(name))
        fs.rmSync(path.join(this.secretDirectory, name), {
          recursive: true,
          force: true,
        });
    const results = [],
      attempted = new Set();
    for (const w of this.list())
      if (w.status !== "destroyed" || this.snapshotStorage?.hasPending(w.id) || ["pending", "running"].includes(w.migration?.status)) {
        attempted.add(w.id);
        results.push(
          await this.destroy(w.id).catch((e) => ({
            id: w.id,
            error: e.message,
          })),
        );
      }
    if(this.snapshotStorage)try{const imports=this.snapshotStorage.recoverDeadImports();if(imports.recovered.length)results.push({kind:'checkpoint-import-storage-recovery',...imports});}catch(error){results.push({kind:'checkpoint-import-storage-recovery',error:error.message});}
    results.push(...(await this.reconcileReservations({ skipIds: attempted })));
    for(const world of this.list())if(world.status==='destroyed'&&world.cleanup?.verified===true)this.settleWorldRecord(world.id);
    return results;
  }
  async reap() {
    await this.assertBackendIdentity();
    this.scheduler?.expire();
    const results = [],
      attempted = new Set();
    for (const w of this.list())
      if (
        w.status !== "destroyed" &&
        (w.expiresAt <= this.now() || this.reservationExpired(w))
      ) {
        attempted.add(w.id);
        results.push(
          await this.destroy(w.id).catch((e) => ({
            id: w.id,
            error: e.message,
          })),
        );
      }
    results.push(
      ...(await this.reconcileReservations({
        skipIds: attempted,
        onlyExpired: true,
      })),
    );
    return results;
  }
  async snapshot(id) {
    if (this.destructionPromises.has(id)) throw new Error("World destruction is active");
    if (this.snapshotPromises.has(id)) throw new Error("Snapshot requires ready world; snapshot already active");
    const work = this.snapshotFresh(id);this.snapshotPromises.set(id,work);
    try { return await work; } finally { this.snapshotPromises.delete(id); }
  }
  async snapshotFresh(id) {
    let w = this.get(id);
    if (w.status !== "ready") throw new Error("Snapshot requires ready world");
    this.assertReservation(w);
    await this.assertBackendIdentity();
    w = this.get(id);
    if (w.status !== "ready") throw new Error("Snapshot requires ready world");
    this.assertReservation(w);
    const volumeNames = [...new Set(w.plan.components.flatMap(component => (component.volumes ?? []).map(volume => volume.name)))].sort();
    if (volumeNames.length && !this.backend.helperImage)
      throw new Error("Snapshot helper image is required");
    const sid = `s-${randomUUID()}`,
      dir = path.join(this.directory, "snapshots", sid);
    const manifestFor = volumes => ({
      id: sid, worldId: id, planDigest: w.plan.digest,
      stateCompatibilityDigest: stateCompatibilityDigest(w.plan),
      kind: "cold-volume-checkpoint", archiveFormat: "gnu-tar-pax-xattrs-acls-v1",
      archiveHelperImage: this.backend.helperImage,
      included: volumes.map(v => v.name),
      excluded: ["process-memory", "tmpfs", "external-providers", "browser-state", "identity-state"],
      volumes,
    });
    const placeholderDigest = "sha256:" + "f".repeat(64);
    const metadataCeiling = Buffer.byteLength(JSON.stringify({
      ...manifestFor(volumeNames.map(name => ({ name, file: path.join(dir, `${name}.tar`), digest: placeholderDigest, bytes: Number.MAX_SAFE_INTEGER }))),
      digest: placeholderDigest,
    }, null, 2));
    // Reserving every volume at the backend's worst-case archive ceiling made
    // small stateful worlds impossible to checkpoint under realistic quotas.
    // Measure each owned volume using the pinned helper and reserve a bounded
    // overhead above that live footprint. The world is then stopped before
    // archival, so the archive may grow only into the still-enforced ceiling.
    // The archive-size and quota checks below remain authoritative; an expansion
    // beyond this estimate is retained and surfaced rather than hidden.
    let snapshotAllowance = volumeNames.length * this.backend.maxArchiveBytes + metadataCeiling;
    if (this.snapshotStorage && volumeNames.length && typeof this.backend.estimateVolumeBytes === 'function') {
      const estimates = await Promise.all(volumeNames.map(name => this.backend.estimateVolumeBytes(id, name)));
      snapshotAllowance = estimates.reduce((total, bytes) => total + Math.min(this.backend.maxArchiveBytes, Math.max(1024 * 1024, bytes + Math.ceil(bytes / 4) + 64 * 1024)), metadataCeiling);
    }
    const storageReservation = this.snapshotStorage?.reserve(sid, { worldId: id, allowanceBytes: snapshotAllowance });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.record(id, "snapshotting");
    if (process.env.WORLDS_SNAPSHOT_INTENT_CRASH_WITNESS) {
      fs.writeFileSync(process.env.WORLDS_SNAPSHOT_INTENT_CRASH_WITNESS, JSON.stringify({sid, worldId:id, reservation:storageReservation, snapshotDirectory:dir, ownerPid:process.pid}), {flag:'wx',mode:0o600});
      for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
    let failure, touched = false;
    try {
      if (volumeNames.length) await this.backend.checkArchiveSupport?.(id);
      for (const cid of Object.values(w.containers).reverse()) {
        touched = true;
        await this.backend.stop(cid);
      }
      const volumes = [];
      for (const name of volumeNames) {
        const file = path.join(dir, `${name}.tar`);
        const archived = {
          name,
          file,
          ...(await this.backend.snapshotVolume(id, name, file)),
        };
        await auditRetainedCheckpointArchive(file)
        volumes.push(archived);
      }
      const manifest = manifestFor(volumes);
      manifest.digest = digest(JSON.stringify(manifest));
      if (this.snapshotStorage && Buffer.byteLength(JSON.stringify(manifest, null, 2)) > metadataCeiling) throw new Error("Snapshot metadata exceeded storage allowance");
      this.publishSnapshotManifest(sid,path.join(dir,"manifest.json"),manifest,{maxBytes:metadataCeiling});
      if (process.env.WORLDS_SNAPSHOT_MANIFEST_CRASH_WITNESS) {
        fs.writeFileSync(process.env.WORLDS_SNAPSHOT_MANIFEST_CRASH_WITNESS, JSON.stringify({sid, worldId:id, manifestDigest:manifest.digest, manifestFile:path.join(dir,"manifest.json"), ownerPid:process.pid}), {flag:'wx',mode:0o600});
        for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
      if (storageReservation) this.snapshotStorage.settle(sid, storageReservation.fence);
      return manifest;
    } catch (e) {
      failure = e;
      // A retention audit failure must not leave the rejected archive (or its
      // quota hold) available for later reuse/recovery.
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        if (storageReservation) this.snapshotStorage.abort(sid, storageReservation.fence);
      } catch (cleanup) {
        throw new AggregateError([e, cleanup], "Snapshot retention failed and rejected artifact cleanup was incomplete");
      }
      throw e;
    } finally {
      try {
        for (const name of touched ? w.plan.startOrder : []) {
          await this.backend.start(w.containers[name]);
          await this.ready(
            w.containers[name],
            w.plan.components.find((c) => c.id === name),
            w.expiresAt,
          );
        }
        this.record(id, "ready");
      } catch (e) {
        this.record(id, "tainted", { error: failure?.message ?? e.message });
        if (!failure) throw e;
      }
    }
  }
  async forkTwins(checkpoint, baselinePlan, candidatePlan, options = {}) {
    await this.validateCheckpoint(checkpoint, baselinePlan);
    await this.validateCheckpoint(checkpoint, candidatePlan);
    const baseline = await this.create(baselinePlan, {
      ...options,
      checkpoint,
    });
    try {
      const candidate = await this.create(candidatePlan, {
        ...options,
        checkpoint,
      });
      return {
        checkpointDigest: checkpoint.digest,
        guarantee: "cold-volume-checkpoint",
        excluded: checkpoint.excluded,
        baseline,
        candidate,
      };
    } catch (e) {
      await this.destroy(baseline.id);
      throw e;
    }
  }
  async validateCheckpoint(checkpoint, plan) {
    if (checkpoint.archiveFormat !== "gnu-tar-pax-xattrs-acls-v1")
      throw new Error("Checkpoint predates verified metadata preservation; take a fresh checkpoint");
    const copy = structuredClone(checkpoint);
    delete copy.digest;
    if (digest(JSON.stringify(copy)) !== checkpoint.digest)
      throw new Error("Checkpoint manifest digest mismatch");
    if (checkpoint.stateCompatibilityDigest !== stateCompatibilityDigest(plan))
      throw new Error("Checkpoint state contract mismatch");
    await validateOwnedCheckpointArchives(checkpoint, this.directory);
    const expected = [
      ...new Set(
        plan.components.flatMap((c) => (c.volumes ?? []).map((v) => v.name)),
      ),
    ].sort();
    if (
      JSON.stringify(expected) !==
      JSON.stringify(checkpoint.volumes.map((v) => v.name).sort())
    )
      throw new Error("Checkpoint volume domain mismatch");
  }
  async importCheckpoint(checkpoint, plan, options) {
    this.snapshotStorage?.status();
    return importOwnedCheckpoint({ ...options, checkpoint, plan, directory: this.directory, physicalFence: this.physicalDirectoryFence });
  }
  publishSnapshotManifest(id, file, manifest, {maxBytes} = {}) {
    if (this.snapshotStorage) return this.snapshotStorage.publishManifest(id, file, manifest, {maxBytes});
    const existing = (() => { try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } })();
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('Snapshot manifest must be regular');
    const publish = () => atomicWrite(file, manifest, {maxBytes});
    const maximumWriteBytes = Buffer.byteLength(JSON.stringify(manifest,null,2)) + (existing?.size ?? 0);
    if (this.physicalDirectoryFence) return this.physicalDirectoryFence.withAdmission({writer:'snapshot-manifest',maximumWriteBytes},publish).result;
    return publish();
  }
}
