import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { summarizeStartupProfile } from "./startup-profile-summary.js";

interface CoverageFunction {
  functionName: string;
  isBlockCoverage: boolean;
  ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
}
interface CoverageScript { scriptId: string; url: string; functions: CoverageFunction[] }
interface Location { scriptId: string; lineNumber: number; columnNumber: number }
interface RemoteValue { type: string; subtype?: string; className?: string; objectId?: string; value?: unknown; unserializableValue?: string }
interface Pause { callFrames: Array<{ location: Location; functionLocation?: Location; functionName?: string; returnValue?: RemoteValue }> }

/** Recover bounded diagnostic metadata only. Never convert an unsuccessful
 * process into an invocation observation or an admission receipt. */
export function parseOwnedDebuggerFailure(stderr: string) {
  const prefix = "Owned debugger failure diagnostics: ";
  const lines = stderr.split(/\r?\n/u).filter(line => line.startsWith(prefix));
  if (lines.length !== 1 || lines[0]!.length > 600_000) return undefined;
  try {
    const value = JSON.parse(lines[0]!.slice(prefix.length));
    if (value?.certifies !== false || !["startup", "active", "finished"].includes(value.phase)
      || !Number.isSafeInteger(value.parsedScripts) || value.parsedScripts < 0
      || !Number.isSafeInteger(value.pendingRpcCount) || value.pendingRpcCount < 0
      || typeof value.stderrTail !== "string" || value.stderrTail.length > 20_000) return undefined;
    return { claim: "failed-owned-debugger-diagnostics" as const, certifies: false as const,
      phase: value.phase as string, parsedScripts: value.parsedScripts as number,
      pendingRpcCount: value.pendingRpcCount as number, stderrTail: value.stderrTail as string,
      ...(value.startupProfile?.claim === "owned-startup-cpu-samples" && value.startupProfile.certifies === false
        ? { startupProfile: value.startupProfile as NonNullable<NodeDebuggerObservation["startupProfile"]> } : {}) };
  } catch { return undefined; }
}

/** The collector must terminate/report before its enclosing process deadline.
 * Reserve 10% for launch and failure cleanup without extending the caller's
 * budget. The outer supervisor remains authoritative under host starvation. */
export function ownedObserverTimeoutMs(outerSeconds: number): number {
  if (!Number.isSafeInteger(outerSeconds) || outerSeconds < 1 || outerSeconds > 1800) throw new Error("Invalid enclosing observer execution budget.");
  return Math.min(120_000, Math.floor(outerSeconds * 900));
}

export interface DebuggerReturnObservation {
  path: string; sourceSha256: string;
  functionName: string;
  functionLocation: { lineNumber: number; columnNumber: number } | null;
  location: { lineNumber: number; columnNumber: number };
  value: { kind: "primitive"; value: string | number | boolean | null }
    | { kind: "own-data"; value: InspectorOwnData }
    | { kind: "fulfilled-promise"; value: InspectorOwnData }
    | { kind: "typed-own-data" | "fulfilled-promise-typed"; value: InspectorOwnData }
    | { kind: "undefined" }
    | { kind: "unavailable"; type: string; subtype?: string };
  /** Exact returned Promise's state at invocation end, not settlement-time data.
   * Objects may have been mutated by consumers before this boundary. */
  boundarySettlement?: {claim:"returned-promise-at-invocation-end";
    state:"pending"|"fulfilled"|"rejected"|"unavailable";value?:InspectorOwnData;reason?:string};
}

type InspectorOwnData = string | number | boolean | null | InspectorOwnData[] | {[key:string]:InspectorOwnData};

/** Passive data projection, not prototype/object identity or behavior. Never
 * invokes accessors, toJSON, promises or target functions. Unsupported graphs
 * stay unavailable rather than silently losing properties or replacing values. */
async function inspectReturnData(value: RemoteValue, rpc: (method:string, params:object)=>Promise<unknown>, typed = false): Promise<InspectorOwnData> {
  let nodes=0, objects=0, bytes=0;
  const scalar=(type:string,value:InspectorOwnData):InspectorOwnData=>typed?{type,value}:value;
  const seen=new Set<string>();
  const visit=async(item:RemoteValue,depth:number):Promise<InspectorOwnData>=>{
    if (++nodes>512 || depth>8) throw new Error("return-data-structure-limit");
    if (item.type === "string" && typeof item.value === "string") {bytes+=Buffer.byteLength(item.value);if(bytes>65536)throw new Error("return-data-byte-limit");return scalar("string",item.value);}
    if (item.type === "boolean" && typeof item.value === "boolean") return scalar("boolean",item.value);
    if (item.type === "number" && typeof item.value === "number" && Number.isFinite(item.value) && !item.unserializableValue) return scalar("number",item.value);
    if (item.type === "object" && item.subtype === "null" && item.value === null) return scalar("null",null);
    if (item.type !== "object" || !item.objectId || item.subtype && item.subtype !== "array" && !(typed && item.subtype === "date" && item.className === "Date")
      || !item.subtype && item.className !== "Object") throw new Error("unsupported-return-data-kind");
    if (seen.has(item.objectId) || ++objects>64) throw new Error("return-data-reference-or-object-limit");
    seen.add(item.objectId);
    const result=await rpc("Runtime.getProperties",{objectId:item.objectId,ownProperties:true,accessorPropertiesOnly:false,generatePreview:false}) as {
      result?:Array<{name:string;isOwn?:boolean;enumerable?:boolean;value?:RemoteValue;get?:RemoteValue;set?:RemoteValue;symbol?:RemoteValue}>;
      exceptionDetails?:unknown; privateProperties?:unknown[];
    };
    if (result.exceptionDetails || result.privateProperties?.length || !Array.isArray(result.result) || result.result.length>256) throw new Error("return-data-property-inspection-incomplete");
    const properties=result.result;
    if (properties.some(prop=>prop.isOwn === false || prop.get || prop.set || prop.symbol || !prop.value)) throw new Error("return-data-accessor-or-symbol");
    if (new Set(properties.map(prop=>prop.name)).size !== properties.length) throw new Error("return-data-duplicate-key");
    if (item.subtype === "date") {
      // Only a native Date with no extra own properties is supported. Invoke
      // fixed observer identity, not target getters/toJSON or prototype methods.
      // Serialize only this scalar Date, never an arbitrary object graph.
      if (properties.length) throw new Error("return-data-date-own-properties");
      let serialized: {result?:{deepSerializedValue?:{type?:string;value?:unknown}};exceptionDetails?:unknown};
      try {
        serialized=await rpc("Runtime.callFunctionOn",{objectId:item.objectId,functionDeclaration:"function(){return this;}",
          objectGroup:"resolve-date-scalars",throwOnSideEffect:true,serializationOptions:{serialization:"deep",maxDepth:1}}) as typeof serialized;
      } finally {await rpc("Runtime.releaseObjectGroup",{objectGroup:"resolve-date-scalars"});}
      const data=serialized.result?.deepSerializedValue;
      if(serialized.exceptionDetails || data?.type!=="date" || typeof data.value!=="string" || data.value.length>32
        || data.value!=="Invalid Date" && (!Number.isFinite(Date.parse(data.value)) || new Date(data.value).toISOString()!==data.value)) throw new Error("return-data-date-serialization-unavailable");
      return {type:"date",value:data.value};
    }
    if (item.subtype === "array") {
      const length=properties.find(prop=>prop.name === "length")?.value?.value;
      if (!Number.isSafeInteger(length) || Number(length)<0 || Number(length)>255 || properties.length !== Number(length)+1) throw new Error("return-data-array-shape");
      const output:InspectorOwnData[]=[];
      for(let index=0;index<Number(length);index++) {
        const prop=properties.find(prop=>prop.name === String(index));
        if (!prop?.enumerable || !prop.value) throw new Error("return-data-array-hole-or-descriptor");
        output.push(await visit(prop.value,depth+1));
      }
      return typed ? {type:"array",items:output} : output;
    }
    const output:{[key:string]:InspectorOwnData}=Object.create(null);
    for (const prop of properties) {
      if (!prop.enumerable) throw new Error("return-data-hidden-property");
      bytes+=Buffer.byteLength(prop.name); if(bytes>65536)throw new Error("return-data-byte-limit");
      output[prop.name]=await visit(prop.value!,depth+1);
    }
    return typed ? {type:"object",entries:Object.entries(output)} : output;
  };
  const root=await visit(value,0);
  const output:InspectorOwnData=typed?{encoding:"resolve-inspector-data@1",root}:root;
  if(Buffer.byteLength(JSON.stringify(output))>65536)throw new Error("return-data-byte-limit");
  return output;
}

/** Read only a Promise already fulfilled at this exact return pause. Never
 * await it or substitute its state at the later invocation-end boundary. */
async function inspectFulfilledPromise(objectId:string,rpc:(method:string,params:object)=>Promise<unknown>,typed=false):Promise<InspectorOwnData>{
  const result=await rpc("Runtime.getProperties",{objectId,ownProperties:true,generatePreview:false}) as {
    internalProperties?:Array<{name:string;value?:RemoteValue}>;exceptionDetails?:unknown};
  if(result.exceptionDetails || !Array.isArray(result.internalProperties)) throw new Error("promise-properties-unavailable");
  const states=result.internalProperties.filter(item=>item.name === "[[PromiseState]]");
  const values=result.internalProperties.filter(item=>item.name === "[[PromiseResult]]");
  if(states.length!==1 || states[0]!.value?.value!=="fulfilled") throw new Error("promise-not-fulfilled-at-return");
  if(values.length!==1 || !values[0]!.value) throw new Error("promise-result-unavailable");
  return await inspectReturnData(values[0]!.value!,rpc,typed);
}

export interface NodeDebuggerObservation {
  schemaVersion: 1;
  claim: "invocation-window-callable-counts";
  /** External to the target, but not a claim of separate OS privileges.
   * Production admission additionally needs its isolated supervisor receipt. */
  collector: "external-node-inspector@1";
  entrySha256: string;
  beginLine: number;
  endLine: number;
  /** Source bytes already belong to the frozen source/transform bundle. Keep
   * their verified digest and UTF-16 extent, not another copy of every module. */
  scripts: Array<{ path: string; url: string; sha256: string; sourceLength: number; functions: CoverageFunction[] }>;
  /** Actual loader emission with an inline map back to exact frozen source.
   * This is source-coordinate correspondence, not compiler correctness. */
  loaderEmissions?: Array<{ path: string; sourceSha256: string; emittedSha256: string; emitted: string; sourceMap: Record<string, unknown> }>;
  returnObservation?: { claim: "return-breakpoint-values"; scopePaths: string[]; records: DebuggerReturnObservation[] };
  callObservation?: { claim: "call-site-breakpoint-hits-not-dispatch-attribution"; scopePaths: string[];
    /** Present only when every listed site was installed at its exact VM
     * location before the invocation. Missing legacy inventory is unknown,
     * never evidence that a site was monitored and had zero hits. */
    installedSites?: Array<{ path: string; sourceSha256: string; location: { lineNumber: number; columnNumber: number } }>;
    records: Array<{ sequence: number; path: string; sourceSha256: string; functionName: string; location: { lineNumber: number; columnNumber: number } }> };
  postgresWire?: ReturnType<Awaited<ReturnType<typeof import("./postgres-wire-observer.js").startPostgresWireObserver>>["observation"]>;
  startupProfile?: {claim: "owned-startup-cpu-samples"; certifies: false; profile?: Record<string, unknown>; gap?: string;
    omittedProfile?: { bytes: number; sha256: string }; summary?: ReturnType<typeof summarizeStartupProfile>;
    failureKind?: "collection-timeout" | "collection-failed" | "evidence-limit"};
  stdout: string;
  stderr: string;
  exitCode: number;
  processIsolation?: { collectorUid: 0; targetUid: number; targetGid: number; targetEffectiveCapabilities: "0"; noNewPrivileges: true };
  attachedFileTrace?: import('./attached-file-trace.js').AttachedFileTrace;
}

/** Start and observe only a newly owned child, never attach to an arbitrary
 * process or caller-supplied debugger endpoint. No target expressions are
 * evaluated and product bytes are not rewritten. The host-owned entrypoint
 * supplies two debugger statements around ONE invocation window, after imports.
 * V8 may omit unentered functions; absence is not a whole-program non-effect
 * certificate. Debugger timings are not uninstrumented benchmarks.
 * This adapter alone does not grant graph proof authority or hostile-code
 * isolation: production must run it behind a separate-UID supervisor. */
export async function observeNodeInvocation(input: {
  entryPath: string;
  beginLine: number;
  endLine: number;
  sources: Array<{ path: string; url: string; sha256: string; encoding?: "inline-source-map" }>;
  timeoutMs: number;
  signal?: AbortSignal;
  targetIdentity?: { uid: number; gid: number };
  cwd?: string;
  environment?: Record<string, string>;
  /** Exact frozen source paths only; absent means no return breakpoints. */
  returnSources?: string[];
  /** Opt-in exact VM call sites; no arguments, receivers or expressions read. */
  callSources?: string[];
  /** Diagnostic CPU samples before the invocation boundary, including imports. */
  profileStartup?: boolean;
  /** Diagnostic attached syscall window; never grants graph proof authority. */
  traceOwnedFiles?: boolean;
  postgresWire?: { port: number; environment: Record<string, string> };
}): Promise<NodeDebuggerObservation> {
  input.signal?.throwIfAborted();
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 120_000
    || !Number.isSafeInteger(input.beginLine) || !Number.isSafeInteger(input.endLine) || input.beginLine < 0 || input.endLine <= input.beginLine
    || new Set(input.sources.map(item => item.url)).size !== input.sources.length
    || input.sources.some(item => !/^[a-f0-9]{64}$/u.test(item.sha256) || item.encoding !== undefined && item.encoding !== "inline-source-map")) throw new Error("Invalid owned debugger observation bounds or source inventory.");
  if (input.returnSources && (input.returnSources.length > 64 || new Set(input.returnSources).size !== input.returnSources.length
    || input.returnSources.some(path => input.sources.filter(source => source.path === path).length !== 1))) throw new Error("Return observation requires at most 64 unique frozen source paths.");
  if (input.callSources && (input.callSources.length > 64 || new Set(input.callSources).size !== input.callSources.length
    || input.callSources.some(path => input.sources.filter(source => source.path === path).length !== 1))) throw new Error("Call observation requires at most 64 unique frozen source paths.");
  if (input.targetIdentity && (process.platform !== "linux" || process.getuid?.() !== 0
    || !Number.isSafeInteger(input.targetIdentity.uid) || input.targetIdentity.uid < 1
    || !Number.isSafeInteger(input.targetIdentity.gid) || input.targetIdentity.gid < 1)) throw new Error("Protected debugger observation requires a root Linux collector and a distinct unprivileged target identity.");
  const entry = await readFile(input.entryPath, "utf8");
  input.signal?.throwIfAborted();
  const lines = entry.split(/\r?\n/u);
  if (lines[input.beginLine]?.trim() !== "debugger;" || lines[input.endLine]?.trim() !== "debugger;") throw new Error("Observation boundaries must be standalone debugger statements in the host entrypoint.");
  const entryUrl = pathToFileURL(input.entryPath).href, entrySha256 = hash(entry);
  let wire: Awaited<ReturnType<typeof import("./postgres-wire-observer.js").startPostgresWireObserver>> | undefined;
  let fileTrace: Awaited<ReturnType<typeof import('./attached-file-trace.js').attachOwnedFileTrace>> | undefined;
  const targetEnvironment = { ...(input.environment ?? Object.fromEntries(["PATH", "SystemRoot", "TMPDIR", "TEMP"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []))) };
  if (input.postgresWire) {
    if (!input.targetIdentity || !Object.keys(input.postgresWire.environment).length) throw new Error("Protocol observation requires a protected collector and explicit owned connection bindings.");
    const connections = Object.entries(input.postgresWire.environment).map(([key, value]) => {
      const url = new URL(value);
      if (!/^[A-Z][A-Z0-9_]*$/u.test(key) || !["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== "127.0.0.1" || Number(url.port || 5432) !== input.postgresWire!.port) throw new Error("Protocol observer connection is not the declared owned loopback service.");
      return { key, url };
    });
    wire = await (await import("./postgres-wire-observer.js")).startPostgresWireObserver(input.postgresWire.port);
    for (const { key, url } of connections) { url.port = String(wire.port); targetEnvironment[key] = url.href; }
  }
  const child = spawn(process.execPath, ["--inspect-brk=127.0.0.1:0", input.entryPath], {
    cwd: input.cwd ?? dirname(input.entryPath), stdio: ["ignore", "pipe", "pipe"],
    env: targetEnvironment,
    detached: process.platform !== "win32",
    ...(input.targetIdentity ? { uid: input.targetIdentity.uid, gid: input.targetIdentity.gid } : {}),
  });
  let stdout = "", stderr = "", socket: WebSocket | undefined, sequence = 0;
  let profileStarted = false;
  let startupProfile: NodeDebuggerObservation["startupProfile"];
  let incompleteShutdown = false;
  const state: { phase: "startup" | "active" | "finished"; initialPause: boolean } = { phase: "startup", initialPause: true };
  let observed: NodeDebuggerObservation["scripts"] | undefined;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const scriptUrls = new Map<string, string>();
  const returnSites = new Set<string>();
  const callSites = new Set<string>();
  const callRecords: NonNullable<NodeDebuggerObservation["callObservation"]>["records"] = [];
  const installedCallSites: NonNullable<NonNullable<NodeDebuggerObservation["callObservation"]>["installedSites"]> = [];
  const returnRecords: DebuggerReturnObservation[] = [];
  const returnedPromises: Array<{recordIndex:number;objectId:string}> = [];
  let returnDataBytes = 0;
  const emissions = new Map<string, NonNullable<NodeDebuggerObservation["loaderEmissions"]>[number]>();
  const qualifySource = (source: typeof input.sources[number], emitted: string): string => {
    const emittedSha256 = hash(emitted);
    if (emittedSha256 === source.sha256) return emittedSha256;
    if (source.encoding !== "inline-source-map") {
      if (emittedSha256 !== source.sha256) throw new Error(`Executed source differs from the frozen emitted bytes for '${source.path}'.`);
      return emittedSha256;
    }
    if (emitted.length > 1_000_000) throw new Error("Observed loader emission exceeds the per-source bound.");
    const matches = [...emitted.matchAll(/^\/\/[#@]\s*sourceMappingURL=data:application\/json(?:;charset=utf-8)?;base64,([A-Za-z0-9+/=]+)\s*$/gmu)];
    if (matches.length !== 1) throw new Error(`Observed loader emission has no unique inline source map for '${source.path}'.`);
    const sourceMap = JSON.parse(Buffer.from(matches[0]![1]!, "base64").toString("utf8")) as Record<string, unknown>;
    const paths = sourceMap.sources, contents = sourceMap.sourcesContent;
    if (sourceMap.version !== 3 || typeof sourceMap.mappings !== "string" || !Array.isArray(paths) || paths.length !== 1 || typeof paths[0] !== "string"
      || !Array.isArray(contents) || contents.length !== 1 || typeof contents[0] !== "string" || hash(contents[0]) !== source.sha256
      || sourceMap.sourceRoot !== undefined && typeof sourceMap.sourceRoot !== "string"
      || new URL(String(sourceMap.sourceRoot ?? "") + paths[0], source.url).href !== source.url) throw new Error(`Loader source map does not identify the exact frozen source '${source.path}'.`);
    const existing = emissions.get(source.path);
    if (existing && existing.emittedSha256 !== emittedSha256) throw new Error("Loader emission changed within one observed invocation.");
    emissions.set(source.path, { path: source.path, sourceSha256: source.sha256, emittedSha256, emitted, sourceMap });
    if ([...emissions.values()].reduce((sum, item) => sum + item.emitted.length, 0) > 2_000_000) throw new Error("Observed loader emissions exceed the bounded source scope.");
    return emittedSha256;
  };
  const exceptions: Array<{ text: string; description?: string; url?: string; lineNumber?: number }> = [];
  const siteKey = (location: Location) => `${location.scriptId}:${location.lineNumber}:${location.columnNumber}`;
  let rejectFailure!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject; });
  // Install a handler before asynchronous child errors can arrive.
  void failure.catch(() => {});
  const fail = (error: unknown) => rejectFailure(error instanceof Error ? error : new Error(String(error)));
  const timer = setTimeout(() => fail(new Error("Owned debugger observation exceeded its execution deadline.")), input.timeoutMs);
  const abort = () => fail(input.signal?.reason ?? new Error("Owned debugger observation cancelled."));
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const exited = new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
  const outputClosed = new Promise<void>(resolve => child.once("close", () => resolve()));
  void exited.catch(fail);
  const endpoint = new Promise<string>((resolve) => {
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 1_000_000) { fail(new Error("Debugger child exceeded stderr limit.")); return; }
      const match = /^Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+)$/mu.exec(stderr);
      if (match) resolve(match[1]!);
      // Node can finish after an uncaught import error but hold process exit
      // until the inspector disconnects. Waiting only for `exit` then hides
      // the actual error behind the global timer. This is a failed observation,
      // never a product-defect or correctness certificate.
      if (state.phase !== "finished" && /^Waiting for the debugger to disconnect\.\.\.$/mu.test(stderr)) {
        incompleteShutdown = true;
        socket?.close();
      }
    });
  });
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); if (stdout.length > 1_000_000) fail(new Error("Debugger child exceeded stdout limit.")); });
  const rpc = <T = Record<string, unknown>>(method: string, params: object = {}): Promise<T> => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve: value => resolve(value as T), reject });
    try { socket!.send(JSON.stringify({ id, method, params })); } catch (error) { pending.delete(id); reject(error); }
  });
  const captureStartupProfile = async () => {
    if (!profileStarted) return;
    profileStarted = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let collectionTimedOut = false;
    try {
      const result = await Promise.race([rpc<{profile: Record<string,unknown>}>("Profiler.stop"),new Promise<never>((_,reject)=>{deadline=setTimeout(()=>{collectionTimedOut=true;reject(new Error('Profile collection timed out.'));},1000);})]);
      const serialized = JSON.stringify(result.profile);
      const bytes = Buffer.byteLength(serialized);
      if (bytes > 500_000) {
        startupProfile={claim:'owned-startup-cpu-samples',certifies:false,failureKind:'evidence-limit',
          gap:'Startup CPU profile was collected but exceeded the 500000-byte evidence limit.',
          omittedProfile:{bytes,sha256:hash(serialized)},summary:summarizeStartupProfile(result.profile)};
        return;
      }
      startupProfile={claim:'owned-startup-cpu-samples',certifies:false,profile:result.profile};
    } catch {startupProfile={claim:'owned-startup-cpu-samples',certifies:false,
      failureKind:collectionTimedOut?'collection-timeout':'collection-failed',
      gap:collectionTimedOut?'Startup CPU profile collection exceeded its 1000ms deadline.':'Startup CPU profile collection failed before usable evidence was returned.'};}
    finally {if(deadline)clearTimeout(deadline);}
  };
  const pause = async (event: Pause): Promise<void> => {
    if (state.initialPause) { state.initialPause = false; await rpc("Debugger.resume"); return; }
    const location = event.callFrames[0]?.location;
    if (!location) throw new Error("Debugger pause omitted its source frame.");
    const url = scriptUrls.get(location.scriptId);
    if (url === entryUrl && [input.beginLine, input.endLine].includes(location.lineNumber)) {
      const actual = await rpc<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId: location.scriptId });
      if (hash(actual.scriptSource) !== entrySha256) throw new Error("Debugger invocation boundary differs from the frozen entrypoint.");
      if (location.lineNumber === input.beginLine) {
        if (state.phase !== "startup") throw new Error("Debugger invocation window was entered more than once.");
        await captureStartupProfile();
        for (const path of new Set([...(input.returnSources ?? []), ...(input.callSources ?? [])])) {
          const source = input.sources.find(item => item.path === path)!;
          const scripts = [...scriptUrls].filter(([, url]) => url === source.url);
          if (scripts.length !== 1) throw new Error(`Return observation source '${path}' is not uniquely loaded before invocation.`);
          const scriptId = scripts[0]![0];
          const actualSource = await rpc<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId });
          const installedSourceSha256 = qualifySource(source, actualSource.scriptSource);
          const possible = await rpc<{ locations: Array<Location & { type?: string }> }>("Debugger.getPossibleBreakpoints", { start: { scriptId, lineNumber: 0, columnNumber: 0 } });
          for (const site of possible.locations.filter(item => item.type === "return" && input.returnSources?.includes(path) || item.type === "call" && input.callSources?.includes(path))) {
            if (returnSites.size + callSites.size >= 2_000) throw new Error("Source observation exceeds its 2000-breakpoint scope limit.");
            const requested = { scriptId: site.scriptId, lineNumber: site.lineNumber, columnNumber: site.columnNumber };
            const breakpoint = await rpc<{ actualLocation: Location }>("Debugger.setBreakpoint", { location: requested });
            if (siteKey(breakpoint.actualLocation) !== siteKey(requested)) throw new Error("Return breakpoint moved outside its exact VM return location.");
            (site.type === "return" ? returnSites : callSites).add(siteKey(requested));
            if (site.type === "call") installedCallSites.push({ path, sourceSha256: installedSourceSha256,
              location: { lineNumber: requested.lineNumber, columnNumber: requested.columnNumber } });
          }
        }
        await rpc("Profiler.startPreciseCoverage", { callCount: true, detailed: true, allowTriggeredUpdates: false });
        wire?.boundary("invocation");
        state.phase = "active";
      } else {
        if (state.phase !== "active") throw new Error("Debugger invocation ended without its begin boundary.");
        wire?.boundary("after");
        for (const promise of returnedPromises) {
          let settlement: NonNullable<DebuggerReturnObservation["boundarySettlement"]>;
          try {
            if (returnDataBytes >= 2_000_000) throw new Error("aggregate-return-data-limit");
            const properties=await rpc<{internalProperties?:Array<{name:string;value?:RemoteValue}>;exceptionDetails?:unknown}>(
              "Runtime.getProperties",{objectId:promise.objectId,ownProperties:true,generatePreview:false});
            if(properties.exceptionDetails || !Array.isArray(properties.internalProperties)) throw new Error("promise-properties-unavailable");
            const states=properties.internalProperties.filter(item=>item.name === "[[PromiseState]]");
            const results=properties.internalProperties.filter(item=>item.name === "[[PromiseResult]]");
            const status=states[0]?.value?.value;
            if(states.length!==1 || status!=="pending" && status!=="fulfilled" && status!=="rejected") throw new Error("promise-state-unavailable");
            settlement={claim:"returned-promise-at-invocation-end",state:status};
            if(status!=="pending") {
              if(results.length!==1 || !results[0]!.value) throw new Error("promise-result-unavailable");
              try {settlement.value=await inspectReturnData(results[0]!.value!,rpc);}
              catch(error) {settlement.reason=error instanceof Error?error.message:"promise-result-inspection-failed";}
            }
            const bytes=Buffer.byteLength(JSON.stringify(settlement));
            if(returnDataBytes+bytes>2_000_000) throw new Error("aggregate-return-data-limit");
            returnDataBytes+=bytes;
          }catch(error){settlement={claim:"returned-promise-at-invocation-end",state:"unavailable",reason:error instanceof Error?error.message:"promise-inspection-failed"};}
          returnRecords[promise.recordIndex]!.boundarySettlement=settlement;
        }
        if(returnedPromises.length) await rpc("Runtime.releaseObjectGroup",{objectGroup:"resolve-returned-promises"});
        const coverage = await rpc("Profiler.takePreciseCoverage") as { result: CoverageScript[] };
        observed = [];
        for (const script of coverage.result) {
          const expected = input.sources.find(item => item.url === script.url);
          if (!expected) continue;
          const { scriptSource } = await rpc<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId: script.scriptId });
          const sha256 = qualifySource(expected, scriptSource);
          observed.push({ path: expected.path, url: expected.url, sha256, sourceLength: scriptSource.length, functions: script.functions });
        }
        if (new Set(observed.map(item => item.url)).size !== observed.length) throw new Error("Observed multiple runtime scripts for one frozen source URL.");
        await rpc("Profiler.stopPreciseCoverage");
        state.phase = "finished";
      }
    } else if (state.phase === "active" && callSites.has(siteKey(location))) {
      if (callRecords.length >= 2_000) throw new Error("Call observation exceeds its 2000-event limit.");
      const frame = event.callFrames[0]!, source = input.sources.find(item => item.url === url)!;
      callRecords.push({ sequence: callRecords.length, path: source.path, sourceSha256: emissions.get(source.path)?.emittedSha256 ?? source.sha256,
        functionName: frame.functionName ?? "", location: { lineNumber: location.lineNumber, columnNumber: location.columnNumber } });
    } else if (state.phase === "active" && returnSites.has(siteKey(location))) {
      if (returnRecords.length >= 2_000) throw new Error("Return observation exceeds its 2000-event limit.");
      const frame = event.callFrames[0]!, source = input.sources.find(item => item.url === url)!;
      const value = frame.returnValue;
      let promiseRetentionFailure:string|undefined;
      if(value?.type === "object" && value.subtype === "promise" && value.objectId) {
        try {
          // Fixed observer-owned identity expression; no application methods or
          // Promise handlers. The VM rejects side effects. A separate group keeps
          // the mirror alive after the pause's backtrace handles are released.
          const retained=await rpc<{result:RemoteValue;exceptionDetails?:unknown}>("Runtime.callFunctionOn",{
            objectId:value.objectId,functionDeclaration:"function(){return this;}",objectGroup:"resolve-returned-promises",
            throwOnSideEffect:true,returnByValue:false,generatePreview:false});
          if(retained.exceptionDetails || retained.result.subtype!=="promise" || !retained.result.objectId) throw new Error("promise-identity-retention-unavailable");
          returnedPromises.push({recordIndex:returnRecords.length,objectId:retained.result.objectId});
        }catch(error){promiseRetentionFailure=error instanceof Error?error.message:"promise-retention-failed";}
      }
      const primitive = value && (value.type === "string" && typeof value.value === "string" && value.value.length <= 65_536
        || value.type === "boolean" && typeof value.value === "boolean"
        || value.type === "number" && typeof value.value === "number" && Number.isFinite(value.value) && !value.unserializableValue
        || value.type === "object" && value.subtype === "null" && value.value === null);
      let captured: DebuggerReturnObservation["value"] = primitive ? {kind:"primitive",value:value!.value as string | number | boolean | null}
        : value?.type === "undefined" ? {kind:"undefined"}
        : {kind:"unavailable",type:value?.type ?? "missing-return-value",...(value?.subtype ? {subtype:value.subtype} : {})};
      if (returnDataBytes < 2_000_000 && value && captured.kind === "unavailable" && value.type === "object" && (!value.subtype || value.subtype === "array")) {
        try {captured={kind:"own-data",value:await inspectReturnData(value,rpc)};}
        catch(error) {captured={kind:"unavailable",type:error instanceof Error ? error.message : "return-data-inspection-failed"};}
      }
      if(returnDataBytes<2_000_000 && value?.type==="object" && value.subtype==="promise" && value.objectId){
        try{captured={kind:"fulfilled-promise",value:await inspectFulfilledPromise(value.objectId,rpc)};}
        catch(error){captured={kind:"unavailable",type:error instanceof Error?error.message:"promise-return-inspection-failed",subtype:"promise"};}
      }
      if(returnDataBytes<2_000_000 && value?.type==="object" && captured.kind==="unavailable"
        && (captured.type==="unsupported-return-data-kind" || value.subtype==="date")) {
        try { captured=value.subtype==="promise" && value.objectId
          ? {kind:"fulfilled-promise-typed",value:await inspectFulfilledPromise(value.objectId,rpc,true)}
          : {kind:"typed-own-data",value:await inspectReturnData(value,rpc,true)};
        } catch(error) {captured={kind:"unavailable",type:error instanceof Error?error.message:"typed-return-inspection-failed"};}
      }
      const capturedBytes=Buffer.byteLength(JSON.stringify(captured));
      if (returnDataBytes+capturedBytes>2_000_000) captured={kind:"unavailable",type:"aggregate-return-data-limit"};
      else returnDataBytes+=capturedBytes;
      returnRecords.push({ path: source.path, sourceSha256: emissions.get(source.path)?.emittedSha256 ?? source.sha256, functionName: frame.functionName ?? "",
        functionLocation: frame.functionLocation?.scriptId === location.scriptId ? { lineNumber: frame.functionLocation.lineNumber, columnNumber: frame.functionLocation.columnNumber } : null,
        location: { lineNumber: location.lineNumber, columnNumber: location.columnNumber },
        value: captured,
        ...(promiseRetentionFailure?{boundarySettlement:{claim:"returned-promise-at-invocation-end" as const,state:"unavailable" as const,reason:promiseRetentionFailure}}:{}) });
    }
    await rpc("Debugger.resume");
    if (state.phase === "finished") socket!.close();
  };
  try {
    return await Promise.race([failure, (async () => {
      const url = await Promise.race([endpoint, exited.then(() => { throw new Error("Child exited before its owned debugger endpoint was ready."); })]);
      let processIsolation: NodeDebuggerObservation["processIsolation"];
      if (input.targetIdentity) {
        const status = await readFile(`/proc/${child.pid}/status`, "utf8");
        const field = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, "mu").exec(status)?.[1]?.trim();
        const equalIds = (name: string, expected: number) => field(name)?.split(/\s+/u).length === 4 && field(name)!.split(/\s+/u).every(value => Number(value) === expected);
        if (!equalIds("Uid", input.targetIdentity.uid) || !equalIds("Gid", input.targetIdentity.gid)
          || !/^0+$/u.test(field("CapEff") ?? "") || field("NoNewPrivs") !== "1") throw new Error("Kernel process identity did not enforce the protected debugger target policy.");
        processIsolation = { collectorUid: 0, targetUid: input.targetIdentity.uid, targetGid: input.targetIdentity.gid, targetEffectiveCapabilities: "0", noNewPrivileges: true };
      }
      if(input.traceOwnedFiles){
        if(!input.targetIdentity||!child.pid)throw new Error('File tracing requires the protected owned debugger child.');
        fileTrace=await (await import('./attached-file-trace.js')).attachOwnedFileTrace(child.pid,input.targetIdentity.uid);
      }
      socket = new WebSocket(url);
      let pauses = Promise.resolve();
      socket.addEventListener("message", event => {
        try {
          const message = JSON.parse(String(event.data));
          if (typeof message.id === "number") {
            const waiter = pending.get(message.id); if (!waiter) return;
            pending.delete(message.id);
            if (message.error) waiter.reject(new Error(`Debugger RPC failed: ${message.error.message}`)); else waiter.resolve(message.result);
          } else if (message.method === "Debugger.scriptParsed") scriptUrls.set(message.params.scriptId, message.params.url);
          else if (message.method === "Runtime.exceptionThrown") {
            const detail = message.params?.exceptionDetails;
            if (detail && exceptions.length < 20) exceptions.push({
              text: String(detail.text ?? "").slice(0, 2000),
              ...(typeof detail.exception?.description === "string" ? { description: detail.exception.description.slice(0, 8000) } : {}),
              ...(typeof detail.url === "string" ? { url: detail.url.slice(0, 2000) } : {}),
              ...(Number.isSafeInteger(detail.lineNumber) ? { lineNumber: detail.lineNumber } : {}),
            });
          }
          else if (message.method === "Debugger.paused") { pauses = pauses.then(() => pause(message.params)); void pauses.catch(fail); }
        } catch (error) { fail(error); }
      });
      socket.addEventListener("error", () => fail(new Error("Owned debugger connection failed.")));
      socket.addEventListener("close", () => { if (state.phase !== "finished" && !incompleteShutdown) fail(new Error("Owned debugger connection closed before observation completed.")); });
      await new Promise<void>(resolve => socket!.addEventListener("open", () => resolve(), { once: true }));
      await rpc("Debugger.enable"); await rpc("Profiler.enable"); await rpc("Runtime.enable");
      if (input.profileStartup) {await rpc('Profiler.setSamplingInterval',{interval:10_000});await rpc('Profiler.start');profileStarted=true;}
      await rpc("Runtime.runIfWaitingForDebugger");
      const exitCode = await exited;
      await outputClosed;
      await pauses;
      if (incompleteShutdown) throw new Error("Owned child reached debugger shutdown before completing its invocation window.");
      if (exitCode !== 0 || state.phase !== "finished" || !observed) throw new Error("Owned child did not complete its invocation window successfully.");
      const attachedFileTrace=fileTrace?await fileTrace.finish():undefined;
      return { schemaVersion: 1 as const, collector: "external-node-inspector@1" as const, claim: "invocation-window-callable-counts" as const,
        entrySha256, beginLine: input.beginLine, endLine: input.endLine, scripts: observed, stdout, stderr, exitCode, ...(processIsolation ? { processIsolation } : {}),
        ...(startupProfile ? {startupProfile} : {}),
        ...(attachedFileTrace ? {attachedFileTrace} : {}),
        ...(emissions.size ? { loaderEmissions: [...emissions.values()] } : {}),
        ...(wire ? { postgresWire: wire.observation() } : {}),
        ...(input.returnSources ? { returnObservation: { claim: "return-breakpoint-values" as const, scopePaths: [...input.returnSources].sort(), records: returnRecords } } : {}),
        ...(input.callSources ? { callObservation: { claim: "call-site-breakpoint-hits-not-dispatch-attribution" as const, scopePaths: [...input.callSources].sort(), installedSites: installedCallSites, records: callRecords } } : {}) };
    })()]);
  } catch (error) {
    await captureStartupProfile();
    const reason = error instanceof Error ? error.message : String(error);
    const transport = wire?.observation();
    throw new Error(`${reason}\nOwned debugger failure diagnostics: ${JSON.stringify({
      certifies: false, phase: state.phase, initialPause: state.initialPause,
      parsedScripts: scriptUrls.size, pendingRpcCount: pending.size,
      ...(startupProfile ? {startupProfile} : {}),
      exceptions,
      childExitCode: child.exitCode, childSignal: child.signalCode,
      ...(transport ? { postgresTransport: {
        sessionCount: transport.sessions.length,
        boundaries: transport.boundaries,
        gaps: transport.gaps,
        sessions: transport.sessions.map(session => ({
          id: session.id, closed: session.closed,
          frontendBytes: session.frontendBytes, backendBytes: session.backendBytes,
          eventCount: session.events.length, gaps: session.gaps,
        })),
      } } : {}),
      stdoutTail: stdout.slice(-20_000), stderrTail: stderr.slice(-20_000),
    })}`);
  } finally {
    clearTimeout(timer); input.signal?.removeEventListener("abort", abort);
    socket?.close();
    for (const waiter of pending.values()) waiter.reject(new Error("Owned debugger observation ended."));
    pending.clear();
    if (child.exitCode === null && child.signalCode === null) {
      try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* exit can race cleanup */ }
      await exited.catch(() => null);
    }
    await fileTrace?.dispose();
    await wire?.close();
  }
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
