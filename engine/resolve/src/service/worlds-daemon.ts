import { controlPlaneFetch, controlPlaneFetchWithLimit } from "./control-plane-fetch.js";
/** Resolve's only transport to Worlds.  It speaks to a private daemon
 * control API; QA never receives this URL or bearer token. */
export interface WorldsDaemonOptions {
  origin: string;
  token: string;
  sourceGrantToken?: string;
  /** Cold materialization and execution budget, independently bounded from reads. */
  assuranceTimeoutMs?: number;
  transportTimeoutMs?: number;
  fetcher?: typeof fetch;
}
export class WorldsDaemonClient {
  readonly #origin: string;
  readonly #token: string;
  readonly #sourceGrantToken: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #assuranceTimeoutMs: number;
  readonly #nativeFetch: boolean;
  readonly #transportTimeoutMs: number;
  constructor(input: WorldsDaemonOptions) {
    const origin = new URL(input.origin);
    if (!/^https?:$/u.test(origin.protocol) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) throw new Error("Worlds daemon origin is invalid.");
    if (input.token.length < 16 || /[\r\n\0]/u.test(input.token)) throw new Error("Worlds daemon token is invalid.");
    if(input.sourceGrantToken!==undefined&&(input.sourceGrantToken.length<32
      ||input.sourceGrantToken===input.token||/[\r\n\0]/u.test(input.sourceGrantToken)))
      throw Error('Worlds source-grant control token is invalid.');
    this.#assuranceTimeoutMs = timeout(input.assuranceTimeoutMs ?? 30 * 60_000);
    this.#transportTimeoutMs = timeout(input.transportTimeoutMs ?? 120_000);
    this.#origin = origin.origin; this.#token = input.token; this.#sourceGrantToken=input.sourceGrantToken;
    this.#fetch = input.fetcher ?? controlPlaneFetch; this.#nativeFetch = input.fetcher === undefined;
  }

  surface(action: string, input: unknown, signal?: AbortSignal): Promise<unknown> { if (!['capability','launch','close','browserLaunch','browserReadDownload','browserClose','browserReconcile','browserActor','browserActorRevoke','deviceCapability','deviceLaunch','deviceAct','deviceClose'].includes(action)) throw new Error('Invalid surface action'); return this.request('POST', `/v1/assurance/surfaces/${action}`, input, signal, this.#assuranceTimeoutMs); }
  jvmSource(input: unknown, signal?: AbortSignal): Promise<unknown> { return this.request("POST", "/v1/assurance/jvm-source/discover", input, signal, 180_000, 4 * 1024 * 1024); }
  moduleResources(input: unknown, signal?: AbortSignal): Promise<unknown> { return this.request("POST", "/v1/assurance/module-resources/discover", input, signal); }
  processBoundaries(input: unknown, signal?: AbortSignal): Promise<unknown> { return this.request("POST", "/v1/assurance/boundaries/discover", input, signal); }
  moduleBoundaries(input: unknown, signal?: AbortSignal): Promise<unknown> { return this.request("POST", "/v1/assurance/module-boundaries/discover", input, signal); }
  rebindModuleWorld(input: unknown, signal?: AbortSignal): Promise<unknown> { return this.request("POST", "/v1/assurance/module-worlds/rebind", input, signal); }
  checkSourceCapability(input:unknown,signal?:AbortSignal):Promise<unknown>{return this.request('POST','/v1/assurance/source-capability/check',input,signal);}
  probeCandidateProjection(input:{probeId:string}):Promise<unknown>{
    return this.request('POST','/v1/assurance/candidate-projection/readiness',input,undefined,this.#transportTimeoutMs,64*1024);
  }
  observeSourceGrant(input:{generation:number;tenantId:string;repositoryId:string;sourceAccessRef:string}):Promise<unknown>{
    if(!this.#sourceGrantToken)throw Error('Worlds source-grant control is unavailable.');
    return this.request('POST','/v1/assurance/source-grants/observe',input,undefined,this.#transportTimeoutMs,64*1024,this.#sourceGrantToken);
  }
  revokeSourceGrant(input:{generation:number;tenantId:string;repositoryId:string;sourceAccessRef:string}):Promise<unknown>{
    if(!this.#sourceGrantToken)throw Error('Worlds source-grant control is unavailable.');
    return this.request('POST','/v1/assurance/source-grants/revoke',input,undefined,this.#transportTimeoutMs,64*1024,this.#sourceGrantToken);
  }
  baseArtifactReadiness(input:unknown,signal?:AbortSignal):Promise<unknown>{return this.request('POST','/v1/assurance/base-artifact-readiness',input,signal);}
  repositoryAssessment(input:unknown,signal?:AbortSignal):Promise<unknown>{return this.request('POST','/v1/assurance/repository-assessment',input,signal,this.#transportTimeoutMs,256*1024);}
  rebindCandidate(input: unknown): Promise<unknown> { return this.request("POST", "/v1/assurance/candidates/rebind", input); }
  admitCandidate(input: unknown): Promise<unknown> { return this.request("POST", "/v1/assurance/candidates", input); }
  prepareCandidate(input: unknown): Promise<unknown> { return this.request("POST", "/v1/assurance/candidates/prepare", input, undefined, this.#assuranceTimeoutMs); }
  candidateStatus(input: unknown): Promise<unknown> { return this.request("POST", "/v1/assurance/candidates/status", input); }
  exportCandidateDelta(input: unknown, signal?:AbortSignal): Promise<unknown> { return this.request("POST", "/v1/assurance/candidates/export", input, signal); }
  capabilities(signal?:AbortSignal): Promise<unknown> { return this.request("GET", "/v1/capabilities", undefined, signal); }
  build(input: unknown): Promise<unknown> { return this.request("POST", "/v1/builds", input); }
  buildStatus(id: string): Promise<unknown> { return this.request("GET", `/v1/builds/${segment(id)}`); }
  createWorld(input: { plan: unknown; ttlMs: number; requestKey: string }): Promise<unknown> { return this.request("POST", "/v1/worlds", input); }
  executeCase(worldId: string, input: unknown): Promise<unknown> { return this.request("POST", `/v1/worlds/${segment(worldId)}/cases`, input); }
  seal(worldId: string): Promise<unknown> { return this.request("POST", `/v1/worlds/${segment(worldId)}/seal`, {}); }
  destroy(worldId: string): Promise<unknown> { return this.request("DELETE", `/v1/worlds/${segment(worldId)}`); }
  assuranceEvidence(digest: string, signal?: AbortSignal, maxBytes = 64 * 1024 * 1024): Promise<unknown> { return this.request("GET", `/v1/assurance/evidence/${segment(digest)}`, undefined, signal, this.#transportTimeoutMs, maxBytes); }
  assuranceProofReconcile(input: { requestId: string; tenantId: string; repositoryId: string }, signal?: AbortSignal): Promise<unknown> { return this.assuranceReconcile("proofs",input,signal); }
  assuranceEvidenceAcquisitionReconcile(input:{requestId:string;tenantId:string;repositoryId:string},signal?:AbortSignal):Promise<unknown>{ return this.assuranceReconcile("evidence-acquisitions",input,signal); }
  private assuranceReconcile(operation:"proofs"|"evidence-acquisitions",input:{requestId:string;tenantId:string;repositoryId:string},signal?:AbortSignal):Promise<unknown>{
    if ([input.requestId,input.tenantId,input.repositoryId].some(value => typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value))) throw new Error("Worlds reconciliation identity is invalid.");
    return this.request("POST", `/v1/assurance/${operation}/${encodeURIComponent(input.requestId)}/reconcile`, { tenantId: input.tenantId, repositoryId: input.repositoryId }, signal);
  }
  assuranceProof(input: unknown, signal?: AbortSignal): Promise<unknown> { return this.assuranceOperation("proofs",input,signal); }
  assuranceEvidenceAcquisition(input: unknown, signal?: AbortSignal): Promise<unknown> { return this.assuranceOperation("evidence-acquisitions",input,signal); }
  /** Durable submission leaves execution with Worlds. A caller's observation
   * deadline only interrupts this HTTP exchange; it must not cancel admitted work. */
  assuranceEvidenceAcquisitionAsync(input: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.request("POST", "/v1/assurance/evidence-acquisitions", input, signal,
      this.#transportTimeoutMs, 64 * 1024 * 1024, this.#token, {Prefer:"respond-async"});
  }
  assuranceEvidenceAcquisitionCancel(input:{requestId:string;tenantId:string;repositoryId:string},signal?:AbortSignal):Promise<unknown>{
    if ([input.requestId,input.tenantId,input.repositoryId].some(value => typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value))) throw new Error("Worlds cancellation identity is invalid.");
    return this.request("POST", `/v1/assurance/evidence-acquisitions/${encodeURIComponent(input.requestId)}/cancel`, {tenantId:input.tenantId,repositoryId:input.repositoryId},signal);
  }
  private async assuranceOperation(operation:"proofs"|"evidence-acquisitions",input:unknown,signal?:AbortSignal):Promise<unknown>{
    signal?.throwIfAborted();
    const identity = (input as { request?: { requestId?: unknown; tenantId?: unknown; repositoryId?: unknown } } | null)?.request;
    if (!identity || [identity.requestId, identity.tenantId, identity.repositoryId].some(value => typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value))) throw new Error("Worlds execution requires a cancellation identity.");
    const connection = new AbortController();
    let cancelling = false;
    let executionFailure: unknown;
    let rejectCancellation!: (reason: unknown) => void;
    const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
    const cancel = (reason: unknown) => {
      if (cancelling) return;
      cancelling = true;
      void (async () => {
        try {
          // A cancellation can overtake its submission on a second connection.
          // A running job may also still be retiring its guest after the first
          // cancellation request. Neither state confirms cleanup.
          const deadline = Date.now() + this.#transportTimeoutMs;
          for (;;) {
            const acknowledgement = await this.request("POST", `/v1/assurance/${operation}/${encodeURIComponent(identity.requestId as string)}/cancel`, { tenantId: identity.tenantId, repositoryId: identity.repositoryId }, undefined, Math.max(1, deadline - Date.now())) as { status?: string; executionSettled?: boolean };
            if (acknowledgement.status === "cancelled" && acknowledgement.executionSettled === true) break;
            if (!(acknowledgement.status === "not-active" || acknowledgement.status === "interrupted" && acknowledgement.executionSettled === false)
              || Date.now() >= deadline) throw new Error("Worlds cancellation acknowledgement unavailable");
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          if (executionFailure instanceof Error && executionFailure.name === "WorldsCleanupUnconfirmedError") throw executionFailure;
          connection.abort(reason);
          rejectCancellation(reason);
        } catch (cause) {
          connection.abort(cause);
          const error = new Error("Worlds cancellation cleanup could not be confirmed.", { cause });
          error.name = "WorldsCleanupUnconfirmedError";
          rejectCancellation(error);
        }
      })();
    };
    const onAbort = () => cancel(signal?.reason ?? new Error("Proof execution cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => cancel(new Error("Worlds execution exceeded its operator-configured deadline.")), this.#assuranceTimeoutMs);
    timer.unref();
    const deadline = Date.now() + this.#assuranceTimeoutMs;
    const execution = (async () => {
      while (Date.now() < deadline) {
        connection.signal.throwIfAborted();
        let response: unknown;
        try { response = await this.request("POST", `/v1/assurance/${operation}`, input, connection.signal, Math.max(1, deadline - Date.now()) + this.#transportTimeoutMs); }
        catch (error) {
          if (!(error instanceof Error) || error.name !== "ControlPlaneTransportError") throw error;
          // The response may have been lost after durable admission. Observe
          // the owner before retrying the same request identity and input.
          response = { kind: "WorldsAssuranceAdmission", version: 1, status: "running", requestId: identity.requestId };
        }
        if (!response || typeof response !== "object" || (response as {kind?:unknown}).kind !== "WorldsAssuranceAdmission") return response;
        const admission = response as {kind:string;version?:unknown;requestId?:unknown;status?:unknown;result?:unknown};
        if (admission.version !== 1 || admission.requestId !== identity.requestId) throw new Error("Worlds admission identity differs from the submitted request.");
        if (admission.status === "completed") return admission.result;
        if (admission.status === "cancelled" || admission.status === "interrupted") throw new Error(`Worlds execution is ${admission.status}; reconcile its retained ownership before retrying.`);
        if (admission.status !== "running") throw new Error("Worlds returned an invalid admission status.");
        while (Date.now() < deadline) {
          connection.signal.throwIfAborted();
          const remaining = Math.max(1, deadline - Date.now());
          let observed: {status?:unknown;executionSettled?:unknown;result?:unknown};
          try { observed = await this.assuranceReconcile(operation, identity as {requestId:string;tenantId:string;repositoryId:string}, connection.signal) as typeof observed; }
          catch (error) {
            if (!(error instanceof Error) || error.name !== "ControlPlaneTransportError") throw error;
            await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)));
            continue;
          }
          if (observed.status === "completed" && observed.executionSettled === true) return observed.result;
          if (observed.status === "absent") break;
          if (observed.status === "interrupted" || observed.status === "cancelled" || observed.executionSettled === true) throw new Error("Worlds execution stopped without a recoverable terminal receipt.");
          if (observed.status !== "running") throw new Error("Worlds returned an invalid reconciliation status.");
          await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)));
        }
      }
      throw new Error("Worlds execution exceeded its operator-configured deadline.");
    })().catch(error => { executionFailure = error; throw error; });
    try {
      const result = await Promise.race([execution, cancellation]);
      if (cancelling) return await cancellation;
      return result;
    } catch (error) {
      if (cancelling) return await cancellation;
      throw error;
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
  }

  async request(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, signal?: AbortSignal, timeoutMs = this.#transportTimeoutMs, maxResponseBytes = 64 * 1024 * 1024,authorizationToken=this.#token,extraHeaders?:Readonly<Record<string,string>>): Promise<unknown> {
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 64 * 1024 * 1024) throw new Error("Invalid control-plane response bound");
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const init: RequestInit = { method, headers: { authorization: `Bearer ${authorizationToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }),...extraHeaders }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: requestSignal };
    const response = this.#nativeFetch
      ? await controlPlaneFetchWithLimit(`${this.#origin}${path}`, init, maxResponseBytes)
      : await this.#fetch(`${this.#origin}${path}`, init);
    // Injectable fetch implementations still receive standard RequestInit.
    // Bound their returned stream before JSON parsing as well; no limit or
    // credentials are exposed through synthetic request headers.
    const value = await boundedResponseJson(response, maxResponseBytes, requestSignal);
    if (!response.ok) {
      const code = value && typeof value === "object" && "code" in value && typeof value.code === "string" && /^[A-Z][A-Z0-9_]{1,80}$/u.test(value.code) ? value.code : null;
      const rawDetails = value && typeof value === "object" && "details" in value && value.details && typeof value.details === "object" && !Array.isArray(value.details) ? value.details as Record<string, unknown> : null;
      const details = code === "BROWSER_SURFACE_UNAVAILABLE" && rawDetails && ["image", "container-start", "handshake", "isolation", "relay"].includes(String(rawDetails.stage))
        ? { stage: rawDetails.stage, ...(rawDetails.cellState && typeof rawDetails.cellState === "object" && !Array.isArray(rawDetails.cellState)
          ? { cellState: { running: (rawDetails.cellState as Record<string, unknown>).running === true, exitCode: Number.isSafeInteger((rawDetails.cellState as Record<string, unknown>).exitCode) ? (rawDetails.cellState as Record<string, unknown>).exitCode : null, oomKilled: (rawDetails.cellState as Record<string, unknown>).oomKilled === true } } : {}) }
        : code === "GATEWAY_ENDPOINT_UNAVAILABLE" && rawDetails ? gatewayEndpointDetails(rawDetails)
        : code?.startsWith("SERVICE_LAUNCH_") && code.endsWith("_FAILED") && rawDetails?.kind === "service-launch" && typeof rawDetails.phase === "string" && /^[a-z]+(?:-[a-z]+)*$/u.test(rawDetails.phase)
          ? { kind: "service-launch", phase: rawDetails.phase } : null;
      const error = Object.assign(new Error(`Worlds daemon rejected ${method} ${path} (${response.status}): ${message(value)}`), {
        status: response.status,
        ...(code ? { code } : {}),
        ...(details ? { details } : {}),
      });
      if (value && typeof value === "object" && "code" in value && value.code === "CLEANUP_UNCONFIRMED") error.name = "WorldsCleanupUnconfirmedError";
      throw error;
    }
    return value;
  }
}

function segment(value: string): string { if (!/^[A-Za-z0-9._:-]{1,255}$/u.test(value)) throw new Error("Worlds world identity is invalid."); return encodeURIComponent(value); }
function message(value: unknown): string { return value && typeof value === "object" && "error" in value && typeof (value as { error: unknown }).error === "string" ? (value as { error: string }).error : "unknown error"; }

function gatewayEndpointDetails(value: Record<string, unknown>): Record<string, unknown> | null {
  if (!["target-inspection", "gateway-container-start", "relay-process-start", "relay-ready", "host-listener"].includes(String(value.stage))
    || typeof value.failureDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.failureDigest)) return null;
  const details: Record<string, unknown> = { stage: value.stage, failureDigest: value.failureDigest };
  const state = value.gatewayState;
  if (state && typeof state === "object" && !Array.isArray(state)) {
    const observed = state as Record<string, unknown>;
    const exitCode = observed.exitCode;
    if (typeof observed.running === "boolean" && typeof observed.oomKilled === "boolean"
      && (exitCode === null || typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255))
      details.gatewayState = { running: observed.running, exitCode, oomKilled: observed.oomKilled };
  }
  const relay = value.relayProcess;
  if (relay && typeof relay === "object" && !Array.isArray(relay)) {
    const observed = relay as Record<string, unknown>;
    const exitCode = observed.exitCode;
    if ((exitCode === null || typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255)
      && (observed.signalCode === null || typeof observed.signalCode === "string" && /^SIG[A-Z0-9]{1,16}$/u.test(observed.signalCode)))
      details.relayProcess = { exitCode, signalCode: observed.signalCode };
  }
  return details;
}

function timeout(value: number): number { if (!Number.isSafeInteger(value) || value < 1 || value > 24 * 60 * 60_000) throw new Error("Worlds timeout must be a positive integer no greater than 24 hours."); return value; }

async function boundedResponseJson(response: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  if (Number(response.headers.get("content-length")) > maxBytes) { await response.body?.cancel(); throw new Error("Control-plane response exceeds configured bound"); }
  if (!response.body) return null;
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const result = await reader.read(); signal.throwIfAborted();
      if (result.done) break;
      bytes += result.value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new Error("Control-plane response exceeds configured bound"); }
      chunks.push(result.value);
    }
    try { return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")) as unknown; } catch { return null; }
  } finally { signal.removeEventListener("abort", abort); reader.releaseLock(); }
}
