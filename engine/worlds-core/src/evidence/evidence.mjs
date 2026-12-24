import { syncDirectory } from '@thewrkr/worlds-core/core/host-platform'
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'
import { canonicalJson, fidelitySatisfies } from '@thewrkr/worlds-core/core/kernel'
import { contentDigest, DurableJournal, jsonValue, verifyCheckpoint } from '@thewrkr/worlds-core/state/state'
import { verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract'
import { AdmissionJournal } from '@thewrkr/worlds-store/core/admission-journal'
import { EvidenceStorage } from '@thewrkr/worlds-store/evidence/evidence-storage'

const hashBytes = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
const validDigest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const requireDigest = value => { if (!validDigest(value)) throw new Error('Expected sha256 digest'); return value }
const requireId = value => { if (typeof value !== 'string' || !value.trim()) throw new Error('Expected nonempty identifier'); return value }
function durableCreate(path, bytes) {
  const fd = openSync(path, 'wx', 0o600)
  try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
  syncDirectory(join(path, '..'))
}

const boundedStorageError=originalErrorDigest=>({code:'EVIDENCE_STORAGE_FULL',detailsOmitted:true,originalErrorDigest})
function frame(seq,previous,type,data){const body={seq,previous,type,data},entry={...body,digest:contentDigest(body)};return {entry,bytes:Buffer.byteLength(canonicalJson(entry)+'\n')}}
function evidenceCases(entries){const cases=new Map();for(const event of entries){if(event.type==='case.start')cases.set(event.data.id,{...event.data,status:'running',artifacts:[]});if(event.type==='case.finish')cases.set(event.data.id,{...cases.get(event.data.id),...event.data});}return [...cases.values()];}
export class EvidenceStore {
  constructor({ directory, runId, planDigest, worldId, storageMaxBytes, sealMetadataMaxBytes, physicalFence }) {
    requireId(runId); requireDigest(planDigest)
    if (worldId !== undefined) requireId(worldId)
    this.directory = directory; this.runId = runId; this.planDigest = planDigest; Object.defineProperty(this, 'worldId', {value:worldId,enumerable:true,writable:false,configurable:false})
    if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Evidence physical directory fence must support admission');this.physicalFence=physicalFence
    if(storageMaxBytes!==undefined||sealMetadataMaxBytes!==undefined||EvidenceStorage.configured(directory)||EvidenceStorage.managed(directory))this.storage=new EvidenceStorage({directory,maxBytes:storageMaxBytes,sealMetadataMaxBytes,physicalFence})
    if(this.storage)directory=this.directory=this.storage.directory
    this.storage?.status(0)
    mkdirSync(join(directory, 'blobs'), { recursive: true, mode: 0o700 })
    this.journal = new DurableJournal(join(directory, 'evidence.jsonl'),{beforeAppend:({entry,bytes})=>{this.#mutable();if(this.storage)this.storage.admit(bytes,this.#terminalBytes([...this.journal.entries,entry]));}})
    const identity = { runId, planDigest, ...(worldId !== undefined ? { worldId } : {}) }
    try{if (!this.journal.entries.length) this.#append('run.open', identity)
    else if (this.journal.entries[0].type !== 'run.open' || canonicalJson(this.journal.entries[0].data) !== canonicalJson(identity)) {
      throw new Error('Evidence run/plan identity mismatch')
    }}catch(error){this.journal.close();throw error;}
  }
  #terminalBytes(entries){
    if(entries.some(e=>e.type==='run.seal'))return 0;
    const artifacts=entries.filter(e=>e.type==='artifact.add').map(e=>e.data),cases=evidenceCases(entries);let seq=entries.length,head=entries.at(-1)?.digest??null,total=0;
    for(const item of cases)if(item.status==='running'){const data={id:item.id,status:'failed',artifacts:[],error:boundedStorageError('sha256:'+'f'.repeat(64))},next=frame(++seq,head,'case.finish',data);total+=next.bytes;head=next.entry.digest;Object.assign(item,data);}
    const body={kind:'EvidenceCapsule',runId:this.runId,planDigest:this.planDigest,...(this.worldId!==undefined?{worldId:this.worldId}:{}),journalHead:head,artifacts,cases,metadata:{}},capsule={...body,digest:contentDigest(body)};
    return total+frame(seq+1,head,'run.seal',capsule).bytes+this.storage.policy.sealMetadataMaxBytes-2;
  }
  #append(type,data){
    const next=frame(this.journal.entries.length+1,this.journal.head,type,data),append=()=>this.journal.append(type,data)
    return this.physicalFence?this.physicalFence.withAdmission({writer:'evidence-journal',maximumWriteBytes:next.bytes},append).result:append()
  }
  storageStatus(){return this.storage?this.storage.status(this.#terminalBytes(this.journal.entries)):{configured:false,scope:'Evidence store quota is not configured'};}
  get artifacts() { return this.journal.entries.filter(event => event.type === 'artifact.add').map(event => event.data) }
  get cases() {
    const cases = new Map()
    for (const event of this.journal.entries) {
      if (event.type === 'case.start') cases.set(event.data.id, { ...event.data, status: 'running', artifacts: [] })
      if (event.type === 'case.finish') cases.set(event.data.id, { ...cases.get(event.data.id), ...event.data })
    }
    return [...cases.values()]
  }
  #mutable() { if (this.journal.entries.some(event => event.type === 'run.seal')) throw new Error('Evidence capsule is sealed') }
  addArtifact({ kind, bytes, metadata = {} }) {
    this.#mutable(); requireId(kind)
    const buffer = typeof bytes === 'string' ? Buffer.from(bytes) : Buffer.from(bytes)
    const digest = hashBytes(buffer)
    const path = join(this.directory, 'blobs', digest.slice(7))
    const artifact = { id: randomUUID(), digest, size: buffer.length, kind, metadata: jsonValue(metadata), runId: this.runId, planDigest: this.planDigest }
    if(this.storage){const entries=this.journal.entries,next=frame(entries.length+1,this.journal.head,'artifact.add',artifact);this.storage.admit((existsSync(path)?0:buffer.length)+next.bytes,this.#terminalBytes([...entries,next.entry]));}
    const exists=existsSync(path),publish=()=>{if (!exists) durableCreate(path, buffer);else if (hashBytes(readFileSync(path)) !== digest) throw new Error('Existing evidence blob is corrupt');this.journal.append('artifact.add', artifact)}
    const entries=this.journal.entries,next=frame(entries.length+1,this.journal.head,'artifact.add',artifact)
    if(this.physicalFence)this.physicalFence.withAdmission({writer:'evidence-artifact',maximumWriteBytes:(exists?0:buffer.length)+next.bytes},publish);else publish()
    return artifact
  }
  verifyArtifact(id) {
    const artifact = this.artifacts.find(item => item.id === id)
    if (!artifact || !validDigest(artifact.digest)) return false
    try { const bytes = readFileSync(join(this.directory, 'blobs', artifact.digest.slice(7))); return bytes.length === artifact.size && hashBytes(bytes) === artifact.digest } catch { return false }
  }
  readArtifact(id) {
    if (!this.verifyArtifact(id)) throw new Error('Evidence artifact missing or corrupt')
    return readFileSync(join(this.directory, 'blobs', this.artifacts.find(item => item.id === id).digest.slice(7)))
  }
  startCase(id, metadata = {}) {
    this.#mutable(); requireId(id)
    if (this.cases.some(item => item.id === id)) throw new Error('Case already started')
    this.#append('case.start', { id, metadata: jsonValue(metadata) })
  }
  finishCase(id, { status, artifacts = [], error = null }) {
    this.#mutable()
    if (this.cases.find(item => item.id === id)?.status !== 'running') throw new Error('Case is not running')
    if (!['passed', 'failed', 'skipped'].includes(status)) throw new Error('Invalid case status')
    if (status === 'passed' && artifacts.length === 0) throw new Error('Passed case requires durable evidence')
    for (const artifactId of artifacts) {
      if (!this.verifyArtifact(artifactId) || this.artifacts.find(item => item.id === artifactId).metadata.caseId !== id) throw new Error('Case evidence is corrupt or belongs to another case')
    }
    const data={ id, status, artifacts, error: jsonValue(error) }
    try{this.#append('case.finish', data)}catch(failure){if(!this.storage||failure.code!=='EVIDENCE_STORAGE_FULL'||status!=='failed')throw failure;this.#append('case.finish',{id,status:'failed',artifacts:[],error:boundedStorageError(contentDigest(data.error))});}
  }
  seal(metadata = {}) {
    this.#mutable()
    if(this.storage&&Buffer.byteLength(canonicalJson(jsonValue(metadata)))>this.storage.policy.sealMetadataMaxBytes)throw new Error('Evidence seal metadata exceeds reserved byte budget')
    for (const artifact of this.artifacts) if (!this.verifyArtifact(artifact.id)) throw new Error('Cannot seal corrupt evidence')
    const body = { kind: 'EvidenceCapsule', runId: this.runId, planDigest: this.planDigest, ...(this.worldId !== undefined ? { worldId: this.worldId } : {}), journalHead: this.journal.head, artifacts: this.artifacts, cases: this.cases, metadata: jsonValue(metadata) }
    const capsule = { ...body, digest: contentDigest(body) }
    // The journal is the authoritative seal; export files can be rebuilt after interruption.
    this.#append('run.seal', capsule)
    this.storage?.settleSeal(capsule)
    return capsule
  }
  get capsule() { return this.journal.entries.find(event => event.type === 'run.seal')?.data ?? null }
  verifyCapsule(capsule = this.capsule) {
    if (!capsule) return false
    const { digest, ...body } = capsule
    return contentDigest(body) === digest && capsule.planDigest === this.planDigest && capsule.runId === this.runId && capsule.worldId === this.worldId && canonicalJson(this.capsule) === canonicalJson(capsule) && capsule.artifacts.every(item => this.verifyArtifact(item.id))
  }
  close() { this.journal.close() }
}

/** Durable verdicts bind to the actual evidence capsule and observed runtime fidelity. */
export class ClaimLedger {
  constructor({ path, plan, evidenceStore, journalMaxBytes, journalPool, physicalFence }) {
    if (plan.digest !== evidenceStore.planDigest) throw new Error('Evidence does not belong to this plan')
    this.plan = jsonValue(plan); this.evidenceStore = evidenceStore
    const identity = { planDigest: plan.digest, runId: evidenceStore.runId, ...(evidenceStore.worldId !== undefined ? { worldId: evidenceStore.worldId } : {}) }
    const journalPath=journalPool?relativePath(journalPool.directory,path):null,reservation=journalPool?.reserve(journalPath,contentDigest(identity));
    if(reservation&&journalMaxBytes!==undefined&&journalMaxBytes!==reservation.maxBytes)throw new Error('Claim journal policy differs from pool');
    this.journal = new AdmissionJournal(path,{maxBytes:reservation?.maxBytes??journalMaxBytes,physicalFence,...(reservation?{poolBinding:reservation.binding,beforeWrite:()=>journalPool.assertWritable(journalPath,reservation.binding)}:{})})
    try {
    if (!this.journal.entries.length) this.journal.append('claims.open', identity)
    else if (this.journal.entries[0].type !== 'claims.open' || canonicalJson(this.journal.entries[0].data) !== canonicalJson(identity)) { this.journal.close(); throw new Error('Claim ledger identity mismatch') }
    }catch(error){this.journal.close();throw error}
  }
  evaluate(claimId, { caseIds = [], runtimeFidelity = {}, observedCapabilities = [], impactGraph = null, providerCoverage = {} } = {}) {
    const claim = this.plan.claims.find(item => item.id === claimId)
    if (!claim) throw new Error(`Unknown claim ${claimId}`)
    if (!Array.isArray(caseIds) || caseIds.some(id => typeof id !== 'string') || !Array.isArray(observedCapabilities) || observedCapabilities.some(id => typeof id !== 'string')) throw new Error('Claim cases and observed capabilities must be arrays of identifiers')
    const reasons = []
    const store = this.evidenceStore; const capsule = store.capsule
    if (!store.verifyCapsule(capsule)) reasons.push('A sealed, intact evidence capsule is required')
    for (const capability of claim.requiresCapabilities ?? []) if (!observedCapabilities.includes(capability)) reasons.push(`Runtime capability not observed: ${capability}`)
    for (const [boundary, minimum] of Object.entries(claim.minimumBoundaryFidelity ?? {})) {
      try { if (!fidelitySatisfies(runtimeFidelity[boundary], minimum)) reasons.push(`Insufficient runtime fidelity for ${boundary}`) } catch { reasons.push(`Missing or unknown runtime fidelity for ${boundary}`) }
    }
    const checkedCoverage = {}
    for (const [boundaryId, required] of Object.entries(claim.requiredProviderOperations ?? {})) {
      const contract = this.plan.boundaries?.find(boundary => boundary.id === boundaryId)?.providerContract
      const coverage = providerCoverage?.[boundaryId]
      try {
        verifyProviderPlan(contract)
        if (!Array.isArray(required) || !required.length || required.some(operation => !contract.selectedOperations.includes(operation))) throw new Error('Invalid required operation declaration')
        if (!store.worldId || !coverage || coverage.worldId !== store.worldId || coverage.contractDigest !== contract.digest) throw new Error('Provider coverage scope or contract mismatch')
        if (coverage.complete !== true || !Number.isSafeInteger(coverage.unknownCount) || coverage.unknownCount !== 0) throw new Error('Provider coverage incomplete or contains unknown operations')
        if (!Array.isArray(coverage.observedOperations) || coverage.observedOperations.some(operation => typeof operation !== 'string' || !contract.selectedOperations.includes(operation)) || new Set(coverage.observedOperations).size !== coverage.observedOperations.length || [...required, ...contract.selectedOperations].some(operation => !coverage.observedOperations.includes(operation))) throw new Error('Required provider operations were not observed')
        checkedCoverage[boundaryId] = jsonValue({ worldId: coverage.worldId, contractDigest: coverage.contractDigest, observedOperations: [...coverage.observedOperations].sort(), unknownCount: coverage.unknownCount, complete: coverage.complete })
      } catch (error) { reasons.push(`Provider coverage for ${boundaryId}: ${error.message}`) }
    }
    if (!caseIds.length) reasons.push('No cases supplied')
    const artifacts = []; let failed = false
    for (const id of [...new Set(caseIds)]) {
      const result = capsule?.cases.find(item => item.id === id)
      if (!result || result.status !== 'passed') { reasons.push(`Case ${id} is ${result?.status ?? 'missing'}`); failed ||= result?.status === 'failed'; continue }
      for (const artifactId of result.artifacts) {
        const artifact = store.artifacts.find(item => item.id === artifactId)
        if (Array.isArray(artifact?.metadata.claimIds) && artifact.metadata.claimIds.includes(claimId) && store.verifyArtifact(artifactId)) artifacts.push(artifact)
      }
    }
    if (!artifacts.length) reasons.push('No intact claim-bound evidence')
    for (const kind of claim.requiredEvidenceKinds ?? ['assertion']) if (!artifacts.some(item => item.kind === kind)) reasons.push(`Missing claim-bound ${kind} evidence`)
    if (impactGraph && impactGraph.proofStatus(claimId) !== 'current') reasons.push('Runtime impact coverage is missing or invalidated')
    const verdict = { claimId, status: failed ? 'failed' : reasons.length ? 'incomplete' : 'proven', reasons, caseIds, artifactIds: artifacts.map(item => item.id), runtimeFidelity: jsonValue(runtimeFidelity), observedCapabilities: jsonValue(observedCapabilities), ...(store.worldId !== undefined ? { worldId: store.worldId } : {}), ...(Object.keys(claim.requiredProviderOperations ?? {}).length ? { providerCoverage: checkedCoverage } : {}), planDigest: this.plan.digest, capsuleDigest: capsule?.digest ?? null, impactDigest: impactGraph?.digest ?? null }
    this.journal.append('claim.verdict', verdict)
    return verdict
  }
  get verdicts() { return this.journal.entries.filter(item => item.type === 'claim.verdict').map(item => item.data) }
  close() { this.journal.close() }
}

export class ImpactGraph {
  constructor({ path, nodes = [], edges = [], journalMaxBytes, physicalFence }) {
    this.journal = new AdmissionJournal(path,{maxBytes:journalMaxBytes,exhaustOnFull:true,physicalFence})
    try {
    const initial = { nodes: [...new Set(nodes.map(requireId))].sort(), edges: edges.map(edge => ({ from: requireId(edge.from), to: requireId(edge.to) })).sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))) }
    for (const edge of initial.edges) if (!initial.nodes.includes(edge.from) || !initial.nodes.includes(edge.to)) { this.journal.close(); throw new Error('Impact edge references an unknown node') }
    if (!this.journal.entries.length) this.journal.append('impact.open', initial)
    else if (this.journal.entries[0].type !== 'impact.open' || canonicalJson(initial) !== canonicalJson(this.journal.entries[0].data)) { this.journal.close(); throw new Error('Impact graph declaration changed') }
    }catch(error){this.journal.close();throw error}
  }
  get edges() {
    const edges = this.journal.entries[0].data.edges
    for (const event of this.journal.entries) if (event.type === 'impact.edge') edges.push({ from: event.data.from, to: event.data.to })
    return edges
  }
  get digest() { return contentDigest({ nodes: this.journal.entries[0].data.nodes, edges: this.edges.sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))) }) }
  closure(roots) {
    const allNodes = new Set([...this.journal.entries[0].data.nodes, ...this.edges.flatMap(edge => [edge.from, edge.to])])
    for (const root of roots) if (!allNodes.has(root)) throw new Error(`Unknown impact root ${root}`)
    const nodes = new Set(roots); const queue = [...roots]
    while (queue.length) { const node = queue.shift(); for (const edge of this.edges) if (edge.from === node && !nodes.has(edge.to)) { nodes.add(edge.to); queue.push(edge.to) } }
    return [...nodes].sort()
  }
  observe({ from, to, evidenceDigest }) {
    if(this.journal.exhausted)throw Object.assign(new Error('Impact journal is incomplete'),{code:'JOURNAL_INCOMPLETE'})
    requireId(from); requireId(to); requireDigest(evidenceDigest)
    if (this.edges.some(edge => edge.from === from && edge.to === to)) return { expanded: false, invalidatedClaims: [] }
    const invalidatedClaims = []
    for (const event of this.journal.entries) if (event.type === 'impact.proof' && event.data.nodes.includes(from)) invalidatedClaims.push(event.data.claimId)
    this.journal.append('impact.edge', { from, to, evidenceDigest, invalidatedClaims: [...new Set(invalidatedClaims)] })
    return { expanded: true, invalidatedClaims: [...new Set(invalidatedClaims)] }
  }
  recordProof({ claimId, roots, evidenceDigest, coveredEdges }) {
    requireId(claimId); requireDigest(evidenceDigest)
    if (!Array.isArray(roots) || !roots.length || !Array.isArray(coveredEdges)) throw new Error('Impact proof needs roots and explicit covered edges')
    const nodes = this.closure(roots)
    const missing = this.edges.filter(edge => nodes.includes(edge.from) && !coveredEdges.some(covered => covered.from === edge.from && covered.to === edge.to))
    if (missing.length) throw new Error(`Impact proof omits ${missing.length} required edges`)
    this.journal.append('impact.proof', { claimId, roots, nodes, evidenceDigest, graphDigest: this.digest })
  }
  invalidate(){this.journal.invalidate()}
  proofStatus(claimId) {
    if(this.journal.exhausted)return 'invalidated'
    let status = 'missing'
    for (const event of this.journal.entries) {
      if (event.type === 'impact.proof' && event.data.claimId === claimId) status = 'current'
      if (event.type === 'impact.edge' && event.data.invalidatedClaims.includes(claimId)) status = 'invalidated'
    }
    return status
  }
  close() { this.journal.close() }
}

const bindingKeys = ['artifactDigest', 'schemaDigest', 'recipeDigest', 'policyDigest', 'boundaryDigest', 'checkpointDigest']
const checkBindings = bindings => { if (!bindings || bindingKeys.some(key => !validDigest(bindings[key]))) throw new Error('Certificate requires every artifact/schema/recipe/policy/boundary/checkpoint binding'); return jsonValue(bindings) }
export class PristineAuthority {
  constructor({ privateKey, publicKey, now = Date.now }) {
    this.privateKey = privateKey ? (privateKey.type === 'private' ? privateKey : createPrivateKey(privateKey)) : null
    this.publicKey = publicKey ? (publicKey.type === 'public' ? publicKey : createPublicKey(publicKey)) : createPublicKey(this.privateKey)
    if (this.publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Pristine certificates require Ed25519 keys')
    this.keyId = hashBytes(this.publicKey.export({ type: 'spki', format: 'der' })); this.now = now
  }
  async issue({ worldId, bindings, checkpoint, domains, ledger, ttlMs = 60_000 }) {
    requireId(worldId); checkBindings(bindings)
    if (!this.privateKey) throw new Error('Signing key unavailable')
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 86_400_000) throw new Error('Certificate lifetime must be 1ms..24h')
    if (!ledger || ledger.worldId !== worldId || !ledger.pristine) throw new Error('Mutation ledger is not pristine for this world')
    if (checkpoint.worldId !== worldId || checkpoint.digest !== bindings.checkpointDigest || !Object.keys(checkpoint.domains).length) throw new Error('Checkpoint binding mismatch or empty state inventory')
    const ledgerHead = ledger.journal.head
    const result = await verifyCheckpoint(checkpoint, domains)
    if (!ledger.pristine || ledger.journal.head !== ledgerHead) throw new Error('Mutation ledger changed during pristine verification')
    if (!result.pristine) throw new Error('Pristine state verification failed')
    const body = { kind: 'PristineCertificate', version: 1, id: randomUUID(), keyId: this.keyId, worldId, bindings: jsonValue(bindings), ledgerHead, issuedAt: this.now(), expiresAt: this.now() + ttlMs }
    return { ...body, signature: sign(null, Buffer.from(canonicalJson(body)), this.privateKey).toString('base64') }
  }
  verify(certificate, { worldId, bindings, ledgerHead } = {}) {
    try {
      const { signature, ...body } = certificate
      checkBindings(body.bindings)
      if (body.kind !== 'PristineCertificate' || body.version !== 1 || body.keyId !== this.keyId || body.worldId !== worldId || canonicalJson(body.bindings) !== canonicalJson(checkBindings(bindings)) || body.ledgerHead !== ledgerHead || !validDigest(ledgerHead)) return false
      if (!Number.isSafeInteger(body.issuedAt) || !Number.isSafeInteger(body.expiresAt) || body.expiresAt <= this.now() || body.issuedAt > this.now() || body.expiresAt <= body.issuedAt || body.expiresAt - body.issuedAt > 86_400_000) return false
      return verify(null, Buffer.from(canonicalJson(body)), this.publicKey, Buffer.from(signature, 'base64'))
    } catch { return false }
  }
}

/** Pool admission and checkout both verify live state; checkout durably consumes a certificate. */
export class CertifiedPool {
  #registrations = new Map(); #busy = new Set()
  constructor({ path, authority }) { this.journal = new DurableJournal(path); this.authority = authority }
  async admit({ certificate, checkpoint, domains, ledger }) {
    const worldId = certificate.worldId
    if (this.#busy.has(worldId)) throw new Error('World pool operation is already running')
    this.#busy.add(worldId)
    try {
      if (this.journal.entries.some(event => event.type === 'pool.consumed' && event.data.certificateId === certificate.id)) throw new Error('Certificate has already been consumed')
      if (this.#outstandingLease(worldId)) throw new Error('World already has an outstanding pool lease')
      if (!this.authority.verify(certificate, { worldId, bindings: certificate.bindings, ledgerHead: ledger.journal.head }) || !ledger.pristine || ledger.worldId !== worldId || checkpoint.worldId !== worldId || checkpoint.digest !== certificate.bindings.checkpointDigest) throw new Error('Pool certificate does not match world state')
      if (!(await verifyCheckpoint(checkpoint, domains)).pristine || !ledger.pristine || ledger.journal.head !== certificate.ledgerHead || !this.authority.verify(certificate, { worldId, bindings: certificate.bindings, ledgerHead: ledger.journal.head })) throw new Error('Pool admission failed live pristine verification')
      this.journal.append('pool.admitted', { worldId, certificateId: certificate.id, certificate })
      this.#registrations.set(worldId, { certificate: jsonValue(certificate), checkpoint: jsonValue(checkpoint), domains, ledger })
      return { admitted: true, worldId }
    } finally { this.#busy.delete(worldId) }
  }
  async lease({ worldId, bindings }) {
    if (this.#busy.has(worldId)) throw new Error('World pool operation is already running')
    this.#busy.add(worldId)
    try {
      const entry = this.#registrations.get(worldId)
      if (!entry) throw new Error('World unavailable; restart requires live re-admission')
      if (!entry.ledger.pristine || !this.authority.verify(entry.certificate, { worldId, bindings, ledgerHead: entry.ledger.journal.head }) || !(await verifyCheckpoint(entry.checkpoint, entry.domains)).pristine || !entry.ledger.pristine || entry.ledger.journal.head !== entry.certificate.ledgerHead || !this.authority.verify(entry.certificate, { worldId, bindings, ledgerHead: entry.ledger.journal.head })) {
        this.#registrations.delete(worldId)
        this.journal.append('pool.rejected', { worldId, certificateId: entry.certificate.id })
        throw new Error('Pool checkout pristine verification failed')
      }
      const leaseId = randomUUID()
      this.journal.append('pool.consumed', { worldId, leaseId, certificateId: entry.certificate.id })
      this.#registrations.delete(worldId)
      return { worldId, leaseId, certificate: entry.certificate }
    } finally { this.#busy.delete(worldId) }
  }
  #outstandingLease(worldId) {
    let lease = null
    for (const event of this.journal.entries) {
      if (event.data.worldId !== worldId) continue
      if (event.type === 'pool.consumed') lease = event.data
      if (event.type === 'pool.released') lease = null
    }
    return lease
  }
  async release({ worldId, leaseId, certificate, checkpoint, domains, ledger }) {
    if (this.#busy.has(worldId)) throw new Error('World pool operation is already running')
    this.#busy.add(worldId)
    try {
      const lease = this.#outstandingLease(worldId)
      if (!lease || lease.leaseId !== leaseId) throw new Error('Outstanding lease identity mismatch')
      if (this.journal.entries.some(event => event.type === 'pool.consumed' && event.data.certificateId === certificate.id)) throw new Error('Return requires a fresh certificate')
      if (!this.authority.verify(certificate, { worldId, bindings: certificate.bindings, ledgerHead: ledger.journal.head }) || !ledger.pristine || ledger.worldId !== worldId || checkpoint.worldId !== worldId || checkpoint.digest !== certificate.bindings.checkpointDigest || !(await verifyCheckpoint(checkpoint, domains)).pristine || !ledger.pristine || ledger.journal.head !== certificate.ledgerHead || !this.authority.verify(certificate, { worldId, bindings: certificate.bindings, ledgerHead: ledger.journal.head })) throw new Error('Returned world is not pristine')
      this.journal.append('pool.released', { worldId, leaseId, certificateId: certificate.id })
      this.#registrations.set(worldId, { certificate: jsonValue(certificate), checkpoint: jsonValue(checkpoint), domains, ledger })
      return { admitted: true, worldId }
    } finally { this.#busy.delete(worldId) }
  }
  close() { this.journal.close() }
}
