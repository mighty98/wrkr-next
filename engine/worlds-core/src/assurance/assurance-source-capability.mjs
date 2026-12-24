import { GIT_LONG_PATHS, privateMode, ownedByCurrentUser } from "@thewrkr/worlds-core/core/host-platform";
import fs from "node:fs";
import { rebindCandidateModuleBoundaries } from "@thewrkr/worlds-worker/core/candidate-boundary-rebind";
import { materializeSourceCandidate, findSourceCandidate, retireSourceCandidate } from "@thewrkr/worlds-core/core/source-candidates";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { atomicWrite } from "@thewrkr/worlds-store/core/persistence";

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/;
const COMMIT = /^[a-f0-9]{40,64}$/;
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const candidateMatchesGrant = (candidate,entry) => entry.grantGeneration === undefined ? candidate.sourceAuthority === undefined : candidate.sourceAuthority?.sourceAccessRef === entry.sourceAccessRef && candidate.sourceAuthority.grantGeneration === entry.grantGeneration;

/**
 * Operator-owned source authority for the Resolve -> the wrkr boundary.
 * A request has repository identity only. It never gets to choose a checkout,
 * cache path, command, or credential by placing strings in the proof message.
 */
export class AssuranceSourceCapabilityBroker {
  #entries; #events; #eventDirectory; #cache; #candidateProjection; #lastIssueGenerations; #lastScopeIssueGenerations; #lastEventsByRef;
  constructor({ sources, cacheDirectory, grantStateDirectory, candidateProjectionDirectory } = {}) {
    if (!Array.isArray(sources) || sources.length > 4096 || !sources.length && grantStateDirectory === undefined || sources.length && grantStateDirectory !== undefined || typeof cacheDirectory !== "string" || !path.isAbsolute(cacheDirectory)) throw new Error("Choose either a static source map or an empty dynamic grant registry with a cache directory");
    this.#entries = new Map(); this.#events = []; this.#lastIssueGenerations = new Map(); this.#lastScopeIssueGenerations = new Map(); this.#lastEventsByRef = new Map();
    const cache = safeDirectory(cacheDirectory, "Assurance cache directory");
    this.#cache = cache;
    if(candidateProjectionDirectory!==undefined){
      if(grantStateDirectory===undefined||sources.length||typeof candidateProjectionDirectory!=='string'
        ||!path.isAbsolute(candidateProjectionDirectory))throw Error('Shared candidate projection requires dynamic source grants');
      const projection=safeDirectory(candidateProjectionDirectory,'Candidate projection directory');
      const info=fs.statSync(projection);
      if(projection!==path.resolve(candidateProjectionDirectory)||!privateMode(info)
        ||!ownedByCurrentUser(info)
        ||inside(projection,cache)||inside(cache,projection))
        throw Error('Candidate projection must be canonical, private, operator-owned, and outside the source cache');
      this.#candidateProjection=projection;
    }
    for (const entry of sources) {
      if (!plain(entry) || Object.keys(entry).some(key => !["tenantId", "repositoryId", "sourceAccessRef", "repository", "revision", "revisionPolicy"].includes(key)) || ![entry.tenantId, entry.repositoryId, entry.sourceAccessRef].every(value => typeof value === "string" && ID.test(value)) || typeof entry.repository !== "string" || !path.isAbsolute(entry.repository) || typeof entry.revision !== "string" || !COMMIT.test(entry.revision) || entry.revisionPolicy !== undefined && entry.revisionPolicy !== "exact" && entry.revisionPolicy !== "reachable-history") throw new Error("An assurance source map entry is invalid");
      const repository = safeDirectory(entry.repository, "Mapped repository");
      if (inside(repository, cache) || inside(cache, repository)) throw new Error("Assurance cache must be outside every mapped checkout");
      assertPinnedCheckout(repository, entry.revision);
      const key = `${entry.tenantId}\0${entry.repositoryId}`;
      if (this.#entries.has(key)) throw new Error("Assurance source map has a duplicate capability");
      this.#entries.set(key, Object.freeze({ ...entry, revision: entry.revision.toLowerCase(), revisionPolicy: entry.revisionPolicy ?? "exact", repository, cacheDirectory: cache }));
    }
    if (grantStateDirectory !== undefined) {
      if (typeof grantStateDirectory !== "string" || !path.isAbsolute(grantStateDirectory)) throw new Error("Grant state directory must be absolute");
      fs.mkdirSync(grantStateDirectory, { recursive: true, mode: 0o700 });
      this.#eventDirectory = safeDirectory(grantStateDirectory, "Grant state directory");
      const stateInfo = fs.statSync(this.#eventDirectory);
      if (!privateMode(stateInfo) || !ownedByCurrentUser(stateInfo)) throw new Error("Grant state directory must be private and operator-owned");
      if (inside(this.#eventDirectory, cache) || inside(cache, this.#eventDirectory) || sources.some(entry => inside(this.#eventDirectory, entry.repository) || inside(entry.repository, this.#eventDirectory))) throw new Error("Grant state must be outside checkouts and cache");
      if(this.#candidateProjection&&(inside(this.#eventDirectory,this.#candidateProjection)
        ||inside(this.#candidateProjection,this.#eventDirectory)))throw Error('Candidate projection overlaps the grant journal');
      const names = fs.readdirSync(this.#eventDirectory).sort();
      for (const name of names) {
        if (/^\d{12}\.json\.[a-f0-9-]{36}\.tmp$/i.test(name)) {
          // atomicWrite publishes by rename. A crash may leave an unpublished
          // private temporary file; it is never an authority event.
          const temporary = fs.lstatSync(path.join(this.#eventDirectory, name));
          if (!temporary.isFile() || temporary.isSymbolicLink() || !privateMode(temporary) || !ownedByCurrentUser(temporary)) throw new Error("Grant journal contains an unsafe temporary entry");
          continue;
        }
        if (!/^\d{12}\.json$/.test(name) || Number(name.slice(0, 12)) !== this.#events.length + 1) throw new Error("Grant journal has an unexpected entry");
        const file = path.join(this.#eventDirectory, name), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || !privateMode(stat) || stat.size > 8192) throw new Error("Grant journal entry is not private and bounded");
        const event = JSON.parse(fs.readFileSync(file, "utf8"));
        this.#applyEvent(event, true);
      }
      // Revoked grants retain journal provenance, not a filesystem dependency.
      // Validate materialized roots only after the entire lifecycle chain is known.
      for (const [key, entry] of this.#entries) {
        const { cacheDirectory, ...grant } = entry;
        this.#entries.set(key, this.#validateGrant(grant));
      }
    }
  }
  get generation() { return this.#events.length; }
  get dynamicGrants() { return this.#eventDirectory !== undefined; }
  probeCandidateProjection(input){
    if(!this.#candidateProjection||!plain(input)||Object.keys(input).sort().join(',')!=='probeId'
      ||typeof input.probeId!=='string'
      ||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(input.probeId))
      throw Error('Candidate projection read probe is unavailable');
    const directory=path.join(this.#candidateProjection,`.readiness-${input.probeId}`);
    const dir=fs.lstatSync(directory);
    if(!dir.isDirectory()||dir.isSymbolicLink()||!privateMode(dir)
      ||fs.realpathSync.native(directory)!==directory)throw Error('Candidate projection probe directory is unsafe');
    const file=path.join(directory,'challenge');
    const handle=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{const info=fs.fstatSync(handle);
      if(!info.isFile()||info.size!==32||!privateMode(info))throw Error('Candidate projection probe bytes are unsafe');
      return {kind:'WorldsCandidateProjectionReadiness',version:1,probeId:input.probeId,
        digest:`sha256:${createHash('sha256').update(fs.readFileSync(handle)).digest('hex')}`};
    }finally{fs.closeSync(handle)}
  }
  #candidateDirectory(entry){return this.#candidateProjection
    ?path.join(this.#candidateProjection,`grant-${entry.grantGeneration}`)
    :path.join(entry.cacheDirectory,'source-candidates');}
  #applyEvent(event, recovering = false) {
    if (!plain(event) || Object.keys(event).some(key => !["generation", "operation", "grant", "at", "previousDigest", "digest"].includes(key)) || event.generation !== this.generation + 1 || !["issue", "revoke"].includes(event.operation) || typeof event.at !== "string" || event.previousDigest !== (this.#events.at(-1)?.digest ?? null)) throw new Error("Grant journal chain is invalid");
    const { digest, ...payload } = event;
    if (digest !== `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`) throw new Error("Grant journal digest is invalid");
    const grant = event.grant;
    if (!plain(grant) || ![grant.tenantId, grant.repositoryId, grant.sourceAccessRef].every(value => typeof value === "string" && ID.test(value))) throw new Error("Grant journal identity is invalid");
    const key = `${grant.tenantId}\0${grant.repositoryId}`, refKey = `${key}\0${grant.sourceAccessRef}`, prior = this.#entries.get(key);
    if (event.operation === "issue") {
      const validated = this.#validateGrant(grant, !recovering);
      if (prior) throw new Error("Grant replacement requires prior revocation");
      const epoch = grant.grantGeneration ?? event.generation;
      if(!Number.isSafeInteger(epoch)||epoch<1||epoch<=(this.#lastScopeIssueGenerations.get(key)??0))throw new Error('Source grant epoch must advance for its scope');
      this.#entries.set(key, Object.freeze({ ...validated, grantGeneration: epoch }));
      this.#lastIssueGenerations.set(refKey, epoch);
      this.#lastScopeIssueGenerations.set(key,epoch);
    } else {
      if (Object.keys(grant).some(field => !["tenantId", "repositoryId", "sourceAccessRef"].includes(field)) || !prior || prior.sourceAccessRef !== grant.sourceAccessRef) throw new Error("Grant journal revocation does not match active authority");
      this.#entries.delete(key);
    }
    this.#lastEventsByRef.set(refKey, event);
    this.#events.push(event);
    if (!recovering && this.#events.length > 1000000) throw new Error("Grant journal capacity exhausted");
  }
  #validateGrant(input, materialize = true) {
    if (!plain(input) || Object.keys(input).some(key => !["tenantId", "repositoryId", "sourceAccessRef", "repository", "revision", "revisionPolicy", "grantGeneration"].includes(key)) || ![input.tenantId, input.repositoryId, input.sourceAccessRef].every(value => typeof value === "string" && ID.test(value)) || typeof input.repository !== "string" || !path.isAbsolute(input.repository) || typeof input.revision !== "string" || !COMMIT.test(input.revision) || input.revisionPolicy !== undefined && !["exact", "reachable-history"].includes(input.revisionPolicy) || input.grantGeneration!==undefined&&(!Number.isSafeInteger(input.grantGeneration)||input.grantGeneration<1)) throw new Error("Source grant is invalid");
    const repository = materialize ? safeDirectory(input.repository, "Granted repository") : path.resolve(input.repository);
    if (inside(repository, this.#cache) || inside(this.#cache, repository) || this.#eventDirectory && (inside(repository, this.#eventDirectory) || inside(this.#eventDirectory, repository))
      ||this.#candidateProjection&&(inside(repository,this.#candidateProjection)||inside(this.#candidateProjection,repository))) throw new Error("Grant paths overlap protected storage");
    if (materialize) assertPinnedCheckout(repository, input.revision);
    return Object.freeze({ ...input, repository, revision: input.revision.toLowerCase(), revisionPolicy: input.revisionPolicy ?? "reachable-history", cacheDirectory: this.#cache });
  }
  #publish(operation, grant) {
    if (!this.#eventDirectory) throw new Error("Dynamic source grants are not configured");
    if (this.generation >= 1000000) throw new Error("Grant journal capacity exhausted");
    const refKey = `${grant.tenantId}\0${grant.repositoryId}\0${grant.sourceAccessRef}`;
    const grantGeneration = operation === "issue" ? grant.grantGeneration ?? this.generation + 1 : this.#lastIssueGenerations.get(refKey) ?? null;
    const payload = { generation: this.generation + 1, operation, grant, at: new Date().toISOString(), previousDigest: this.#events.at(-1)?.digest ?? null };
    const event = { ...payload, digest: `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}` };
    const file = path.join(this.#eventDirectory, `${String(event.generation).padStart(12, "0")}.json`);
    if (fs.existsSync(file)) throw new Error("Grant journal must be recovered before another mutation");
    atomicWrite(file, event, { maxBytes: 8192 });
    this.#applyEvent(event);
    return { status: operation === "issue" ? "active" : "revoked", generation: event.generation, grantGeneration, tenantId: grant.tenantId, repositoryId: grant.repositoryId, sourceAccessRef: grant.sourceAccessRef, revision: operation === "issue" ? grant.revision : null, grantReceiptDigest: event.digest };
  }
  issue(input) {
    if (!plain(input) || Object.keys(input).some(key => !["generation", "tenantId", "repositoryId", "sourceAccessRef", "revision", "root", "cacheDirectory", "revisionPolicy", "grantGeneration"].includes(key)) || !Number.isSafeInteger(input.generation) || input.generation !== this.generation) throw new Error("Source grant generation mismatch or invalid request");
    if (input.cacheDirectory !== undefined && safeDirectory(input.cacheDirectory, "Grant cache directory") !== this.#cache) throw new Error("Grant cache directory differs from worker authority");
    const grant = this.#validateGrant({ tenantId: input.tenantId, repositoryId: input.repositoryId, sourceAccessRef: input.sourceAccessRef, revision: input.revision, repository: input.root, ...(input.revisionPolicy === undefined ? {} : { revisionPolicy: input.revisionPolicy }), ...(input.grantGeneration === undefined ? {} : {grantGeneration:input.grantGeneration}) });
    const prior = this.#entries.get(`${grant.tenantId}\0${grant.repositoryId}`);
    if (prior) throw new Error("Source grant already active; revoke before replacing");
    if((grant.grantGeneration??this.generation+1)<=(this.#lastScopeIssueGenerations.get(`${grant.tenantId}\0${grant.repositoryId}`)??0))throw new Error('Source grant epoch must advance for its scope');
    const { cacheDirectory, ...record } = grant;
    return this.#publish("issue", record);
  }
  revoke(input) {
    if (!plain(input) || Object.keys(input).some(key => !["generation", "tenantId", "repositoryId", "sourceAccessRef"].includes(key)) || !Number.isSafeInteger(input.generation) || input.generation !== this.generation || ![input.tenantId, input.repositoryId, input.sourceAccessRef].every(value => typeof value === "string" && ID.test(value))) throw new Error("Source grant generation mismatch or invalid revocation");
    const grant = this.#entries.get(`${input.tenantId}\0${input.repositoryId}`);
    if (!grant || grant.sourceAccessRef !== input.sourceAccessRef) throw new Error("Source grant identity mismatch");
    return this.#publish("revoke", { tenantId: input.tenantId, repositoryId: input.repositoryId, sourceAccessRef: input.sourceAccessRef });
  }
  observe(input) {
    if (!plain(input) || Object.keys(input).some(key => !["generation", "tenantId", "repositoryId", "sourceAccessRef"].includes(key)) || !Number.isSafeInteger(input.generation) || ![input.tenantId, input.repositoryId, input.sourceAccessRef].every(value => typeof value === "string" && ID.test(value))) throw new Error("Invalid source grant observation");
    const current = this.#entries.get(`${input.tenantId}\0${input.repositoryId}`);
    const refKey=`${input.tenantId}\0${input.repositoryId}\0${input.sourceAccessRef}`;
    const matching = this.#lastEventsByRef.get(refKey);
    return { status: current?.sourceAccessRef === input.sourceAccessRef ? "active" : matching?.operation === "revoke" ? "revoked" : "absent", generation: this.generation, grantGeneration: this.#lastIssueGenerations.get(refKey) ?? null, tenantId: input.tenantId, repositoryId: input.repositoryId, sourceAccessRef: input.sourceAccessRef, grantReceiptDigest: matching?.digest ?? null, revision: current?.sourceAccessRef === input.sourceAccessRef ? current.revision : null };
  }
  async check(input) {
    if (!plain(input) || Object.keys(input).some(key => !['tenantId','repositoryId','sourceAccessRef','revision'].includes(key)) || ![input.tenantId,input.repositoryId,input.sourceAccessRef].every(value=>typeof value==='string'&&ID.test(value)) || typeof input.revision!=='string'||!COMMIT.test(input.revision)) throw new Error('Source capability check identity is invalid');
    const key=`${input.tenantId}\0${input.repositoryId}`,entry=this.#entries.get(key);
    let active=false;
    if(entry?.sourceAccessRef===input.sourceAccessRef){
      if(entry.revision===input.revision){assertPinnedCheckout(entry.repository,entry.revision);active=true;}
      else {
        const candidate=await findSourceCandidate({tenantId:input.tenantId,repositoryId:input.repositoryId,revision:input.revision,directory:this.#candidateDirectory(entry)});
        if(candidate){if(candidateMatchesGrant(candidate,entry)){assertAllowedRevision(entry,candidate.baseRevision);active=true;}}
        else {
          try{assertAllowedRevision(entry,input.revision);active=true;}
          catch(error){if(!/authorized checkout does not contain the requested immutable revision|Source capability does not grant this historical revision|Historical source revision is not reachable/.test(error.message))throw error;}
        }
      }
      if(this.#entries.get(key)!==entry)active=false;
    }
    return {status:active?'active':'awaiting-provisioning',tenantId:input.tenantId,repositoryId:input.repositoryId,sourceAccessRef:input.sourceAccessRef,revision:input.revision,generation:this.generation,grantGeneration:active?entry.grantGeneration??null:null};
  }
  /** An admitted repair candidate and the base revision it was made from, under the caller's source capability. */
  async resolveCandidate(input) {
    const entry = this.#entries.get(`${input?.tenantId}\0${input?.repositoryId}`);
    if (!entry || input.sourceAccessRef !== entry.sourceAccessRef) throw new Error("Candidate rebinding source capability mismatch");
    const candidate = await findSourceCandidate({ tenantId: input.tenantId, repositoryId: input.repositoryId, revision: input.revision, directory: this.#candidateDirectory(entry) });
    if (!candidate) throw new Error("Candidate source was not admitted");
    if (!candidateMatchesGrant(candidate,entry)) throw new Error("Candidate source grant epoch differs");
    const base = await this.resolve({ tenantId: input.tenantId, repositoryId: input.repositoryId, revision: candidate.baseRevision });
    return { base, candidate };
  }
  async rebindCandidate(input) {
    const { base, candidate } = await this.resolveCandidate(input);
    return rebindCandidateModuleBoundaries({ baseRepository: base.repository, baseRevision: base.revision, candidateRepository: candidate.repository, candidateRevision: candidate.revision, boundaryBindings: input.boundaryBindings, controls: input.controls });
  }
  async admitCandidate(input) {
    // A provisioned guest spends compute and storage while cloning and
    // applying this patch. The scenario proof lease has no base/patch binding;
    // do not begin even source resolution until a separate candidate lease
    // can be issued, verified, reserved, and reconciled end to end.
    if(this.dynamicGrants)throw Object.assign(new Error('Provisioned source candidate materialization requires a separate source- and patch-bound monetary lease'),{code:'CANDIDATE_LEASE_REQUIRED'});
    const source = await this.resolve({ tenantId: input?.tenantId, repositoryId: input?.repositoryId, revision: input?.baseRevision });
    if (input.sourceAccessRef !== undefined && input.sourceAccessRef !== source.sourceAccessRef) throw new Error("Candidate source capability mismatch");
    const key=`${input.tenantId}\0${input.repositoryId}`,entry=this.#entries.get(key);
    if(!entry||entry.sourceAccessRef!==source.sourceAccessRef)throw new Error('Candidate source grant changed before admission');
    if(source.repository!==entry.repository)throw new Error('Candidate base must be an authorized pinned or historical source revision, not another derived candidate');
    const sourceAuthority=entry.grantGeneration===undefined?undefined:{sourceAccessRef:entry.sourceAccessRef,grantGeneration:entry.grantGeneration};
    const { repository, ...receipt } = await materializeSourceCandidate({ ...input, repository: source.repository, directory: path.join(source.cacheDirectory, "source-candidates"),...(sourceAuthority===undefined?{}:{sourceAuthority}) });
    if(this.#entries.get(key)!==entry)throw new Error('Candidate source grant changed during admission');
    return receipt;
  }
  /** A selected change (a pull-request merge) on a dedicated tenant VM. The
   * fixed-cost host is billed by its measured run from a hold the worker took
   * before starting it, so no candidate lease applies. The candidate is built
   * only from this scope's exact granted revision, in its own workspace beside
   * the granted checkout, bound to the active grant epoch, and kept only when
   * its tree is the worker's provider-verified merge tree. The dedicated-host
   * caller (the daemon) enforces the host, tenant and deadline. */
  async admitDedicatedHostCandidate(input) {
    return this.#admitBoundedCandidate(input);
  }
  async admitOperatorCandidate(input) {
    return this.#admitBoundedCandidate(input);
  }
  async #admitBoundedCandidate(input) {
    if (!this.dynamicGrants) throw new Error("Dedicated-host candidate materialization requires provisioned source grants");
    if (!plain(input) || Object.keys(input).sort().join(",") !== "baseRevision,expectedTree,patch,patchDigest,repositoryId,sourceAccessRef,tenantId"
      || ![input.tenantId, input.repositoryId, input.sourceAccessRef].every(value => typeof value === "string" && ID.test(value))
      || !COMMIT.test(input.baseRevision ?? "") || !COMMIT.test(input.expectedTree ?? "")) throw new Error("Invalid dedicated-host candidate admission");
    const key = `${input.tenantId}\0${input.repositoryId}`, entry = this.#entries.get(key);
    if (!entry || entry.sourceAccessRef !== input.sourceAccessRef) throw new Error("Candidate source grant is not active for this source-access reference");
    if (input.baseRevision !== entry.revision) throw new Error("Dedicated-host candidate base must be the exact granted base revision");
    assertPinnedCheckout(entry.repository, entry.revision);
    const sourceAuthority = { sourceAccessRef: entry.sourceAccessRef, grantGeneration: entry.grantGeneration };
    const directory = this.#candidateDirectory(entry);
    const { repository, ...receipt } = await materializeSourceCandidate({ tenantId: input.tenantId, repositoryId: input.repositoryId,
      sourceAccessRef: input.sourceAccessRef, baseRevision: input.baseRevision, patch: input.patch, patchDigest: input.patchDigest,
      repository: entry.repository, directory, sourceAuthority });
    if (receipt.tree !== input.expectedTree) {
      await retireSourceCandidate({ tenantId: input.tenantId, repositoryId: input.repositoryId, sourceAuthority, baseRevision: input.baseRevision, patchDigest: input.patchDigest, directory });
      throw Object.assign(new Error("Dedicated-host candidate tree differs from the expected merge tree"), { code: "CANDIDATE_TREE_MISMATCH" });
    }
    if (this.#entries.get(key) !== entry) throw new Error("Candidate source grant changed during admission");
    return receipt;
  }
  async resolve({ tenantId, repositoryId, revision } = {}) {
    if (![tenantId, repositoryId].every(value => typeof value === "string" && ID.test(value)) || typeof revision !== "string" || !COMMIT.test(revision)) throw new Error("Assurance source capability request is invalid");
    const entry = this.#entries.get(`${tenantId}\0${repositoryId}`);
    if (!entry) throw new Error("No operator-owned source capability authorizes this repository request");
    const candidate = await findSourceCandidate({ tenantId, repositoryId, revision, directory: this.#candidateDirectory(entry) });
    if (candidate) {
      if (!candidateMatchesGrant(candidate,entry)) throw new Error('Candidate source grant epoch differs');
      assertAllowedRevision(entry, candidate.baseRevision);
      return Object.freeze({ tenantId, repositoryId, sourceAccessRef: entry.sourceAccessRef, ...(entry.grantGeneration===undefined?{}:{grantGeneration:entry.grantGeneration}), revision, repository: candidate.repository, cacheDirectory: entry.cacheDirectory });
    }
    const actual = assertAllowedRevision(entry, revision);
    return Object.freeze({ tenantId, repositoryId, sourceAccessRef: entry.sourceAccessRef, ...(entry.grantGeneration===undefined?{}:{grantGeneration:entry.grantGeneration}), revision: actual, repository: entry.repository, cacheDirectory: entry.cacheDirectory });
  }
}

function assertPinnedCheckout(repository, revision) {
  let actual;
  try { actual = execFileSync("git", [...GIT_LONG_PATHS, "-C", repository, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().toLowerCase(); }
  catch { throw new Error("The operator-owned source checkout has no immutable Git HEAD"); }
  if (actual !== revision.toLowerCase()) throw new Error("The operator-owned source checkout no longer matches its pinned revision");
}

function assertAllowedRevision(entry, revision) {
  assertPinnedCheckout(entry.repository, entry.revision);
  let actual;
  try { actual = execFileSync("git", [...GIT_LONG_PATHS, "-C", entry.repository, "rev-parse", "--verify", `${revision}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().toLowerCase(); }
  catch { throw new Error("The authorized checkout does not contain the requested immutable revision"); }
  if (actual !== revision.toLowerCase()) throw new Error("The authorized checkout resolved a different revision");
  if (actual !== entry.revision && entry.revisionPolicy !== "reachable-history") throw new Error("Source capability does not grant this historical revision");
  if (actual !== entry.revision) {
    try { execFileSync("git", [...GIT_LONG_PATHS, "-C", entry.repository, "merge-base", "--is-ancestor", actual, entry.revision], { stdio: "ignore" }); }
    catch { throw new Error("Historical source revision is not reachable from the pinned capability revision"); }
  }
  return actual;
}

function safeDirectory(input, label) {
  let stat;
  try { stat = fs.lstatSync(input); } catch { throw new Error(`${label} is unavailable`); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${label} must be a real directory`);
  return fs.realpathSync.native(input);
}
function inside(parent, child) { return child === parent || child.startsWith(`${parent}${path.sep}`); }
