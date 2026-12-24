import { syncDirectory } from '@thewrkr/worlds-core/core/host-platform';
import {JsonRecordPool} from '@thewrkr/worlds-store/core/json-record-pool';
import {CatalogueReceiptPool} from '@thewrkr/worlds-store/core/catalogue-receipt-pool';
import {ProviderStatePool} from '@thewrkr/worlds-boundary/provider/provider-state-pool';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, openSync, writeFileSync, closeSync, fsyncSync, linkSync, unlinkSync, rmSync, fstatSync, lstatSync, readdirSync, constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { importOpenApi } from '@thewrkr/worlds-boundary/core/openapi-import';
import { compileProviderContract, verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract';
import { ProviderWorld } from '@thewrkr/worlds-boundary/provider/provider-contract';
import { atomicWrite } from '@thewrkr/worlds-store/core/persistence';

const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const hash = value => 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex');
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const secretRef = /^pwsecret:v1:[a-f0-9-]{36}$/;
export const EMULATOR_CATALOG_LIMITS = Object.freeze({ maxBytes: 16777216, maxNodes: 200000, maxDepth: 48, maxChecks: 128, responseBytes: 1048576, requestTimeoutMs: 5000 });

// Validate descriptors before serialization: supplied generators may return JSON, never executable objects.
function jsonCopy(value) {
  let nodes = 0, bytes = 0;
  function walk(v, depth) {
    if (++nodes > EMULATOR_CATALOG_LIMITS.maxNodes || depth > EMULATOR_CATALOG_LIMITS.maxDepth) throw new Error('Catalogue JSON bound exceeded');
    if (typeof v === 'string') { bytes += Buffer.byteLength(v); if (bytes > EMULATOR_CATALOG_LIMITS.maxBytes) throw new Error('Catalogue byte bound exceeded'); return; }
    if (v === null || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return;
    if (!v || typeof v !== 'object' || Object.getOwnPropertySymbols(v).length) throw new Error('Catalogue requires plain JSON');
    const array = Array.isArray(v);
    if (Object.getPrototypeOf(v) !== (array ? Array.prototype : Object.prototype)) throw new Error('Catalogue requires plain JSON');
    const descriptors = Object.getOwnPropertyDescriptors(v);
    if (array && Object.keys(descriptors).length !== v.length + 1) throw new Error('Catalogue requires dense JSON arrays');
    for (const [key, d] of Object.entries(descriptors)) {
      if (array && key === 'length') continue;
      if (!d.enumerable || !Object.hasOwn(d, 'value') || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsafe catalogue JSON property');
      if (array && !/^(0|[1-9][0-9]*)$/.test(key)) throw new Error('Extended catalogue array');
      bytes += Buffer.byteLength(key); walk(d.value, depth + 1);
    }
  }
  walk(value, 0);
  const text = canonical(value);
  if (Buffer.byteLength(text) > EMULATOR_CATALOG_LIMITS.maxBytes) throw new Error('Catalogue byte bound exceeded');
  return JSON.parse(text);
}
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new Error('Unknown catalogue field');
}
function compile(source) {
  fields(source, ['kind', 'input']);
  if (source.kind === 'openapi') return importOpenApi(source.input);
  if (source.kind === 'provider-contract') {
    const contract = compileProviderContract(source.input);
    return { runnable: true, gaps: [], contract, fidelity: contract.fidelity, provenance: { kind: 'declared-provider-contract', inputDigest: hash(source.input) } };
  }
  throw new Error('Unsupported service model source');
}
function validateChecks(checks, contract) {
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > EMULATOR_CATALOG_LIMITS.maxChecks) throw new Error('Catalogue validation checks required or bound exceeded');
  const ids = new Set();
  for (const check of checks) {
    fields(check, ['id', 'providerId', 'method', 'path', 'headers', 'body', 'expect']);
    if (typeof check.id !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(check.id) || ids.has(check.id)) throw new Error('Invalid or duplicate check id');
    ids.add(check.id);
    if (!contract.providers.some(p => p.id === check.providerId)) throw new Error('Unknown validation provider');
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(check.method)) throw new Error('Unsupported check method');
    // Only literal paths on the newly allocated loopback origin; never follow server redirects.
    if (typeof check.path !== 'string' || !/^\/[A-Za-z0-9_./~%?=&+-]*$/.test(check.path) || check.path.startsWith('//') || check.path.includes('..')) throw new Error('Invalid validation path');
    if (check.method === 'GET' && Object.hasOwn(check, 'body')) throw new Error('GET validation body unsupported');
    if (check.headers !== undefined) fields(check.headers, Object.keys(check.headers));
    for (const [key, value] of Object.entries(check.headers ?? {})) {
      if (!/^[a-z0-9-]+$/.test(key) || ['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'proxy-authorization'].includes(key)) throw new Error('Invalid validation header');
      if (typeof value === 'string') {
        if (/[\r\n]/.test(value) || ['authorization', 'cookie', 'x-api-key'].includes(key)) throw new Error('Credential headers require scoped secret references');
      } else {
        fields(value, ['secretRef', 'prefix']);
        if (!secretRef.test(value.secretRef) || value.prefix !== undefined && (typeof value.prefix !== 'string' || /[\r\n]/.test(value.prefix))) throw new Error('Invalid validation secret reference');
      }
    }
    fields(check.expect, ['status', 'body', 'entities']);
    if (!Number.isInteger(check.expect.status) || check.expect.status < 200 || check.expect.status > 599) throw new Error('Expected validation status required');
    if (!Object.hasOwn(check.expect, 'body') && !Object.hasOwn(check.expect, 'entities')) throw new Error('Expected response body or independent state required');
  }
  if (contract.fidelity === 'stateful-simulator' && !checks.some(c => Object.hasOwn(c.expect, 'entities'))) throw new Error('Stateful model requires independent entity checks');
}

// Package boundaries mean these files no longer share a directory. Resolve the
// actual module locations instead of relying on the old flat src/ layout.
const engineFiles = Object.freeze({
  'emulator-catalog.mjs': import.meta.url,
  'openapi-import.mjs': import.meta.resolve('@thewrkr/worlds-boundary/core/openapi-import'),
  'provider-contract.mjs': import.meta.resolve('@thewrkr/worlds-boundary/provider/provider-contract'),
  'provider-contract-compiler.mjs': import.meta.resolve('@thewrkr/worlds-contracts/provider-contract'),
  'boundary-store.mjs': import.meta.resolve('@thewrkr/worlds-boundary/core/boundary-store'),
  'persistence.mjs': import.meta.resolve('@thewrkr/worlds-store/core/persistence'),
});
const engine = freeze({ node: process.version, platform: process.platform, arch: process.arch,
  files: Object.fromEntries(Object.entries(engineFiles).map(([file, url]) => [file, 'sha256:' + createHash('sha256').update(readFileSync(new URL(url))).digest('hex')])) });
const engineDigest = hash(engine);

function readJSON(file) {
  let fd;
  try {
    if (!lstatSync(file).isFile()) throw new Error('Catalogue file must be a regular file');
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > EMULATOR_CATALOG_LIMITS.maxBytes) throw new Error('Invalid catalogue file or size');
    return jsonCopy(JSON.parse(readFileSync(fd, 'utf8')));
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  finally { if (fd !== undefined) closeSync(fd); }
}
// Hard-link admission publishes a fully fsynced file without replacing a concurrent winner.
function publish(directory, name, value) {
  const temporary = join(directory, '.' + randomUUID() + '.tmp'), destination = join(directory, name);
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, canonical(value)); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(temporary, destination); syncDirectory(directory); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  finally { unlinkSync(temporary); syncDirectory(directory); }
}
function digestName(id) { if (typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error('Invalid model identity'); return id.slice(7) + '.json'; }
function boundedResolver(resolveSecret) {
  return async reference => {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => resolveSecret?.(reference)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Credential resolution timeout')), EMULATOR_CATALOG_LIMITS.requestTimeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  };
}

/** Private, local catalogue. Admission verifies supplied checks, not real-provider equivalence. */
export class EmulatorCatalog {
  constructor({ directory, recordStoragePolicy, receiptStoragePolicy, providerStateStoragePolicy, physicalFence }) {
    this.directory = resolve(directory);
    if (physicalFence !== undefined && typeof physicalFence.withAdmission !== 'function') throw new Error('Invalid physical directory fence');
    this.physicalFence = physicalFence;
    for (const subdir of ['', 'models', 'definitions', 'attempts', 'instances']) mkdirSync(join(this.directory, subdir), { recursive: true, mode: 0o700 });
    if(recordStoragePolicy!==undefined||JsonRecordPool.configured(this.directory))this.recordPool=new JsonRecordPool({...recordStoragePolicy,recordMaxBytes:EMULATOR_CATALOG_LIMITS.maxBytes,directory:this.directory});
    if(receiptStoragePolicy!==undefined||CatalogueReceiptPool.configured(this.directory))this.receiptPool=new CatalogueReceiptPool({...receiptStoragePolicy,directory:this.directory});
    if (providerStateStoragePolicy !== undefined) {
      this.providerStateStoragePolicy = { ...providerStateStoragePolicy, directory: join(this.directory, 'provider-state-pool') };
      this.providerStatePool = new ProviderStatePool(this.providerStateStoragePolicy);
      this.providerStateRecovery = this.providerStatePool.recoverPending({ statePath: worldId => join(this.directory, 'instances', worldId, 'state', 'providers-' + createHash('sha256').update(worldId).digest('hex') + '.json') });
    }
  }
  #saveIntent(file, value, writer) {
    const publish = () => atomicWrite(file, value);
    if (!this.physicalFence) return publish();
    // atomicWrite temporarily holds the replacement and prior file. Directory
    // allocation precedes this persisted intent and remains separately scoped.
    const existing = (() => { try { return lstatSync(file).size; } catch (error) { if (error.code === 'ENOENT') return 0; throw error; } })();
    return this.physicalFence.withAdmission({ writer, maximumWriteBytes: Buffer.byteLength(canonical(value)) + existing }, publish).result;
  }
  identity() { return freeze({ engineDigest }); }
  /** Ids of the saved models; each is re-verified by get() before it is used. */
  modelIds() { return readdirSync(join(this.directory, 'models')).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort().map(name => 'sha256:' + name.slice(0, -5)); }
  describe(candidate) {
    const copy=jsonCopy(candidate);fields(copy,['source','checks']);
    const report=compile(copy.source);
    if(report.runnable)validateChecks(copy.checks,report.contract);
    return freeze({inputDigest:hash(copy),engineDigest,runnable:report.runnable,providerIds:report.contract?.providers.map(p=>p.id)??[],gaps:report.gaps??[]});
  }
  get(modelId) {
    const record = readJSON(join(this.directory, 'models', digestName(modelId)));
    if (!record) throw new Error('Saved model not found');
    if (hash(record) !== modelId) throw new Error('Saved model identity mismatch');
    if (record.kind !== 'ValidatedServiceModel' || record.version !== 1 || record.definition.engineDigest !== engineDigest) throw new Error('Saved model engine incompatible; revalidation required');
    const report = compile(record.definition.source);
    if (!report.runnable || report.contract.digest !== record.contract.digest || hash(report.provenance) !== hash(record.provenance)) throw new Error('Saved model provenance mismatch');
    verifyProviderPlan(record.contract); validateChecks(record.definition.checks, record.contract);
    const v = record.validation;
    if (!v.passed || !v.listenersClosed || !v.coverage.complete || v.coverage.unknownCount !== 0 || v.coverage.contractDigest !== record.contract.digest ||
      !isDeepStrictEqual(v.coverage.observedOperations, record.contract.selectedOperations.toSorted()) ||
      v.results.length !== record.definition.checks.length || v.results.some((r, i) => r.id !== record.definition.checks[i].id || !r.passed)) throw new Error('Saved model validation incomplete');
    return freeze({ modelId, ...record });
  }
  #existing(definitionId) {
    const index = readJSON(join(this.directory, 'definitions', digestName(definitionId)));
    if (!index) return null;
    const model = this.get(index.modelId);
    if (hash(model.definition) !== definitionId) throw new Error('Saved model definition index mismatch');
    return model;
  }
  #unindexedModel(definitionId) {
    for (const name of readdirSync(join(this.directory, 'models'))) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const model = this.get('sha256:' + name.slice(0, -5));
      if (hash(model.definition) === definitionId) return model;
    }
    return null;
  }
  async ensure(candidate, { resolveSecret } = {}) {
    const { source, checks } = jsonCopy(candidate); fields(candidate, ['source', 'checks']);
    const imported = compile(source);
    if (!imported.runnable) return freeze({ admitted: false, reused: false, gaps: imported.gaps, model: null });
    validateChecks(checks, imported.contract);
    const definition = { source, checks, engineDigest }, definitionId = hash(definition);
    const existing = this.#existing(definitionId);
    if (existing) return { admitted: true, reused: true, model: existing };
    // A resolver is per caller. Independent callers validate separately rather than sharing credential context.
    return this.#validateAndSave(definition, definitionId, imported, resolveSecret);
  }
  async #validateAndSave(definition, definitionId, imported, resolveSecret) {
    resolveSecret = boundedResolver(resolveSecret);
    const attemptId = randomUUID(), directory = join(this.directory, 'attempts', attemptId), intentFile = join(directory, 'intent.json');
    const intent = { kind: 'ServiceModelValidationAttempt', attemptId, definitionId, engineDigest, status: 'pending', startedAt: new Date().toISOString() };
    const modelReservation='models/'+hash({attemptId}).slice(7)+'.json',definitionReservation='definitions/'+digestName(definitionId);
    const unindexed = this.recordPool && this.#unindexedModel(definitionId);
    // A failed validation must retain its durable attempt receipt, but it has
    // not admitted either immutable model record. Keep the reservation list so
    // the failure path can release exactly those unpublished capacity claims.
    const recordReservations = unindexed
      ? [{name:definitionReservation,inputDigest:definitionId,immutable:true}]
      : [{name:modelReservation,inputDigest:definitionId,immutable:true},{name:definitionReservation,inputDigest:definitionId,immutable:true}];
    // Preflight is non-writing. It keeps a full receipt pool from causing a
    // model reservation, while a full model pool still produces no attempt.
    // The daemon serializes actual admission; reserve remains the durable
    // enforcement operation below.
    this.receiptPool?.canReserve('attempt',attemptId,definitionId);
    this.recordPool?.reserveMany(recordReservations);
    this.receiptPool?.reserve('attempt',attemptId,definitionId);
    const saveIntent = value => this.receiptPool ? this.receiptPool.write('attempt',attemptId,definitionId,value) : this.#saveIntent(intentFile, value, 'catalogue-attempt-intent');
    saveIntent(intent);
    let world, coverage, failure = null, listenersClosed = false;
    const results = [];
    try {
      world = new ProviderWorld({ directory: join(directory, 'state'), worldId: 'validate-' + attemptId, contract: imported.contract, resolveSecret });
      const endpoints = await world.start();
      for (const check of definition.checks) {
        saveIntent({ ...intent, activeCheck: check.id, completedChecks: results.length });
        const headers = {};
        for (const [key, value] of Object.entries(check.headers ?? {})) {
          if (typeof value === 'string') headers[key] = value;
          else {
            const secret = await resolveSecret?.(value.secretRef);
            if (typeof secret !== 'string' || !secret.length || /[\r\n]/.test(secret)) throw new Error('Validation credential unavailable');
            headers[key] = (value.prefix ?? '') + secret;
          }
        }
        const hasBody = Object.hasOwn(check, 'body');
        if (hasBody) headers['content-type'] = 'application/json';
        const response = await fetch(endpoints[check.providerId] + check.path, { method: check.method, headers, redirect: 'manual',
          ...(hasBody ? { body: JSON.stringify(check.body) } : {}), signal: AbortSignal.timeout(EMULATOR_CATALOG_LIMITS.requestTimeoutMs) });
        let bytes = 0, chunks = [];
        for await (const chunk of response.body ?? []) {
          bytes += chunk.length;
          if (bytes > EMULATOR_CATALOG_LIMITS.responseBytes) throw new Error('Validation response byte bound exceeded');
          chunks.push(chunk);
        }
        let actualBody; try { actualBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { actualBody = undefined; }
        const statusMatches = response.status === check.expect.status;
        const bodyMatches = !Object.hasOwn(check.expect, 'body') || isDeepStrictEqual(actualBody, check.expect.body);
        const stateMatches = !Object.hasOwn(check.expect, 'entities') || isDeepStrictEqual(world.inspect().entities, check.expect.entities);
        const result = { id: check.id, status: response.status, statusMatches, bodyMatches, stateMatches, passed: statusMatches && bodyMatches && stateMatches };
        results.push(result);
        saveIntent({ ...intent, status: 'validating', results });
        if (!result.passed) { failure = { code: 'check-failed', checkId: check.id }; break; }
      }
      world.quiesce(); coverage = world.coverage();
      if (!coverage.complete) failure ??= { code: 'operation-coverage-incomplete' };
    } catch (error) { failure = { code: 'validation-execution-failed', checkId: definition.checks[results.length]?.id ?? null, message: error.message }; }
    finally {
      if (world) { try { await world.close(); listenersClosed = true; } catch { failure = { code: 'validation-cleanup-failed' }; } }
    }
    // The model identity records its validated contract coverage, not the
    // attempt-local world and observation identities. Those identities vary
    // between equivalent concurrent validations and belong in the attempt.
    const modelCoverage = coverage && { contractDigest: coverage.contractDigest, observedOperations: coverage.observedOperations, unknownCount: coverage.unknownCount, complete: coverage.complete };
    const validation = { passed: !failure, results, coverage: modelCoverage ?? null, listenersClosed, failure,
      scope: 'Real loopback HTTP and independent entity readback against supplied checks; no external-provider parity claim' };
    const attemptValidation = { ...validation, coverage: coverage ?? null };
    saveIntent({ ...intent, status: failure ? 'rejected' : 'validated', finishedAt: new Date().toISOString(), validation: attemptValidation });
    if (failure) {
      // The completed rejected receipt is the durable provenance for this
      // attempt. Its model/index reservations never received bytes and must
      // not strand a full-record allowance or deny later unrelated services.
      for (const reservation of recordReservations) this.recordPool?.discardReservation(reservation.name, definitionId);
      return freeze({ admitted: false, reused: false, gaps: [failure], model: null, validation, attemptId });
    }
    const record = { kind: 'ValidatedServiceModel', version: 1, definition, engine, contract: imported.contract, provenance: imported.provenance, validation };
    if (Buffer.byteLength(canonical(record)) > EMULATOR_CATALOG_LIMITS.maxBytes) throw new Error('Validated model byte bound exceeded');
    const modelId = hash(record);
    let won;
    if (this.recordPool) {
      if (unindexed) {
        if (canonical(unindexed) !== canonical({ modelId, ...record })) throw new Error('Unindexed model validation mismatch');
        const modelName = 'models/' + digestName(modelId);
        this.recordPool.publishImmutable(modelName, definitionId, canonical(record));
        won = this.recordPool.publishImmutable(definitionReservation, definitionId, canonical({ modelId }));
        const model = this.#existing(definitionId);
        saveIntent({ ...intent, status: 'recovered-publication', finishedAt: new Date().toISOString(), modelId: model.modelId, validation: attemptValidation });
        return { admitted: true, reused: true, model, attemptId };
      }
      const modelName = 'models/' + digestName(modelId);
      try { this.recordPool.moveReservation(modelReservation, modelName, definitionId); }
      catch (error) {
        const existing = this.#existing(definitionId);
        if (existing) {
          this.recordPool.discardReservation(modelReservation, definitionId);
          saveIntent({ ...intent, status: 'reused', finishedAt: new Date().toISOString(), modelId: existing.modelId, validation: attemptValidation });
          return { admitted: true, reused: true, model: existing, attemptId };
        }
        // A crash may have sealed the content-addressed model before its
        // definition index. Revalidate the deterministic record, then finish
        // only that missing immutable binding; never mint another model.
        const recovered = this.get(modelId);
        if (canonical(recovered) !== canonical({ modelId, ...record })) throw error;
        this.recordPool.discardReservation(modelReservation, definitionId);
        won = this.recordPool.publishImmutable(definitionReservation, definitionId, canonical({ modelId }));
        const model = this.#existing(definitionId);
        saveIntent({ ...intent, status: 'recovered-publication', finishedAt: new Date().toISOString(), modelId: model.modelId, validation: attemptValidation });
        return { admitted: true, reused: true, model, attemptId };
      }
      this.recordPool.publishImmutable(modelName, definitionId, canonical(record));
      won = this.recordPool.publishImmutable(definitionReservation, definitionId, canonical({ modelId }));
    } else {
      publish(join(this.directory, 'models'), digestName(modelId), record);
      won = publish(join(this.directory, 'definitions'), digestName(definitionId), { modelId });
    }
    const model = this.#existing(definitionId);
    saveIntent({ ...intent, status: 'admitted', modelId: model.modelId, validation: attemptValidation });
    return { admitted: true, reused: !won, model, attemptId };
  }
  async instantiate(modelId, { resolveSecret } = {}) {
    const model = this.get(modelId), instanceId = 'instance-' + randomUUID(), directory = join(this.directory, 'instances', instanceId);
    const intentFile = join(directory, 'intent.json'), intent = { kind: 'ServiceModelInstance', modelId, instanceId, status: 'pending' };
    this.receiptPool?.reserve('instance',instanceId,modelId);
    const saveIntent = value => this.receiptPool ? this.receiptPool.write('instance',instanceId,modelId,value) : this.#saveIntent(intentFile, value, 'catalogue-instance-intent');
    saveIntent(intent);
    let world;
    try {
      world = new ProviderWorld({ directory: join(directory, 'state'), worldId: instanceId, contract: model.contract, resolveSecret: boundedResolver(resolveSecret), stateStoragePolicy: this.providerStateStoragePolicy });
      const endpoints = await world.start();
      saveIntent({ ...intent, status: 'running' });
      let closed = false, destroyed = false;
      const close = async () => { if (!closed) { await world.close(); closed = true; saveIntent({ ...intent, status: 'closed' }); } };
      const destroy = async () => {
        if (destroyed) return { destroyed: true, reused: true, instanceId };
        await close();
        const stateDirectory = join(directory, 'state'), statePath = join(stateDirectory, 'providers-' + createHash('sha256').update(instanceId).digest('hex') + '.json');
        if (this.providerStatePool) this.providerStatePool.beginRelease({ worldId: instanceId, contractDigest: model.contract.digest, maxBytes: world.persistenceMaxBytes });
        rmSync(stateDirectory, { recursive: true, force: false });
        if (this.providerStatePool) this.providerStatePool.finishRelease({ worldId: instanceId, contractDigest: model.contract.digest, maxBytes: world.persistenceMaxBytes, statePath });
        destroyed = true; saveIntent({ ...intent, status: 'destroyed' }); return { destroyed: true, reused: false, instanceId };
      };
      return { modelId, instanceId, directory, world, endpoints, close, destroy };
    } catch (error) {
      if (world) await world.close();
      saveIntent({ ...intent, status: 'failed-closed' }); throw error;
    }
  }
}
