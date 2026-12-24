import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { contentDigest } from "@thewrkr/worlds-core/state/state";
import { verifyMissingServiceObservation, verifyResolvedServiceObservation } from "@thewrkr/worlds-boundary/service/service-observation";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { BrowserPlane, bindWorldBrowser } from "@thewrkr/worlds-core/core/browser";
import { EvidenceStore, ClaimLedger } from "@thewrkr/worlds-core/evidence/evidence";
import { JournalPool } from '@thewrkr/worlds-store/core/journal-pool';
import { EvidencePool } from '@thewrkr/worlds-store/evidence/evidence-pool';
import { identifier, digest, atomicWrite } from "@thewrkr/worlds-store/core/persistence";
/** Public control-plane services bind every operation to a live runtime lease. */
export class WorldServices {
  constructor({
    runtime,
    directory,
    browserLaunchOptions = {},
    browserLauncher,
    evidenceStoragePolicy,
    journalStoragePolicy,
  }) {
    this.runtime = runtime;
    this.directory = path.join(directory, "services");
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if(evidenceStoragePolicy!==undefined||EvidencePool.configured(this.directory)){this.evidencePool=new EvidencePool({...evidenceStoragePolicy,directory:this.directory});this.evidencePool.recoverSealed();}
    const journalRequirement = path.join(this.directory, '.journal-pool-required.json');
    let requiredPool;
    try {
      const stat = fs.lstatSync(journalRequirement);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096)
        throw new Error('Invalid required journal pool identity');
      requiredPool = JSON.parse(fs.readFileSync(journalRequirement, 'utf8'));
      if (requiredPool.kind !== 'RequiredJournalPool' || requiredPool.version !== 1 ||
          typeof requiredPool.id !== 'string' || !requiredPool.id)
        throw new Error('Invalid required journal pool identity');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (requiredPool && !JournalPool.configured(this.directory))
      throw new Error('Required journal pool is missing');
    if (journalStoragePolicy !== undefined || JournalPool.configured(this.directory)) {
      this.journalPool = new JournalPool({...journalStoragePolicy, directory:this.directory, physicalFence:runtime.physicalDirectoryFence});
      if (requiredPool && requiredPool.id !== this.journalPool.id)
        throw new Error('Required journal pool identity differs');
      if (!requiredPool) {
        const requirement = { kind:'RequiredJournalPool', version:1, id:this.journalPool.id };
        const publish = () => atomicWrite(journalRequirement, requirement, {maxBytes:4096});
        const existing = (() => { try { return fs.lstatSync(journalRequirement).size; } catch (error) { if (error.code === 'ENOENT') return 0; throw error; } })();
        if (runtime.physicalDirectoryFence) runtime.physicalDirectoryFence.withAdmission({writer:'journal-pool-marker',maximumWriteBytes:Buffer.byteLength(JSON.stringify(requirement,null,2))+existing},publish);
        else publish();
      }
    }
    this.stores = new Map();
    this.cellBrowsers = new Map();
    this.observed = new Map();
    this.cleanupSessionId = randomBytes(16).toString("hex");
    const keyFile = path.join(this.directory, "browser.key");
    if (!fs.existsSync(keyFile)) {
      const key = randomBytes(32), publish = () => fs.writeFileSync(keyFile, key, { mode: 0o600, flag: "wx" });
      if (runtime.physicalDirectoryFence) runtime.physicalDirectoryFence.withAdmission({writer:'browser-key',maximumWriteBytes:key.length},publish);
      else publish();
    }
    this.browser = new BrowserPlane({
      directory: path.join(this.directory, "browser"),
      encryptionKey: fs.readFileSync(keyFile),
      launchOptions: browserLaunchOptions,
      launcher: browserLauncher,
      physicalFence: runtime.physicalDirectoryFence,
    });
  }
  world(id) {
    const w = this.runtime.get(id);
    if (w.status !== "ready" || w.expiresAt <= Date.now())
      throw new Error("World service requires a live ready lease");
    return w;
  }
  store(id) {
    const w = this.runtime.get(id);
    if (!this.stores.has(id))
      this.stores.set(
        id,
        new EvidenceStore({
          directory: path.join(this.directory, id),
          runId: id,
          physicalFence: this.runtime.physicalDirectoryFence,
          ...(w.plan.boundaries?.some(b=>b.providerContract) ? {worldId:id} : {}),
          planDigest: w.plan.digest,
        }),
      );
    return this.stores.get(id);
  }
  async captureServiceGap(id, {boundaryId, serviceId, requestDigest}) {
    const world=this.world(id), boundary=world.plan.boundaries?.find(b=>b.id===boundaryId);
    if(!boundary?.providerContract || !boundary.providerObservationProbe) throw new Error("Owned provider observation probe not declared");
    const store=this.store(id);
    if(store.capsule) throw new Error("Evidence already sealed");
    const result=await this.runtime.exec(id,boundary.componentId,boundary.providerObservationProbe.argv,{timeoutMs:boundary.providerObservationProbe.timeoutMs??10000});
    if(result.exitCode!==0||typeof result.stdout!=="string"||Buffer.byteLength(result.stdout)>1048576) throw new Error("Provider observation probe failed or exceeded bounds");
    const report=JSON.parse(result.stdout);
    const binding=verifyMissingServiceObservation({report,contract:boundary.providerContract,worldId:id,serviceId,requestDigest});
    const artifact=store.addArtifact({kind:"service-gap",bytes:JSON.stringify({binding,report}),metadata:{boundaryId}});
    return {serviceId,observation:{worldId:id,artifactDigest:artifact.digest,requestDigest},artifactId:artifact.id};
  }
  async verifyResolvedService(id,{boundaryId,serviceId,requestDigest}) {
    const world=this.world(id),boundary=world.plan.boundaries?.find(b=>b.id===boundaryId);
    if(!boundary?.providerContract||!boundary.providerObservationProbe)throw new Error("Owned destination observation probe required");
    let result,stage="exec";
    try {
      result=await this.runtime.exec(id,boundary.componentId,boundary.providerObservationProbe.argv,{timeoutMs:boundary.providerObservationProbe.timeoutMs??10000});stage="probe-result";
      if(result.exitCode!==0||typeof result.stdout!=="string"||Buffer.byteLength(result.stdout)>1048576)throw new Error("Destination observation probe failed or exceeded bounds");
      stage="parse";const report=JSON.parse(result.stdout);stage="verify";
      const binding=verifyResolvedServiceObservation({report,contract:boundary.providerContract,worldId:id,serviceId,requestDigest});stage="persist";
      const artifact=this.store(id).addArtifact({kind:"resolved-service-route",bytes:JSON.stringify({binding,report}),metadata:{boundaryId}});
      return {binding,artifactDigest:artifact.digest};
    } catch {
      const diagnostic={stage,...(Number.isInteger(result?.exitCode)?{exitCode:result.exitCode}:{}),...(typeof result?.stdout==="string"?{stdoutBytes:Buffer.byteLength(result.stdout),stdoutDigest:digest(result.stdout)}:{})};
      try{this.store(id).addArtifact({kind:"resolved-service-route-failure",bytes:JSON.stringify(diagnostic),metadata:{boundaryId}});}catch{}
      throw new Error("Destination route verification failed at "+stage);
    }
  }
  verifyServiceGap({serviceId,observation}) {
    const world=this.runtime.get(observation.worldId),store=this.store(world.id);
    const artifact=store.artifacts.find(a=>a.kind==="service-gap"&&a.digest===observation.artifactDigest);
    if(!artifact||!store.verifyArtifact(artifact.id)) throw new Error("Owned service-gap evidence missing or corrupt");
    const boundary=world.plan.boundaries?.find(b=>b.id===artifact.metadata.boundaryId);
    if(!boundary?.providerContract||!boundary.providerObservationProbe) throw new Error("Owned provider observation probe not declared");
    const saved=JSON.parse(store.readArtifact(artifact.id));
    const binding=verifyMissingServiceObservation({report:saved.report,contract:boundary.providerContract,worldId:world.id,serviceId,requestDigest:observation.requestDigest});
    if(JSON.stringify(saved.binding)!==JSON.stringify(binding)) throw new Error("Stored service-gap binding mismatch");
    return binding;
  }
  async executeCase(id, { caseId, claimIds, component, argv, expect }) {
    const w = this.world(id);
    identifier(caseId, "case id");
    if (
      !Array.isArray(claimIds) ||
      !claimIds.length ||
      claimIds.some((c) => !w.plan.claims.some((x) => x.id === c))
    )
      throw new Error("Case must bind to declared claims");
    if (!expect || !Number.isInteger(expect.exitCode))
      throw new Error("Case requires expected exit code");
    if (
      expect.stdoutIncludes !== undefined &&
      typeof expect.stdoutIncludes !== "string"
    )
      throw new Error("Invalid stdout expectation");
    if(Object.hasOwn(expect,"stdoutJson")) {
      contentDigest(expect.stdoutJson);
      if(Buffer.byteLength(JSON.stringify(expect.stdoutJson))>1048576)throw new Error("JSON expectation exceeds bound");
    }
    const c = w.plan.components.find((c) => c.id === component);
    if (!c) throw new Error("Unknown case component");
    const store = this.store(id);
    store.startCase(caseId, { claimIds, component });
    try {
      const result = await this.runtime.exec(id, component, argv);
      let stdoutJsonMatches=true;
      if(Object.hasOwn(expect,"stdoutJson")) {
        try { stdoutJsonMatches=isDeepStrictEqual(JSON.parse(result.stdout),expect.stdoutJson); }
        catch { stdoutJsonMatches=false; }
      }
      const passed = stdoutJsonMatches &&
        result.exitCode === expect.exitCode &&
        (expect.stdoutIncludes === undefined ||
          result.stdout.includes(expect.stdoutIncludes));
      const artifact = store.addArtifact({
        kind: "assertion",
        bytes: JSON.stringify({ component, expect, result, passed, ...(Object.hasOwn(expect,"stdoutJson")?{stdoutJsonMatches}:{}) }),
        metadata: { caseId, claimIds },
      });
      const caseArtifacts=[artifact.id];
      if(passed)caseArtifacts.push(store.addArtifact({kind:'runtime-capabilities',bytes:JSON.stringify({worldId:id,planDigest:w.plan.digest,capabilities:c.provides}),metadata:{caseId,claimIds}}).id);
      store.finishCase(caseId, {
        status: passed ? "passed" : "failed",
        artifacts: caseArtifacts,
        error: passed ? null : "Declared expectation failed",
      });
      if (passed) {
        const capabilities = this.observed.get(id) ?? new Set();
        c.provides.forEach((x) => capabilities.add(x));
        this.observed.set(id, capabilities);
      }
      return { caseId, status: passed ? "passed" : "failed", artifact, result };
    } catch (e) {
      if (store.cases.find((c) => c.id === caseId)?.status === "running")
        store.finishCase(caseId, { status: "failed", error: e.message });
      throw e;
    }
  }
  async browserAction(id, { actorId, action }) {
    const w = this.world(id);
    identifier(actorId, "actor id");
    if (action?.type === "bind") {
      if (this.cellBrowsers.has(id))
        throw new Error("World already has bound browser");
      const runtimeBinding = await bindWorldBrowser(
        this.runtime,
        id,
        action.component,
      );
      const plane = new BrowserPlane({
        directory: path.join(this.directory, id, "browser"),
        encryptionKey: fs.readFileSync(
          path.join(this.directory, "browser.key"),
        ),
        runtimeBinding,
        physicalFence: this.runtime.physicalDirectoryFence,
      });
      this.cellBrowsers.set(id, { plane, component: action.component });
      return plane.capabilities();
    }
    const bound = this.cellBrowsers.get(id),
      plane = bound?.plane ?? this.browser;
    if (action?.type === "create") {
      const allowedOrigins = bound
        ? w.plan.components
            .filter((c) => c.id !== bound.component)
            .flatMap((c) =>
              (c.ports ?? []).map((p) => `http://${c.id}:${p.containerPort}`),
            )
        : Object.values(w.endpoints).flatMap((ports) =>
            Object.values(ports).map((p) => `http://${p.host}:${p.port}`),
          );
      return plane.createActor({
        worldId: id,
        actorId,
        allowedOrigins,
        restore: action.restore === true,
      });
    }
    if (action?.type === "checkpoint") return plane.checkpoint(id, actorId);
    if (action?.type === "frames") return plane.frames(id, actorId);
    return plane.action(id, actorId, action);
  }
  async browserCase(id, { caseId, claimIds, actorId, commands, expect }) {
    const w = this.world(id);
    identifier(caseId, "case id");
    identifier(actorId, "actor id");
    if (
      !Array.isArray(claimIds) ||
      !claimIds.length ||
      claimIds.some((c) => !w.plan.claims.some((x) => x.id === c))
    )
      throw new Error("Case must bind to declared claims");
    if (
      !Array.isArray(commands) ||
      commands.length > 100 ||
      !expect ||
      typeof expect.selector !== "string" ||
      typeof expect.textIncludes !== "string"
    )
      throw new Error(
        "Browser case needs bounded actions and a text expectation",
      );
    const store = this.store(id),
      plane = this.cellBrowsers.get(id)?.plane ?? this.browser,
      artifacts = [];
    store.startCase(caseId, { claimIds, actorId, browser: true });
    let error = null,
      passed = false;
    const add = (kind, bytes) => {
      const artifact = store.addArtifact({
        kind,
        bytes,
        metadata: { caseId, claimIds, actorId },
      });
      artifacts.push(artifact.id);
    };
    try {
      const before = await plane.action(id, actorId, { type: "screenshot" });
      add("screenshot", fs.readFileSync(before.path));
      for (const command of commands) await plane.action(id, actorId, command);
      const observation = await plane.action(id, actorId, {
        type: "text",
        selector: expect.selector,
      });
      passed = observation.text.includes(expect.textIncludes);
      const redact = this.runtime.redactors.get(id);
      add(
        "assertion",
        redact
          ? redact.redact(JSON.stringify({ expect, observation, passed }))
          : JSON.stringify({ expect, observation, passed }),
      );
      if (!passed) error = "Browser text expectation failed";
    } catch (e) {
      error = e.message;
    }
    try {
      const after = await plane.action(id, actorId, { type: "screenshot" });
      add("screenshot", fs.readFileSync(after.path));
    } catch (e) {
      error ??= e.message;
      passed = false;
    }
    try {
      const trace = await plane.traceSegment(id, actorId);
      add("browser-trace", fs.readFileSync(trace.path));
    } catch (e) {
      error ??= e.message;
      passed = false;
    }
    if (passed) {
      const observed = this.observed.get(id) ?? new Set();
      for (const command of commands)
        if (command.type === "goto") {
          const origin = new URL(command.url).origin;
          for (const c of w.plan.components) {
            const ports = w.endpoints[c.id] ?? {};
            if (
              (c.ports ?? []).some(
                (p) => origin === `http://${c.id}:${p.containerPort}`,
              ) ||
              Object.values(ports).some(
                (p) => origin === `http://${p.host}:${p.port}`,
              )
            )
              c.provides.forEach((cap) => observed.add(cap));
          }
        }
      this.observed.set(id, observed);
      add('runtime-capabilities',JSON.stringify({worldId:id,planDigest:w.plan.digest,capabilities:[...observed]}));
    }
    store.finishCase(caseId, {
      status: passed ? "passed" : "failed",
      artifacts,
      error,
    });
    return { caseId, status: passed ? "passed" : "failed", artifacts, error };
  }
  finalizeInterruptedCases(id) {
    const world=this.runtime.get(id);
    if(world.status!=="destroyed"||world.cleanup?.verified!==true)throw new Error("Interrupted cases require verified world destruction");
    const store=this.store(id),interrupted=store.cases.filter(c=>c.status==="running");
    if(interrupted.length&&store.capsule)throw new Error("Sealed running cases cannot be rewritten");
    for(const item of interrupted)store.finishCase(item.id,{status:"failed",artifacts:store.artifacts.filter(a=>a.metadata.caseId===item.id).map(a=>a.id),error:"Coordinator interrupted; execution outcome remains unproven"});
    return interrupted.map(c=>c.id);
  }
  seal(id) {
    const w = this.runtime.get(id),
      store = this.store(id);
    this.journalPool?.reserve(id+'/claims.jsonl',contentDigest({planDigest:w.plan.digest,runId:store.runId,...(store.worldId!==undefined?{worldId:store.worldId}:{})}));
    const capsule =
      store.capsule ??
      store.seal({
        runtime: this.runtime.capabilities(),
        cleanup: w.cleanup ?? null,
      });
    const ledger = new ClaimLedger({
      path: path.join(this.directory, id, "claims.jsonl"),
      plan: w.plan,
      evidenceStore: store,
      journalPool:this.journalPool,
      physicalFence:this.runtime.physicalDirectoryFence,
    });
    try {
      const providerCoverage={},runtimeFidelity={},providerCapabilities=[];
      const persistedCapabilities=new Set();
      const permitted=new Set(w.plan.components.flatMap(c=>c.provides));
      for(const caseRecord of store.cases.filter(c=>c.status==='passed'))for(const artifactId of caseRecord.artifacts){
        const artifact=store.artifacts.find(a=>a.id===artifactId);
        if(artifact?.kind!=='runtime-capabilities'||!store.verifyArtifact(artifact.id))continue;
        const report=JSON.parse(store.readArtifact(artifact.id));
        if(report.worldId!==id||report.planDigest!==w.plan.digest||!Array.isArray(report.capabilities)||report.capabilities.some(c=>!permitted.has(c)))continue;
        report.capabilities.forEach(c=>persistedCapabilities.add(c));
      }
      for(const boundary of w.plan.boundaries??[]){
        const artifacts=store.artifacts.filter(a=>a.kind==='provider-coverage'&&a.metadata.boundaryId===boundary.id);
        const artifact=artifacts.at(-1);
        if(!artifact||!store.verifyArtifact(artifact.id))continue;
        const report=JSON.parse(store.readArtifact(artifact.id));
        if(report.quiescent!==true||report.worldId!==id||report.contractDigest!==boundary.providerContract?.digest)continue;
        providerCoverage[boundary.id]=report;
        runtimeFidelity[boundary.id]=boundary.providerContract.fidelity;
        if(report.complete===true&&report.unknownCount===0)providerCapabilities.push(...boundary.provides);
      }
      const verdicts = w.plan.claims.map((claim) =>
        ledger.evaluate(claim.id, {
          caseIds: store.cases
            .filter((c) => c.metadata.claimIds?.includes(claim.id))
            .map((c) => c.id),
          observedCapabilities: [...new Set([...(this.observed.get(id) ?? []),...persistedCapabilities,...providerCapabilities])],
          runtimeFidelity,providerCoverage,
        }),
      );
      return {
        capsule,
        verdicts,
        completion:
          w.cleanup?.verified && verdicts.every((v) => v.status === "proven")
            ? "completed"
            : "incomplete",
        cleanup: w.cleanup ?? null,
      };
    } finally {
      ledger.close();
    }
  }
  async teardown(id) {
    const errors = [];
    const world=this.runtime.get?.(id);
    try { if(world?.status==='ready'){
      for(const boundary of world.plan.boundaries??[]){
        if(!boundary.providerContract)continue;
        const store=this.store(id);if(store.capsule)continue;
        try{
          if(!boundary.providerCoverageProbe)throw new Error('Owned provider coverage probe not declared');
          const result=await this.runtime.exec(id,boundary.componentId,boundary.providerCoverageProbe.argv,{timeoutMs:boundary.providerCoverageProbe.timeoutMs??30000});
          if(result.exitCode!==0||Buffer.byteLength(result.stdout)>1048576)throw new Error('Provider coverage probe failed or exceeded bounds');
          const report=JSON.parse(result.stdout);
          if(report.worldId!==id||report.contractDigest!==boundary.providerContract.digest||report.quiescent!==true)throw new Error('Provider coverage scope or quiescence mismatch');
          store.addArtifact({kind:'provider-coverage',bytes:JSON.stringify(report),metadata:{boundaryId:boundary.id}});
        }catch{
          store.addArtifact({kind:'provider-coverage',bytes:JSON.stringify({worldId:id,contractDigest:boundary.providerContract.digest,complete:false,quiescent:false,error:'Coverage capture failed'}),metadata:{boundaryId:boundary.id}});
        }
      }
    }} catch { /* Evidence failure cannot prevent owned resource cleanup. */ }
    const prior = this.runtime.get?.(id)?.cleanup?.additionalCleanup;
    const recoveryRequired =
      prior?.verified === false &&
      (prior.recoveryRequired || prior.sessionId !== this.cleanupSessionId);
    if (recoveryRequired)
      errors.push(
        "Previous browser cleanup requires independent verification after restart",
      );
    const clean = async (operation) => {
      try {
        const receipt = await operation();
        if (receipt?.destroyed === false)
          throw new Error("Browser actor cleanup left residue");
      } catch (error) {
        errors.push(
          this.runtime.redactors?.get(id)?.redact(error.message) ??
            error.message,
        );
      }
    };
    await clean(() => this.browser.destroyWorld(id));
    const bound = this.cellBrowsers.get(id);
    if (bound) {
      const before = errors.length;
      await clean(() => bound.plane.destroyWorld(id));
      await clean(() => bound.plane.close());
      if (errors.length === before) this.cellBrowsers.delete(id);
    }
    const result = await this.runtime.destroy(id, {
      additionalCleanup: {
        verified: errors.length === 0,
        browserErrors: errors,
        sessionId: this.cleanupSessionId,
        recoveryRequired: Boolean(recoveryRequired),
      },
    });
    const store = this.stores.get(id);
    if (store && !store.capsule)
      store.addArtifact({
        kind: "cleanup",
        bytes: JSON.stringify(result.cleanup),
      });
    return result;
  }
  async close() {
    const errors = [];
    try {
      await this.browser.close();
    } catch (error) {
      errors.push(error);
    }
    for (const [id, { plane }] of this.cellBrowsers) {
      try {
        await plane.close();
        this.cellBrowsers.delete(id);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const [id, store] of this.stores) {
      try {
        store.close();
        this.stores.delete(id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, "World service cleanup failed");
  }
}
