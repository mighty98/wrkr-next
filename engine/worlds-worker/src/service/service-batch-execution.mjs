import {randomBytes} from 'node:crypto';
import {serviceBatchBody, serviceBatchHeaders} from '@thewrkr/worlds-contracts/service-batch';
import {serviceAuthorizationHeader} from '@thewrkr/worlds-contracts/service-request-auth';

/** How long one generated case may take before it is recorded as a timeout. */
export const SERVICE_BATCH_CASE_TIMEOUT_MS = 10000;

/**
 * Runs an admitted batch's cases, in order, against one live service
 * instance, after its reviewed requests. Before each case the storage tier is
 * put back to its seed where its engines allow it and the wall clock is moved
 * to `clockAt`; after each case its own response, file writes, row changes,
 * outside calls and escapes are recorded. A case the service does not answer
 * is a crash (the connection failed) or a timeout; once the service stopped
 * answering, the remaining cases are recorded as not run, never guessed.
 */
export async function runServiceBatch({session, batch, stateValues = new Map(), expand = value => value, redact = value => value, signal, clockAt = null, request = fetch, timeoutMs = SERVICE_BATCH_CASE_TIMEOUT_MS}) {
  const traceparent = `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
  const outcomes = [];
  let alive = true;
  let writes = session.world ? await session.world.writes() : [];
  let events = session.networkEvents ? outside(await session.networkEvents()) : {calls: [], escapes: []};
  const storageReset = session.storageSegments ? 'engine' : 'none';
  let resetSupported = true;
  for (const item of batch.cases) {
    signal?.throwIfAborted();
    if (!alive) { outcomes.push(outcome('not-run')); continue; }
    const reset = session.storageSegments ? await session.storageSegments.reset() : null;
    if (reset === false) resetSupported = false;
    if (clockAt !== null && session.world) await session.world.moveClock(clockAt);
    // Prerequisite setup requests run in this case's own world, after the reset and before the case request, so the
    // state the request reads (a record a loop or lookup needs) exists when it runs. Their responses are not the case
    // outcome: the writes and calls baseline is taken again after setup, so the outcome is the request alone, and a
    // case with no setup is unchanged. Base and head run identical setup, so it never adds a divergence.
    if (item.setup?.length) {
      for (const action of item.setup) {
        signal?.throwIfAborted();
        try { await send({session, action, stateValues, expand, traceparent, signal, request, timeoutMs}); }
        catch (error) { if (signal?.aborted) throw error; }
      }
      if (session.world) writes = await session.world.writes();
      if (session.networkEvents) events = outside(await session.networkEvents());
    }
    let result;
    try { result = await send({session, action: item.request, stateValues, expand, traceparent, signal, request, timeoutMs}); }
    catch (error) {
      if (signal?.aborted) throw error;
      result = {kind: error?.name === 'TimeoutError' ? 'timeout' : 'crash'};
      alive = false;
    }
    const nextWrites = session.world ? await session.world.writes() : [];
    const nextEvents = session.networkEvents ? outside(await session.networkEvents()) : {calls: [], escapes: []};
    const storage = session.storageSegments ? await session.storageSegments.diff() : null;
    outcomes.push(outcome(result.kind, {
      ...(result.kind === 'response' ? {status: result.status, headers: result.headers, ...result.body, body: redact(result.body.body, stateValues)} : {}),
      writes: writeDelta(writes, nextWrites), storage, reset,
      calls: delta(events.calls, nextEvents.calls), escapes: delta(events.escapes, nextEvents.escapes),
    }));
    writes = nextWrites; events = nextEvents;
  }
  return {outcomes, storageReset: storageReset === 'engine' && !resetSupported ? 'unsupported' : storageReset};
}

async function send({session, action, stateValues, expand, traceparent, signal, request, timeoutMs}) {
  const headers = new Headers(expand(action.headers, stateValues));
  if (action.auth !== undefined) headers.set('authorization', serviceAuthorizationHeader(action.auth, stateValues));
  headers.set('accept', 'application/json'); headers.set('traceparent', traceparent);
  if (action.rawBody !== undefined) headers.set('content-type', action.rawBody.contentType);
  else if (action.body !== undefined && action.body !== null && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const body = action.method === 'GET' ? undefined : action.rawBody !== undefined ? Buffer.from(action.rawBody.dataBase64, 'base64')
    : action.body === undefined || action.body === null ? undefined : typeof action.body === 'string' && headers.get('content-type') !== 'application/json' ? action.body : JSON.stringify(expand(action.body, stateValues));
  const response = await request(new URL(action.path, session.baseUrl), {method: action.method, headers, redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]), ...(body === undefined ? {} : {body})});
  const chunks = []; let length = 0;
  if (response.body) for await (const chunk of response.body) { length += chunk.length; if (length > 1024 * 1024) { await response.body.cancel().catch(() => {}); break; } chunks.push(chunk); }
  return {kind: 'response', status: response.status, headers: serviceBatchHeaders(response.headers), body: serviceBatchBody(Buffer.concat(chunks).toString('utf8'))};
}

function outcome(kind, value = {}) {
  return {kind, status: null, headers: {}, body: null, bodyDigest: null, truncated: false, writes: [], storage: null, reset: null, calls: [], escapes: [], ...value};
}

/** The outside calls a network world saw so far: each answered or refused exchange, and each escape, as a comparable line. */
export function outside(events) {
  const calls = [], escapes = [];
  for (const event of events ?? []) {
    if (event?.event === 'exchange') calls.push([event.authority ?? event.cutId ?? 'unknown', event.method ?? '', event.operation ?? '', event.matched ? 'answered' : `refused:${event.reason ?? 'refused'}`].join(' ').slice(0, 512));
    else if (event?.event === 'escape') escapes.push(`${event.protocol ?? 'tcp'} ${event.authority ?? 'unattributed'}`.slice(0, 512));
  }
  return {calls, escapes};
}

/** What `after` holds beyond `before`, as a multiset, sorted. */
export function delta(before, after) {
  const counts = new Map();
  for (const item of before) counts.set(item, (counts.get(item) ?? 0) - 1);
  const added = [];
  for (const item of after) { const count = (counts.get(item) ?? 0) + 1; counts.set(item, count); if (count > 0) added.push(item); }
  return added.sort().slice(0, 64);
}

/** The files one case changed: paths whose recorded change or digest moved since the case started. */
export function writeDelta(before, after) {
  const prior = new Map(before.map(write => [write.path, write]));
  const next = new Map(after.map(write => [write.path, write]));
  const changed = [];
  for (const [path, write] of next) { const old = prior.get(path); if (!old || old.change !== write.change || old.digest !== write.digest) changed.push({path, change: write.change, digest: write.digest ?? null}); }
  for (const path of prior.keys()) if (!next.has(path)) changed.push({path, change: 'modified', digest: null});
  return changed.sort((left, right) => left.path < right.path ? -1 : 1).slice(0, 64);
}
