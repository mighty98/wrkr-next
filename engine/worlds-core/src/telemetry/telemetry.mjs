import {AdmissionJournal} from '@thewrkr/worlds-store/core/admission-journal'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { EvidenceStore, ImpactGraph } from '@thewrkr/worlds-core/evidence/evidence'
import { DurableJournal } from '@thewrkr/worlds-core/state/state'
import { canonicalJson } from '@thewrkr/worlds-core/core/kernel'
import { authorized, body, closeServer, json, listen, secret, server } from '@thewrkr/worlds-boundary/core/boundary-store'

const identifier = (value, label = 'identifier') => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]{0,127}$/.test(value)) throw new Error(`Invalid ${label}`)
  return value
}
const hexId = (value, length, label) => {
  if (typeof value !== 'string' || !new RegExp(`^[a-fA-F0-9]{${length}}$`).test(value) || /^0+$/.test(value)) throw new Error(`Invalid ${label}`)
  return value.toLowerCase()
}
const bounded = (value, min, max, label) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${label}`)
  return value
}
export function parseTraceparent(value) {
  if (typeof value !== 'string' || !/^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/.test(value)) throw new Error('Expected W3C version 00 traceparent')
  const [, traceId, parentId, flags] = value.split('-')
  return { traceId: hexId(traceId, 32, 'trace ID'), parentId: hexId(parentId, 16, 'parent ID'), sampled: Boolean(parseInt(flags, 16) & 1) }
}
function attributes(items = [], maxAttributes = 128) {
  if (!Array.isArray(items) || items.length > maxAttributes) throw new Error('Attribute limit exceeded')
  const result = new Map()
  for (const item of items) {
    if (!item || typeof item.key !== 'string' || item.key.length > 256 || result.has(item.key)) throw new Error('Invalid or duplicate attribute key')
    result.set(item.key, item.value?.stringValue)
  }
  return result
}
function requiredString(attrs, key) {
  const value = attrs.get(key)
  if (typeof value !== 'string' || !value.length || value.length > 256) throw new Error(`Missing or invalid ${key}`)
  return value
}
function mapping(input, nodes, label) {
  if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).length > 4096) throw new Error(`Invalid ${label} mapping`)
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (!key.length || key.length > 256 || /[\x00-\x20\x7f]/.test(key) || !nodes.includes(value)) throw new Error(`Invalid ${label} mapping`)
    return [key, value]
  }))
}
const lookup = (map, value) => Object.hasOwn(map, value) ? map[value] : null

/** Deliberate OTLP/HTTP JSON subset. Raw span names, events, links and attribute values are never persisted. */
export function parseOtlpJson(packet, { services, peers = {}, destinations = {}, maxSpans = 512, maxAttributes = 128 }) {
  if (!Array.isArray(packet?.resourceSpans) || !packet.resourceSpans.length || packet.resourceSpans.length > maxSpans) throw new Error('Expected bounded resourceSpans')
  const spans = [], seen = new Set()
  for (const resource of packet.resourceSpans) {
    const attrs = attributes(resource.resource?.attributes, maxAttributes)
    const from = lookup(services, requiredString(attrs, 'service.name'))
    if (!from) throw new Error('Unmapped service.name')
    if (!Array.isArray(resource.scopeSpans) || resource.scopeSpans.length > maxSpans) throw new Error('Expected bounded scopeSpans')
    for (const scope of resource.scopeSpans) {
      if (!Array.isArray(scope.spans) || scope.spans.length > maxSpans) throw new Error('Expected bounded spans')
      for (const span of scope.spans) {
        if (spans.length >= maxSpans) throw new Error('Span limit exceeded')
        const traceId = hexId(span.traceId, 32, 'trace ID'), spanId = hexId(span.spanId, 16, 'span ID')
        if (seen.has(`${traceId}:${spanId}`)) throw new Error('Duplicate span identity')
        seen.add(`${traceId}:${spanId}`)
        if (span.parentSpanId && !/^0{16}$/.test(span.parentSpanId)) hexId(span.parentSpanId, 16, 'parent span ID')
        if (!Number.isInteger(span.kind) || span.kind < 0 || span.kind > 5) throw new Error('Expected numeric OTLP span kind')
        const local = attributes(span.attributes, maxAttributes)
        const correlation = key => {
          if (attrs.has(key) && local.has(key) && attrs.get(key) !== local.get(key)) throw new Error('Conflicting correlation attributes')
          return local.has(key) ? local : attrs
        }
        const worldId = identifier(requiredString(correlation('worlds.world_id'), 'worlds.world_id'), 'world ID')
        const tenantId = identifier(requiredString(correlation('worlds.tenant_id'), 'worlds.tenant_id'), 'tenant ID')
        const actorAttrs = correlation('worlds.actor_id'), actorId = actorAttrs.has('worlds.actor_id') ? identifier(requiredString(actorAttrs, 'worlds.actor_id'), 'actor ID') : null
        const edges = []
        // CLIENT/PRODUCER/CONSUMER spans establish an observed dependency, not delivery success.
        if ([3, 4, 5].includes(span.kind)) for (const [key, map] of [['peer.service', services], ['server.address', peers], ['messaging.destination.name', destinations]]) {
          if (!local.has(key)) continue
          const target = lookup(map, requiredString(local, key))
          if (!target) throw new Error('Unmapped span destination')
          if (target !== from && !edges.some(edge => edge.to === target)) edges.push({ from, to: target })
        }
        spans.push({ traceId, spanId, from, kind: span.kind, worldId, tenantId, actorId, edges })
      }
    }
  }
  if (!spans.length) throw new Error('Trace request has no spans')
  return spans
}

export class TelemetryReceiver {
  constructor({ directory, worldId, runId, planDigest, nodes, edges = [], claimIds, services, peers = {}, destinations = {}, evidenceStore, impactGraph,
    journalMaxBytes, physicalFence, maxBodyBytes = 1048576, maxSpans = 512, maxAttributes = 128, maxTraces = 10000, maxArtifacts = 10000, now = Date.now, dataToken = secret() }) {
    this.worldId = identifier(worldId, 'world ID'); this.now = now
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 4096 || !Array.isArray(claimIds) || !claimIds.length || claimIds.length > 4096) throw new Error('Bounded graph nodes and claims required')
    nodes = [...new Set(nodes.map(value => identifier(value)))].sort(); this.claimIds = [...new Set(claimIds.map(value => identifier(value)))].sort()
    this.parser = { services: mapping(services, nodes, 'service'), peers: mapping(peers, nodes, 'peer'), destinations: mapping(destinations, nodes, 'destination'), maxSpans: bounded(maxSpans, 1, 4096, 'span limit'), maxAttributes: bounded(maxAttributes, 1, 512, 'attribute limit') }
    this.maxBodyBytes = bounded(maxBodyBytes, 1024, 16777216, 'body limit'); this.maxTraces = bounded(maxTraces, 1, 100000, 'trace limit'); this.maxArtifacts = bounded(maxArtifacts, 1, 100000, 'artifact limit')
    if (typeof dataToken !== 'string' || dataToken.length < 32 || dataToken.length > 256) throw new Error('Invalid data token')
    this.dataToken = dataToken; this.adminToken = secret()
    this.directory = join(directory, `telemetry-${createHash('sha256').update(worldId).digest('hex')}`)
    this.ownsEvidence = !evidenceStore; this.ownsGraph = !impactGraph
    try {
      this.journal = new AdmissionJournal(join(this.directory, 'receiver.jsonl'),{maxBytes:journalMaxBytes,exhaustOnFull:true,physicalFence})
      const identity = { worldId, runId, planDigest, nodes, edges, claimIds: this.claimIds, parser: this.parser }
      if (!this.journal.entries.length) this.journal.append('telemetry.open', identity)
      else if (canonicalJson(this.journal.entries[0].data) !== canonicalJson(identity)) throw new Error('Telemetry receiver identity or policy mismatch')
      this.evidence = evidenceStore ?? new EvidenceStore({ directory: join(this.directory, 'evidence'), runId, planDigest })
      if (this.evidence.runId !== runId || this.evidence.planDigest !== planDigest) throw new Error('Telemetry evidence identity mismatch')
      this.graph = impactGraph ?? new ImpactGraph({ path: join(this.directory, 'impact.jsonl'), nodes, edges, journalMaxBytes, physicalFence })
      this.recover()
    } catch (error) { this.closeStores(); throw error }
  }
  markIncomplete(){
    this.incomplete=true;let failure;
    for(const journal of [this.journal,this.graph?.journal])try{journal?.invalidate()}catch(error){failure??=error}
    if(failure)throw failure;
  }
  storageGuard(fn){
    if(this.incomplete||this.journal.exhausted||this.graph.journal.exhausted){this.markIncomplete();throw Object.assign(new Error('Telemetry observation storage is incomplete'),{code:'JOURNAL_INCOMPLETE'})}
    try{return fn()}catch(error){if(['JOURNAL_STORAGE_FULL','JOURNAL_INCOMPLETE'].includes(error.code)){try{this.markIncomplete()}catch(markerError){error.markerError=markerError.message}}throw error}
  }
  get registrations() { return this.journal.entries.filter(entry => entry.type === 'trace.register').map(entry => entry.data) }
  registerTrace({ traceId, traceparent, caseId, claimIds, tenantId, actorId = null, ttlMs = 300000 }) {
    if (traceparent && traceId && parseTraceparent(traceparent).traceId !== hexId(traceId, 32, 'trace ID')) throw new Error('Conflicting trace ID and traceparent')
    traceId = traceparent ? parseTraceparent(traceparent).traceId : hexId(traceId, 32, 'trace ID')
    identifier(caseId, 'case ID'); identifier(tenantId, 'tenant ID'); if (actorId !== null) identifier(actorId, 'actor ID')
    if (!Array.isArray(claimIds) || !claimIds.length || claimIds.some(id => !this.claimIds.includes(id))) throw new Error('Unknown trace claim')
    if (this.evidence.cases.find(item => item.id === caseId)?.status !== 'running') throw new Error('Trace requires a running evidence case')
    if (this.registrations.some(item => item.traceId === traceId)) throw new Error('Trace already registered')
    if (this.registrations.length >= this.maxTraces) throw new Error('Trace registration limit exceeded')
    const registration = { traceId, worldId: this.worldId, caseId, claimIds: [...new Set(claimIds)].sort(), tenantId, actorId, expiresAt: this.now() + bounded(ttlMs, 1, 86400000, 'trace TTL') }
    this.storageGuard(()=>this.journal.append('trace.register', registration)); return registration
  }
  apply(artifact) {
    if (!this.evidence.verifyArtifact(artifact.id)) throw new Error('Telemetry evidence is corrupt')
    const receipt = JSON.parse(this.evidence.readArtifact(artifact.id))
    return this.storageGuard(()=>{
    const invalidatedClaims = new Set(), observedEdges = []
    for (const span of receipt.spans) for (const edge of span.edges) {
      const result = this.graph.observe({ ...edge, evidenceDigest: artifact.digest })
      if (result.expanded) observedEdges.push(edge)
      result.invalidatedClaims.forEach(claim => invalidatedClaims.add(claim))
    }
    if (!this.journal.entries.some(entry => entry.type === 'trace.applied' && entry.data.artifactId === artifact.id)) this.journal.append('trace.applied', { artifactId: artifact.id, evidenceDigest: artifact.digest, observedEdges, invalidatedClaims: [...invalidatedClaims] })
    return { artifactId: artifact.id, evidenceDigest: artifact.digest, observedEdges, invalidatedClaims: [...invalidatedClaims] }
    })
  }
  recover() {
    if(this.journal.exhausted||this.graph.journal.exhausted){this.markIncomplete();return}
    // Evidence is written first. Replay closes a crash gap before one or more graph observations.
    for (const artifact of this.evidence.artifacts) if (artifact.kind === 'runtime-trace' && artifact.metadata.worldId === this.worldId) this.apply(artifact)
  }
  ingest(packet) {
    this.storageGuard(()=>{});
    const spans = parseOtlpJson(packet, this.parser), groups = new Map()
    for (const span of spans) {
      const registration = this.registrations.find(item => item.traceId === span.traceId)
      if (!registration || registration.expiresAt <= this.now()) throw new Error('Missing or expired trace correlation')
      if (span.worldId !== this.worldId || span.tenantId !== registration.tenantId || span.actorId !== registration.actorId) throw new Error('Trace correlation scope mismatch')
      if (this.evidence.cases.find(item => item.id === registration.caseId)?.status !== 'running') throw new Error('Trace case is no longer running')
      if (!groups.has(span.traceId)) groups.set(span.traceId, { registration, spans: [] })
      groups.get(span.traceId).spans.push(span)
    }
    if (this.evidence.artifacts.length + groups.size > this.maxArtifacts) throw new Error('Trace evidence limit exceeded')
    const receipts = []
    for (const group of groups.values()) {
      const { registration } = group
      const artifact = this.evidence.addArtifact({ kind: 'runtime-trace', bytes: canonicalJson({ version: 1, worldId: this.worldId, spans: group.spans }), metadata: { worldId: this.worldId, traceId: registration.traceId, caseId: registration.caseId, claimIds: registration.claimIds } })
      receipts.push(this.apply(artifact))
    }
    return receipts
  }
  status() { if(this.journal.exhausted||this.graph.journal.exhausted)this.markIncomplete();return { incomplete:!!this.incomplete,journalStorage:{receiver:this.journal.status(),impact:this.graph.journal.status()},worldId: this.worldId, runId: this.evidence.runId, graphDigest: this.graph.digest, edges: this.graph.edges, proofs: Object.fromEntries(this.claimIds.map(id => [id, this.graph.proofStatus(id)])), receipts: this.journal.entries.filter(entry => entry.type === 'trace.applied').map(entry => entry.data) } }
  async start({ dataHost = '127.0.0.1', httpPort = 0, adminPort = 0 } = {}) {
    if (this.dataServer) throw new Error('Telemetry receiver already started')
    this.dataServer = server(async (request, response) => {
      if (!authorized(request, this.dataToken)) return json(response, 401, { error: 'Unauthorized' })
      if (request.method !== 'POST' || request.url !== '/v1/traces') return json(response, 404, { error: 'Unknown data route' })
      if (request.headers.origin || request.headers['content-encoding'] || request.headers['content-type']?.split(';')[0].trim() !== 'application/json') return json(response, 415, { error: 'Only uncompressed OTLP/HTTP JSON is supported' })
      this.ingest(JSON.parse(await body(request, this.maxBodyBytes))); json(response, 200, {})
    })
    this.adminServer = server(async (request, response) => {
      if (!authorized(request, this.adminToken) || request.headers.origin) return json(response, 401, { error: 'Unauthorized' })
      if (request.method === 'GET' && request.url === '/status') return json(response, 200, this.status())
      if (request.method === 'POST' && request.url === '/cases') {
        const { caseId } = JSON.parse(await body(request, 16384)); identifier(caseId, 'case ID')
        if (this.evidence.cases.length >= this.maxTraces) throw new Error('Case limit exceeded')
        this.evidence.startCase(caseId); return json(response, 201, { caseId })
      }
      if (request.method === 'POST' && request.url === '/traces') return json(response, 201, this.registerTrace(JSON.parse(await body(request, 16384))))
      return json(response, 404, { error: 'Unknown control route' })
    })
    try { this.endpoints = { http: await listen(this.dataServer, dataHost, httpPort), admin: await listen(this.adminServer, '127.0.0.1', adminPort), dataToken: this.dataToken, adminToken: this.adminToken }; return this.endpoints }
    catch (error) { await this.stop(); throw error }
  }
  closeStores() { this.journal?.close(); if (this.ownsEvidence) this.evidence?.close(); if (this.ownsGraph) this.graph?.close() }
  async stop() { await closeServer(this.dataServer); await closeServer(this.adminServer); this.closeStores() }
}
