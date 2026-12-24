import net from "node:net";
import http from "node:http";
import { TcpMultiplexer, TCP_MULTIPLEX_RELAY } from "@thewrkr/worlds-worker/network/tcp-multiplex";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { identifier, digest, digestFile } from "@thewrkr/worlds-store/core/persistence";
import { localDockerSocket } from "@thewrkr/worlds-worker/container/docker-endpoint";
const execFileAsync = promisify(execFile);
export const OCI_HELPER_RESOURCES = Object.freeze({
  gateway: Object.freeze({ cpu: 0.5, memoryMb: 128 }),
  egress: Object.freeze({ cpu: 0.5, memoryMb: 128 }),
  archive: Object.freeze({ cpu: 0.5, memoryMb: 128 }),
});
const helperResourceArgs = (kind) => ["--cpus", String(OCI_HELPER_RESOURCES[kind].cpu), "--memory", `${OCI_HELPER_RESOURCES[kind].memoryMb}m`, "--memory-swap", `${OCI_HELPER_RESOURCES[kind].memoryMb}m`];
async function localEngineRequest(socketPath, method, resource, body, signal, timeoutMs) {
  return await new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = http.request({socketPath, path: resource, method, signal, timeout: timeoutMs,
      headers: payload ? {'content-type':'application/json','content-length':String(payload.length)} : {}}, response => {
      const chunks = []; let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { request.destroy(new Error('Docker Engine reply exceeds limit')); return; }
        chunks.push(chunk);
      });
      response.once('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) { reject(new Error(`Docker Engine ${method} returned ${response.statusCode}`)); return; }
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null); }
        catch { reject(new Error('Docker Engine returned invalid JSON')); }
      });
      response.once('error', reject);
    });
    request.once('timeout', () => request.destroy(new Error('Docker Engine request timed out')));
    request.once('error', reject);
    if (payload) request.end(payload); else request.end();
  });
}
export class DockerBackend {
  constructor({
    binary = "docker",
    helperImage,
    egressProxyImage,
    context = process.env.WORLDS_DOCKER_CONTEXT,
    timeoutMs = 120000,
    maxArchiveBytes = 8 * 1024 ** 3,
  } = {}) {
    this.binary = binary;
    if (context !== undefined && (typeof context !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(context))) throw new Error("Invalid Docker context");
    this.context = context;
    this.helperImage = helperImage;
    this.egressProxyImage = egressProxyImage;
    this.timeoutMs = timeoutMs;
    if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) throw new Error("Invalid archive byte ceiling");
    Object.defineProperty(this, "maxArchiveBytes", { value: maxArchiveBytes, enumerable: true });
    this.gateways = new Map();
    this.archiveSlots = new Map();
  }
  commandArgs(args) { return this.context ? ["--context", this.context, ...args] : args; }
  async identity() {
    const id = (await this.run(["info", "--format", "{{.ID}}"])).trim();
    if (!id || id.length > 256 || /[\s\0]/.test(id)) throw new Error("Docker engine identity unavailable");
    return { kind: "docker-engine", id };
  }
  /** Linux Engine API 1.42+ sets ConsoleSize at create time, before the image
   * entry runs. The exact reviewed entry remains PID 1, including for images
   * without a shell. This route is intentionally limited to the local Docker
   * engine and one owned process-world container. */
  async createOwnedTerminalContainer({name,image,entry,environment,workdir,memoryMiB,cpus,leaseLabel,rows,columns,signal}) {
    if (!/^pw-assurance-process-world-[a-f0-9-]{36}$/u.test(name)||!/^sha256:[a-f0-9]{64}$/u.test(image)
      ||!Array.isArray(entry)||!entry.length||entry.some(value=>typeof value!=='string'||!value||value.includes('\0'))
      ||!environment||typeof environment!=='object'||Array.isArray(environment)||Object.entries(environment).some(([key,value])=>!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)||typeof value!=='string'||value.includes('\0'))
      ||typeof workdir!=='string'||!workdir.startsWith('/')||!Number.isSafeInteger(memoryMiB)||memoryMiB<1||memoryMiB>16384
      ||typeof cpus!=='number'||!Number.isFinite(cpus)||cpus<=0||cpus>64
      ||typeof leaseLabel!=='string'||!/^dev\.worlds\.assurance-lease=[a-f0-9-]{36}$/u.test(leaseLabel)
      ||!Number.isSafeInteger(rows)||rows<1||rows>100||!Number.isSafeInteger(columns)||columns<1||columns>240)
      throw new Error('Owned terminal container request is invalid');
    const contextHost = JSON.parse(await this.run(['context','inspect','--format','{{json .Endpoints.docker.Host}}'],{signal}));
    const socketPath = localDockerSocket(contextHost);
    if (!socketPath) throw new Error('Owned terminal sizing requires a local Docker Unix socket or Windows named pipe');
    const version = await localEngineRequest(socketPath,'GET','/version',undefined,signal,this.timeoutMs);
    const api = version?.ApiVersion;
    const match = typeof api==='string' ? /^(\d+)\.(\d+)$/u.exec(api) : null;
    if (!match||Number(match[1])<1||Number(match[1])===1&&Number(match[2])<42) throw new Error('Docker Engine API 1.42 or newer is required for pre-start terminal size');
    const info = await localEngineRequest(socketPath,'GET','/info',undefined,signal,this.timeoutMs);
    if (info?.OSType!=='linux'||info?.ID!==(await this.identity()).id) throw new Error('Docker CLI and local Engine API do not identify the same Linux daemon');
    const [labelKey,labelValue] = leaseLabel.split('=');
    const memory = memoryMiB * 1024 * 1024;
    const configuration = {Image:image,Entrypoint:[entry[0]],Cmd:entry.slice(1),Env:Object.entries(environment).map(([key,value])=>`${key}=${value}`),
      WorkingDir:workdir,OpenStdin:true,AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:true,Labels:{[labelKey]:labelValue},
      HostConfig:{NetworkMode:'none',Memory:memory,MemorySwap:memory,NanoCpus:Math.round(cpus*1_000_000_000),PidsLimit:256,
        CapDrop:['ALL'],SecurityOpt:['no-new-privileges'],ConsoleSize:[rows,columns]}};
    const created = await localEngineRequest(socketPath,'POST',`/v${api}/containers/create?name=${encodeURIComponent(name)}`,configuration,signal,this.timeoutMs);
    if (typeof created?.Id!=='string'||!/^[a-f0-9]{64}$/u.test(created.Id)) throw new Error('Docker Engine did not return an immutable container identity');
    return created.Id;
  }
  resourceOverhead(plan) {
    const kinds = [];
    if (plan.components.some(component => component.ports?.length)) kinds.push("gateway");
    if (plan.egress?.mode === "allowlist") kinds.push("egress");
    if (plan.components.some(component => component.volumes?.length)) kinds.push("archive");
    const helpers = kinds.map(kind => ({ kind, ...OCI_HELPER_RESOURCES[kind] }));
    return { cpu: helpers.reduce((sum, item) => sum + item.cpu, 0), memoryMb: helpers.reduce((sum, item) => sum + item.memoryMb, 0), helpers };
  }
  capabilities() {
    return {
      backend: "docker-oci",
      isolationClasses: ["trusted-product"],
      features: [
        "oci",
        "private-network",
        "automatic-ports",
        "resource-limits",
        "exec",
        "interactive-pty",
        "volume-checkpoint",
        "verified-destruction",
        "stable-engine-identity",
      ],
      egress: this.egressProxyImage ? "allowlisted-tls-connect" : "deny-only",
      snapshot: "cold-volumes",
      maxArchiveBytes: this.maxArchiveBytes,
      hostileCode: false,
    };
  }
  async run(args, options = {}) {
    try {
      const { includeStderr = false, discardOutput = false, tailOutput = false, ...execOptions } = options;
      if (discardOutput || tailOutput) {
        // Long healthy BuildKit streams must not be retained in the Node heap.
        // Keep only the diagnostic tail and preserve timeout/abort behavior.
        const output = await new Promise((resolve, reject) => {
          const child = spawn(this.binary, this.commandArgs(args), { stdio: ['ignore', tailOutput ? 'pipe' : 'ignore', 'pipe'] });
          let stdout = '', stderr = '', settled = false;
          const fail = error => { if (!settled) { settled = true; reject(error); } };
          const finish = code => { if (settled) return; if (code === 0) { settled = true; resolve((includeStderr ? stdout + stderr : stdout).trim()); } else fail(Object.assign(new Error(`exit ${code}`), { stderr })); };
          const timer = setTimeout(() => { child.kill('SIGTERM'); fail(Object.assign(new Error('command timeout'), { stderr })); }, execOptions.timeout ?? this.timeoutMs);
          const abort = () => { child.kill('SIGTERM'); fail(Object.assign(new Error('command aborted'), { stderr })); };
          child.stdout?.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-65536); });
          child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-8192); });
          child.once('error', fail);
          child.once('close', code => { clearTimeout(timer); execOptions.signal?.removeEventListener('abort', abort); finish(code); });
          if (execOptions.signal?.aborted) abort(); else execOptions.signal?.addEventListener('abort', abort, { once: true });
        });
        return tailOutput ? output : '';
      }
      const { stdout, stderr } = await execFileAsync(this.binary, this.commandArgs(args), {
        timeout: this.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        ...execOptions,
      });
      return (includeStderr ? stdout + stderr : stdout).trim();
    } catch (e) {
      const error = new Error(
        `OCI command ${args[0]} failed: ${(e.stderr || e.message).slice(0, 8192)}`,
      );
      error.cause = e;
      throw error;
    }
  }
  async readStdoutBytes(args, { timeout = this.timeoutMs, maxBytes = 16 * 1024 * 1024 } = {}) {
    if (!Array.isArray(args) || args.some(value => typeof value !== 'string' || !value || value.includes('\0'))) throw new Error('Invalid OCI stdout command');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) throw new Error('Invalid OCI stdout byte limit');
    return await new Promise((resolve, reject) => {
      const child = spawn(this.binary, this.commandArgs(args), { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = []; let total = 0, stderr = '', settled = false;
      const fail = error => { if (!settled) { settled = true; child.kill('SIGTERM'); reject(error); } };
      const timer = setTimeout(() => fail(new Error('OCI stdout command timeout')), timeout);
      child.stdout.on('data', chunk => { const bytes = Buffer.from(chunk); total += bytes.length; if (total > maxBytes) fail(new Error('OCI stdout bytes exceed limit')); else chunks.push(bytes); });
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
      child.once('error', fail);
      child.once('close', code => { clearTimeout(timer); if (settled) return; if (code === 0) { settled = true; resolve(Buffer.concat(chunks)); } else fail(new Error(`OCI stdout command failed: ${stderr || `exit ${code}`}`)); });
    });
  }
  /** Runs a command and returns its stdout and stderr bytes separately, each bounded.
   * `input` is written to its stdin; `anyExit` returns the exit code instead of failing on it. */
  async readStreams(args, { timeout = this.timeoutMs, maxBytes = 16 * 1024 * 1024, input, anyExit = false } = {}) {
    if (!Array.isArray(args) || args.some(value => typeof value !== 'string' || !value || value.includes('\0'))) throw new Error('Invalid OCI stream command');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) throw new Error('Invalid OCI stream byte limit');
    return await new Promise((resolve, reject) => {
      if (input !== undefined && !Buffer.isBuffer(input)) { reject(new Error('Invalid OCI stream input')); return; }
      const child = spawn(this.binary, this.commandArgs(args), { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      let inputWriteCompleted = input === undefined;
      if (input !== undefined) {
        child.stdin.once('finish', () => { inputWriteCompleted = true; });
        child.stdin.once('error', () => { inputWriteCompleted = false; });
        child.stdin.end(input);
      }
      const streams = { stdout: [], stderr: [] }, totals = { stdout: 0, stderr: 0 }; let settled = false;
      const fail = error => { if (!settled) { settled = true; child.kill('SIGTERM'); reject(error); } };
      const timer = setTimeout(() => fail(new Error('OCI stream command timeout')), timeout);
      for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => { const bytes = Buffer.from(chunk); totals[name] += bytes.length; if (totals[name] > maxBytes) fail(new Error(`OCI ${name} bytes exceed limit`)); else streams[name].push(bytes); });
      child.once('error', fail);
      child.once('close', code => { clearTimeout(timer); if (settled) return; if (code === 0 || anyExit) { settled = true; resolve({ stdout: Buffer.concat(streams.stdout), stderr: Buffer.concat(streams.stderr), code, inputWriteCompleted }); } else fail(new Error(`OCI stream command failed: exit ${code}`)); });
    });
  }
  /** Attach to an owned TTY and send each literal input only after its exact
   * prompt bytes have appeared. The transcript is bounded and byte offsets
   * are retained for independent receipt validation. */
  async readTerminal(args, {steps, timeout = this.timeoutMs, maxBytes = 1024 * 1024, signal} = {}) {
    if (!Array.isArray(args) || args.some(value => typeof value !== 'string' || !value || value.includes('\0')) || !Array.isArray(steps) || steps.length < 1 || steps.length > 64 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024)
      throw new Error('Invalid OCI terminal command');
    return await new Promise((resolve, reject) => {
      const child = spawn(this.binary, this.commandArgs(args), {stdio: ['pipe', 'pipe', 'pipe']});
      const chunks = [], observed = []; let output = Buffer.alloc(0), stderr = '', cursor = 0, index = 0, writtenSteps = 0, settled = false;
      const fail = error => { if (!settled) { settled = true; child.kill('SIGTERM'); reject(error); } };
      const abort = () => fail(new Error('OCI terminal command aborted'));
      const timer = setTimeout(() => fail(new Error('OCI terminal command timeout')), timeout);
      const advance = () => {
        if (index >= steps.length) return;
        const wanted = Buffer.from(steps[index].waitFor, 'utf8');
        const matchedStart = output.indexOf(wanted, cursor);
        if (matchedStart < 0) return;
        const matchedEnd = matchedStart + wanted.length;
        const send = Buffer.from(steps[index].send, 'utf8');
        observed.push({matchedStart, matchedEnd, outputAtSend: output.length});
        // A subsequent prompt must appear after this send, even if an earlier
        // output chunk happened to contain the same bytes already.
        cursor = output.length; index += 1;
        child.stdin.write(send, error => { if (error) fail(error); else writtenSteps += 1; });
      };
      child.stdout.on('data', chunk => {
        if (settled) return;
        const bytes = Buffer.from(chunk);
        if (output.length + bytes.length > maxBytes) { fail(new Error('OCI terminal output exceeds limit')); return; }
        chunks.push(bytes); output = Buffer.concat(chunks); advance();
      });
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
      child.stdin.on('error', error => { if (!settled) fail(error); });
      child.once('error', fail);
      child.once('close', code => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (settled) return;
        if (index !== steps.length) { fail(new Error(`OCI terminal ended before step ${index + 1} matched`)); return; }
        if (code !== 0 && stderr) { fail(new Error(`OCI terminal attach failed: ${stderr}`)); return; }
        settled = true; resolve({stdout: output, stderr: Buffer.from(stderr), code, steps: observed, inputWriteCompleted: writtenSteps === steps.length});
      });
      if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, {once: true});
    });
  }
  async writeStdin(args, bytes, { timeout = this.timeoutMs, signal } = {}) {
    if (!Array.isArray(args) || args.some(value => typeof value !== 'string' || !value || value.includes('\0'))) throw new Error('Invalid OCI stdin command');
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 16 * 1024 * 1024) throw new Error('Invalid OCI stdin bytes');
    signal?.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = spawn(this.binary, this.commandArgs(args), { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '', settled = false;
      const fail = error => { if (!settled) { settled = true; reject(error); } };
      const abort = () => { child.kill('SIGTERM'); fail(signal.reason ?? new Error('OCI stdin command aborted')); };
      const timer = setTimeout(() => { child.kill('SIGTERM'); fail(new Error('OCI stdin command timeout')); }, timeout);
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
      child.once('error', fail);
      child.once('close', code => { clearTimeout(timer); signal?.removeEventListener('abort', abort); if (settled) return; if (code === 0) { settled = true; resolve(); } else fail(new Error(`OCI stdin command failed: ${stderr || `exit ${code}`}`)); });
      child.stdin.once('error', fail);
      if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, {once:true});
      child.stdin.end(bytes);
    });
  }
  /** Flatten a container into a new image without materializing its rootfs on
   * the host. Both Docker commands are owned here so aborts and failures stop
   * both sides of the pipe. The caller still audits the derived image archive. */
  async importContainerRootfs(container, changes, tag, { signal, timeout = 1800000, maxBytes = 32 * 1024 ** 3 } = {}) {
    if (typeof container !== 'string' || !/^worlds-sanitize-[a-f0-9-]{36}$/.test(container) ||
        typeof tag !== 'string' || !/^worlds[-/:a-zA-Z0-9_.]+$/.test(tag) ||
        !Array.isArray(changes) || changes.some(value => typeof value !== 'string' || value.includes('\0')) ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
        !Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 1800000) throw new Error('Invalid sanitized image stream');
    signal?.throwIfAborted();
    const exporter = spawn(this.binary, this.commandArgs(['export', container]), { stdio: ['ignore', 'pipe', 'pipe'] });
    const importer = spawn(this.binary, this.commandArgs(['image', 'import', ...changes, '-', tag]), { stdio: ['pipe', 'pipe', 'pipe'] });
    let error, exported = 0, exportTail = '', importTail = '', importOutput = '';
    const stop = cause => {
      error ??= cause;
      exporter.kill('SIGKILL');
      importer.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop(new Error('Sanitized image stream timed out')), timeout);
    const abort = () => stop(new Error('Sanitized image stream aborted'));
    signal?.addEventListener('abort', abort, { once: true });
    exporter.stderr.on('data', chunk => { exportTail = (exportTail + String(chunk)).slice(-8192); });
    importer.stderr.on('data', chunk => { importTail = (importTail + String(chunk)).slice(-8192); });
    importer.stdout.on('data', chunk => { importOutput = (importOutput + String(chunk)).slice(-8192); });
    const completion = child => new Promise(resolve => {
      child.once('error', cause => { stop(cause); resolve(-1); });
      child.once('close', code => resolve(code));
    });
    const exportDone = completion(exporter), importDone = completion(importer);
    exporter.stdout.on('data', chunk => {
      exported += chunk.length;
      if (exported > maxBytes) stop(new Error('Sanitized rootfs stream exceeds byte limit'));
    });
    exporter.stdout.pipe(importer.stdin);
    importer.stdin.on('error', cause => stop(cause));
    try {
      const [exportCode, importCode] = await Promise.all([exportDone, importDone]);
      if (error) throw error;
      if (exportCode !== 0 || importCode !== 0) throw new Error(`Sanitized image stream failed: ${(exportTail || importTail || `export ${exportCode}, import ${importCode}`).slice(-8192)}`);
      if (exported < 1 || !/^sha256:[a-f0-9]{64}$/m.test(importOutput.trim())) throw new Error('Sanitized image import identity unavailable');
      return importOutput.trim();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      exporter.stdout.unpipe(importer.stdin);
    }
  }
  /** Stream a created container's file system export into `consume(stream)`
   * and return its result. The export stops when the consumer fails, the
   * signal aborts or `timeout` passes; it never lands on the host. */
  async readContainerExport(container, consume, { signal, timeout = 600000 } = {}) {
    if (typeof container !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container) || typeof consume !== 'function' || !Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 1800000) throw new Error('Invalid container export');
    signal?.throwIfAborted();
    const exporter = spawn(this.binary, this.commandArgs(['export', container]), { stdio: ['ignore', 'pipe', 'pipe'] });
    let failure, tail = '';
    const stop = cause => { failure ??= cause; exporter.kill('SIGKILL'); exporter.stdout.destroy(); };
    const timer = setTimeout(() => stop(new Error('Container export timed out')), timeout);
    const abort = () => stop(new Error('Container export aborted'));
    signal?.addEventListener('abort', abort, { once: true });
    exporter.stderr.on('data', chunk => { tail = (tail + String(chunk)).slice(-8192); });
    const exited = new Promise(resolve => { exporter.once('error', cause => { stop(cause); resolve(-1); }); exporter.once('close', resolve); });
    try {
      let result;
      try { result = await consume(exporter.stdout); } catch (error) { stop(error); }
      const code = await exited;
      if (failure) throw failure;
      if (code !== 0) throw new Error(`Container export failed: ${tail || `exit ${code}`}`);
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  async available() {
    return JSON.parse(
      await this.run(["version", "--format", "{{json .Server}}"]),
    );
  }
  async resolve(image, { platform } = {}) {
    if (typeof image !== "string" || image.startsWith("-"))
      throw new Error("Invalid image reference");
    if (platform !== undefined && (typeof platform !== "string" || !/^[a-z0-9]+\/[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/.test(platform))) throw new Error("Invalid image platform");
    const data = JSON.parse(await this.run(["image", "inspect", ...(platform ? ["--platform", platform] : []), image]));
    return data[0].Id;
  }
  async artifactInfo(image, { platform } = {}) {
    const data = JSON.parse(await this.run(["image", "inspect", ...(platform ? ["--platform", platform] : []), image]))[0];
    return {
      imageId: data.Id,
      repoDigests: data.RepoDigests ?? [],
      os: data.Os ?? null,
      architecture: data.Architecture ?? null,
      sourceRevision:
        data.Config.Labels?.["org.opencontainers.image.revision"] ?? null,
      sourceDigest: data.Config.Labels?.["dev.worlds.source"] ?? null,
      protocolRuntimeSource: data.Config.Labels?.["dev.worlds.protocol-runtime-source"] ?? null,
      protocolRuntimeDockerfile: data.Config.Labels?.["dev.worlds.protocol-runtime-dockerfile"] ?? null,
    };
  }
  async inventory(worldId) {
    identifier(worldId);
    const filter = `label=dev.worlds.world=${worldId}`;
    return {
      containers: lines(await this.run(["ps", "-aq", "--filter", filter])),
      networks: lines(
        await this.run(["network", "ls", "-q", "--filter", filter]),
      ),
      volumes: lines(
        await this.run(["volume", "ls", "-q", "--filter", filter]),
      ),
    };
  }
  async network(worldId, { egress } = {}) {
    const network = await this.run([
      "network",
      "create",
      "--internal",
      "--label",
      `dev.worlds.world=${worldId}`,
      `pw-${worldId}`,
    ]);
    if (egress?.mode === "allowlist") {
      if (
        !this.egressProxyImage ||
        !/^(?:[a-zA-Z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(
          this.egressProxyImage,
        )
      )
        throw new Error("Pinned egress proxy image required");
      await this.resolve(this.egressProxyImage);
      await this.run([
        "network",
        "create",
        "--label",
        `dev.worlds.world=${worldId}`,
        `pw-${worldId}-egress`,
      ]);
      const proxy = await this.run([
        "create",
        "--name",
        `pw-${worldId}-egress`,
        "--label",
        `dev.worlds.world=${worldId}`,
        "--network",
        `pw-${worldId}-egress`,
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        ...helperResourceArgs("egress"),
        "--pids-limit",
        "64",
        "--env",
        `WORLDS_EGRESS_ALLOWLIST=${JSON.stringify(egress.destinations)}`,
        this.egressProxyImage,
      ]);
      await this.run([
        "network",
        "connect",
        "--alias",
        "pw-egress",
        `pw-${worldId}`,
        proxy,
      ]);
      await this.start(proxy);
      let ready = false;
      for (let i = 0; i < 30; i++) {
        const result = await this.exec(proxy, [
          "node",
          "-e",
          `const n=require('net').connect(3128,'127.0.0.1');n.on('connect',()=>{n.end();process.exit(0)});n.on('error',()=>process.exit(1));`,
        ]);
        if (result.exitCode === 0) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!ready) throw new Error("Egress proxy failed readiness");
    }
    return network;
  }
  async volume(worldId, name) {
    identifier(name);
    return this.run([
      "volume",
      "create",
      "--label",
      `dev.worlds.world=${worldId}`,
      `pw-${worldId}-${name}`,
    ]);
  }
  async create(
    worldId,
    c,
    planDigest,
    { parentWorldId, egress, componentIds = [], secretEnvFile, networkMode, checkpointMigrationDigest } = {},
  ) {
    if (checkpointMigrationDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(checkpointMigrationDigest)) throw new Error("Invalid checkpoint migration identity");
    const args = [
      "create",
      "--name",
      `pw-${worldId}-${c.id}`,
      "--label",
      `dev.worlds.world=${worldId}`,
      "--label",
      `dev.worlds.plan=${planDigest}`,
      "--network",
      networkMode === "none" ? "none" : `pw-${worldId}`,
      ...(c.platform ? ["--platform", c.platform] : []),
      ...(networkMode === "none" ? [] : ["--network-alias", c.id]),
      ...(c.networkAliases ?? []).flatMap(alias => ["--network-alias", alias]),
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--pids-limit",
      String(c.resources?.pids ?? 128),
      "--memory",
      `${c.resources?.memoryMb ?? 256}m`,
      "--memory-swap",
      `${c.resources?.memoryMb ?? 256}m`,
      "--cpus",
      String(c.resources?.cpus ?? 1),
      "--tmpfs",
      `/tmp:rw,nosuid,nodev,size=${(c.resources?.tmpfsMb ?? 64) * 1024 * 1024}`,
      // Some runtimes ignore HOME and resolve root's directory from /etc/passwd.
      // Keep that incidental state ephemeral too; this does not make the image
      // layer or any repository mount writable.
      "--tmpfs",
      "/root:rw,nosuid,nodev,size=16777216",
      "--log-driver",
      "local",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=2",
    ];
    if (egress?.mode === "allowlist") {
      args.push(
        "--env",
        "HTTPS_PROXY=http://pw-egress:3128",
        "--env",
        "https_proxy=http://pw-egress:3128",
        "--env",
        `NO_PROXY=${["localhost", "127.0.0.1", ...componentIds].join(",")}`,
      );
    }
    if (c.init === true) args.push("--init");
    if (secretEnvFile) args.push("--env-file", secretEnvFile);
    if (c.user) args.push("--user", c.user);
    for (const [key, value] of Object.entries(c.env ?? {}))
      args.push("--env", `${key}=${value}`);
    // A read-only root also makes the image's inherited HOME unusable for
    // ordinary runtimes (Node/Vitest, Python/pip, JVM tools, browser helpers,
    // and many CLIs create cache or state below it before application code
    // starts). Keep all such incidental process state inside the already
    // cgroup-bounded, worker-owned /tmp tmpfs. These are worker policy values,
    // deliberately emitted after component env so repository configuration
    // cannot turn an ephemeral sandbox home into a persistent or host path.
    args.push("--env", "HOME=/tmp/worlds-home");
    args.push("--env", "XDG_CACHE_HOME=/tmp/worlds-home/.cache");
    args.push("--env", "XDG_CONFIG_HOME=/tmp/worlds-home/.config");
    args.push("--env", "XDG_DATA_HOME=/tmp/worlds-home/.local/share");
    args.push("--env", `WORLDS_WORLD_ID=${worldId}`);
    args.push("--env", `WORLDS_CHECKPOINT_MIGRATION_DIGEST=${checkpointMigrationDigest ?? ""}`);
    // Provider cells reject restored volumes unless the runtime asserts this
    // ownership transition.  The marker is derived solely from a verified
    // parent checkpoint and the owned provider contract component; repositories
    // cannot opt themselves into a restore scope.
    if (parentWorldId && typeof c.env?.WORLDS_PROVIDER_CONTRACT === 'string')
      args.push("--env", "WORLDS_PROVIDER_RESTORE=owned-volume");
    if (parentWorldId)
      args.push(
        "--env",
        `WORLDS_PARENT_WORLD_ID=${identifier(parentWorldId)}`,
      );
    // Internal bridge networks deliberately have no published host ports.
    for (const v of c.volumes ?? [])
      args.push(
        "--mount",
        `type=volume,src=pw-${worldId}-${v.name},dst=${v.mountPath}${v.readOnly ? ",readonly" : ""}`,
      );
    if (c.entrypoint?.length) {
      args.push("--entrypoint", c.entrypoint[0]);
    }
    args.push(c.image, ...(c.entrypoint?.slice(1) ?? []), ...(c.command ?? []));
    return this.run(args);
  }
  async migrateCheckpointStep(worldId, step, planDigest, {timeoutMs, parentWorldId, onAllocated}) {
    const component = {id: 'migration-' + step.id, image: step.image, user: step.user,
      entrypoint: step.entrypoint, command: step.command, resources: step.resources,
      volumes: step.volumes.map(v => ({...v, mountPath: '/migration/' + v.name}))};
    let containerId, output, state, cleanupVerified = false;
    try {
      containerId = await this.create(worldId, component, planDigest, {parentWorldId, networkMode: 'none'});
      onAllocated(containerId);
      // A one-shot process; no shell injection, retries, host mounts or network.
      output = await this.run(['start', '--attach', containerId], {timeout: timeoutMs, maxBuffer: 1048576});
      state = (await this.inspect(containerId)).State;
      if (state.Running) throw new Error('Migration process is still running');
    } catch { throw new Error('Checkpoint migration process did not finish cleanly'); } finally {
      if (containerId) {
        await this.run(['rm', '--force', containerId]);
        cleanupVerified = !(await this.run(['ps', '-aq', '--filter', 'id=' + containerId])).trim();
      }
    }
    return {exitCode: state.ExitCode, stdoutDigest: digest(output), stdoutBytes: Buffer.byteLength(output), cleanupVerified};
  }
  async start(id) {
    // Startup is an allocation boundary.  Do not allow an unavailable emulator
    // or runtime to strand a world behind the backend's broad command timeout.
    await this.run(["start", id], { timeout: Math.min(this.timeoutMs, 30000) });
  }
  async stop(id) {
    await this.run(["stop", "--time", "10", id]);
  }
  async inspect(id) {
    return JSON.parse(await this.run(["inspect", id]))[0];
  }
  async endpoints(id, ports) {
    if (!ports?.length) return {};
    if (
      !this.helperImage ||
      !/^(?:[a-zA-Z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(this.helperImage)
    )
      throw new Error(
        "Pinned helperImage with node and tar required for private-network gateway",
      );
    let stage = "target-inspection", worldId, gatewayName, relayChild;
    try {
    const data = await this.inspect(id);
    worldId = data.Config.Labels["dev.worlds.world"];
    gatewayName = `pw-${worldId}-gateway`;
    let gateway = this.gateways.get(worldId);
    if (!gateway) {
      const name = gatewayName;
      stage = "gateway-container-start";
      await this.run([
        "run",
        "-d",
        "--name",
        name,
        "--label",
        `dev.worlds.world=${worldId}`,
        "--network",
        `pw-${worldId}`,
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--user",
        "65534",
        ...helperResourceArgs("gateway"),
        "--pids-limit",
        "128",
        "--entrypoint",
        "sleep",
        this.helperImage,
        "infinity",
      ]);
      stage = "relay-process-start";
      const child = spawn(this.binary, this.commandArgs(["exec", "-i", name, "node", "--max-old-space-size=48", "-e", TCP_MULTIPLEX_RELAY]), { stdio: ["pipe", "pipe", "pipe"] });
      relayChild = child;
      gateway = { name, servers: [], multiplexer: new TcpMultiplexer(child) };
      this.gateways.set(worldId, gateway);
      stage = "relay-ready";
      await gateway.multiplexer.ready;
    } else {
      relayChild = gateway.multiplexer.child;
    }
    stage = "host-listener";
    const result = {};
    for (const p of ports) {
      const server = net.createServer({ allowHalfOpen: true, highWaterMark: 16384 }, (socket) => {
        gateway.multiplexer.open(socket, { host: data.Name.slice(1), port: p.containerPort });
      });
      server.maxConnections = 64;
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      gateway.servers.push(server);
      result[p.name] = {
        host: "127.0.0.1",
        port: server.address().port,
        containerPort: p.containerPort,
        transport: "owned-exec-tcp-gateway",
      };
    }
    return result;
    } catch (error) {
      let gatewayState = null;
      if (gatewayName && worldId) try {
        const observed = await this.inspect(gatewayName);
        if (observed.Config?.Labels?.["dev.worlds.world"] === worldId) {
          const running = observed.State?.Running === true;
          gatewayState = { running, exitCode: running ? null : observed.State?.ExitCode ?? null, oomKilled: observed.State?.OOMKilled === true };
        }
      } catch {}
      const failure = new Error("Owned private-network gateway endpoint unavailable", { cause: error });
      failure.code = "GATEWAY_ENDPOINT_UNAVAILABLE";
      failure.details = { stage, ...(gatewayState ? { gatewayState } : {}),
        relayProcess: relayChild ? { exitCode: relayChild.exitCode, signalCode: relayChild.signalCode } : null,
        failureDigest: digest(String(error?.message ?? error)) };
      throw failure;
    }
  }
  async closeGateway(worldId) {
    const gateway = this.gateways.get(worldId);
    if (!gateway) return;
    await gateway.multiplexer.stop();
    await Promise.all(
      gateway.servers.map(
        (server) => new Promise((resolve) => server.close(resolve)),
      ),
    );
    this.gateways.delete(worldId);
  }

  gatewayDiagnostics(worldId, host) {
    return this.gateways.get(worldId)?.multiplexer.diagnostics(host) ?? null;
  }

  async exec(id, argv, { timeoutMs = 30000 } = {}) {
    if (
      !Array.isArray(argv) ||
      !argv.length ||
      argv.some((x) => typeof x !== "string" || x.includes("\0"))
    )
      throw new Error("exec requires argv");
    const start = performance.now();
    try {
      const { stdout, stderr } = await execFileAsync(
        this.binary,
        this.commandArgs(["exec", id, ...argv]),
        { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      );
      return {
        exitCode: 0,
        stdout,
        stderr,
        durationMs: performance.now() - start,
      };
    } catch (e) {
      if (e.killed || typeof e.code !== "number") {
        const error = new Error("Exec timed out or runtime unavailable");
        // Keep a small, transport-neutral classification for the coordinator.
        // The coordinator redacts and bounds any command output before it is
        // persisted in a world failure record.
        error.execution = {
          kind: e.killed || e.signal === "SIGTERM" ? "timeout" : "runtime-unavailable",
          timeoutMs,
          durationMs: performance.now() - start,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? "",
        };
        throw error;
      }
      return {
        exitCode: e.code,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
        durationMs: performance.now() - start,
      };
    }
  }
  async logs(id) {
    try {
      const { stdout, stderr } = await execFileAsync(
        this.binary,
        this.commandArgs(["logs", "--tail", "200", id]),
        { timeout: 10000, maxBuffer: 1024 * 1024 },
      );
      return (stdout + stderr).slice(-1024 * 1024);
    } catch (e) {
      return (e.stdout ?? "") + (e.stderr ?? e.message);
    }
  }
  async destroy(worldId) {
    await this.closeGateway(worldId);
    let inventory = await this.inventory(worldId);
    for (const id of inventory.containers)
      await this.run(["rm", "-f", "-v", id]);
    for (const id of inventory.networks) await this.run(["network", "rm", id]);
    for (const id of inventory.volumes) await this.run(["volume", "rm", id]);
    inventory = await this.inventory(worldId);
    return {
      verified: Object.values(inventory).every((x) => x.length === 0),
      residue: inventory,
    };
  }
  async snapshotVolume(worldId, name, file) {
    return this.archive(worldId, name, file, false);
  }
  /** Measure a stopped world volume through the owned, pinned helper before
   * reserving snapshot storage. The result is an estimate only; archive and
   * storage ceilings remain the final enforcement points. */
  async estimateVolumeBytes(worldId, name) {
    identifier(worldId); identifier(name);
    if (!this.helperImage || !/^(?:[a-zA-Z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(this.helperImage)) throw new Error('Pinned GNU tar helper required for volume measurement');
    const output = await this.run(['run', '--rm', '--label', `dev.worlds.world=${worldId}`, '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', ...helperResourceArgs('archive'), '--pids-limit', '32', '--user', '65534', '--mount', `type=volume,src=pw-${worldId}-${name},dst=/data,readonly`, '--entrypoint', 'sh', this.helperImage, '-ceu', 'du -sk /data | cut -f1']);
    const kib = Number(String(output).trim());
    if (!Number.isSafeInteger(kib) || kib < 0 || kib > Math.floor(this.maxArchiveBytes / 1024)) throw new Error('Owned volume measurement is outside archive bounds');
    return kib * 1024;
  }
  async restoreVolume(worldId, name, file) {
    return this.archive(worldId, name, file, true);
  }
  async checkArchiveSupport(worldId) {
    return this.withArchiveSlot(worldId, () => this.checkArchiveSupportWithinSlot(worldId));
  }
  async withArchiveSlot(worldId, action) {
    const previous = this.archiveSlots.get(worldId) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    this.archiveSlots.set(worldId, current);
    await previous;
    try { return await action(); }
    finally { release(); if (this.archiveSlots.get(worldId) === current) this.archiveSlots.delete(worldId); }
  }
  async checkArchiveSupportWithinSlot(worldId) {
    if (this.verifiedArchiveImage === this.helperImage) return;
    if (!this.helperImage || !/^(?:[a-zA-Z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(this.helperImage))
      throw new Error("Pinned GNU tar helper required for volume metadata");
    const help = await this.run(["run", "--rm", "--label", `dev.worlds.world=${worldId}`, "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", ...helperResourceArgs("archive"), "--pids-limit", "32", "--user", "65534", "--entrypoint", "tar", this.helperImage, "--help"]);
    if (!help.includes("--xattrs") || !help.includes("--acls"))
      throw new Error("Snapshot helper must preserve xattrs and ACLs; use ensureHelperImage");
    this.verifiedArchiveImage = this.helperImage;
  }
  async archive(worldId, name, file, restore) {
    return this.withArchiveSlot(worldId, () => this.archiveWithinSlot(worldId, name, file, restore));
  }
  async archiveWithinSlot(worldId, name, file, restore) {
    identifier(worldId); identifier(name);
    if (restore) {
      const source = fs.lstatSync(file);
      if (!source.isFile() || source.size > this.maxArchiveBytes) throw new Error("Restore archive exceeds byte ceiling or is not a regular file");
    }
    if (
      !this.helperImage ||
      !/^(?:[a-zA-Z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(this.helperImage)
    )
      throw new Error(
        "Cold snapshots require a pinned helperImage containing tar",
      );
    await this.checkArchiveSupportWithinSlot(worldId);
    identifier(name);
    const container = `pw-${worldId}-archive-${name}`;
    const args = [
      "run",
      "--rm",
      "--name",
      container,
      "--label",
      `dev.worlds.world=${worldId}`,
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      ...helperResourceArgs("archive"),
      "--pids-limit",
      "32",
      "--cap-add",
      "DAC_OVERRIDE",
      "--cap-add",
      "CHOWN",
      "--cap-add",
      "FOWNER",
      // Metadata helper only: preserve setgid while restoring foreign numeric ownership.
      "--cap-add",
      "FSETID",
      "--user",
      "0",
      "--mount",
      `type=volume,src=pw-${worldId}-${name},dst=/data${restore ? "" : ",readonly"}`,
    ];
    if (restore) args.push("-i");
    args.push(
      "--entrypoint",
      "tar",
      this.helperImage,
      "--xattrs",
      "--xattrs-include=*",
      "--acls",
      "--numeric-owner",
      ...(restore
        ? ["-xpf", "-", "-C", "/data"]
        : ["--format=pax", "-cpf", "-", "-C", "/data", "."]),
    );
    const child = spawn(this.binary, this.commandArgs(args), { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (x) => { if (stderr.length < 4096) stderr += x.toString().slice(0, 4096 - stderr.length); });
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0
          ? resolve()
          : reject(
              new Error(`Snapshot helper failed: ${stderr.slice(0, 500)}`),
            ),
      );
    });
    // Killing the local Docker client alone can leave its attached helper
    // running.  Bound the owned helper itself, then terminate the client so
    // the stream and the caller cannot remain stuck in `snapshotting`.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.run(["rm", "-f", container]).catch(() => {});
      child.kill("SIGKILL");
    }, this.timeoutMs);
    let total = 0, created, failure, result, streaming, limitError;
    const ceiling = this.maxArchiveBytes;
    const limiter = new Transform({ transform(chunk, encoding, callback) {
      if (chunk.length > ceiling - total) { limitError = new Error(`Archive exceeds byte ceiling of ${ceiling} bytes`); limitError.code = "ARCHIVE_LIMIT"; callback(limitError); }
      else { total += chunk.length; callback(null, chunk); }
    } });
    try {
      if (restore) {
        child.stdout.resume();
        streaming = pipeline(fs.createReadStream(file), limiter, child.stdin);
        await Promise.all([streaming, done]);
      } else {
        child.stdin.end();
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const output = fs.createWriteStream(file, { flags: "wx", mode: 0o600 });
        output.once("open", fd => { const stat = fs.fstatSync(fd); created = { dev: stat.dev, ino: stat.ino }; });
        streaming = pipeline(
            child.stdout,
            limiter,
            output,
          );
        await Promise.all([streaming, done]);
      }
      result = { digest: await digestFile(file), bytes: fs.statSync(file).size };
      if (result.bytes !== total) throw new Error("Archive bytes changed during streaming");
    } catch (error) {
      // Once the ceiling fires, the helper's broken pipe is a consequence;
      // report the cause regardless of which rejection settled first.
      failure = limitError ?? error;
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done.catch(() => {});
      await streaming?.catch(() => {});
      const cleanupErrors = [];
      try {
        await this.run(["rm", "-f", container]).catch(() => {});
        let remaining = '';
        for (let attempt = 0; attempt < 20; attempt++) {
          remaining = (await this.run(["ps", "-aq", "--filter", `name=^/${container}$`])).trim();
          if (!remaining) break;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (remaining) throw new Error("Archive helper remains");
      } catch (error) { cleanupErrors.push(error); }
      if (failure && created && !restore) {
        try {
          const current = fs.lstatSync(file);
          if (!current.isFile() || current.dev !== created.dev || current.ino !== created.ino) throw new Error("Partial archive identity changed; retained for inspection");
          fs.unlinkSync(file);
        } catch (error) { if (error.code !== "ENOENT") cleanupErrors.push(error); }
      }
      if (cleanupErrors.length) failure = new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], `Archive cleanup unverified: ${cleanupErrors.map(error => error.message).join('; ')}`);
    }
    if (timedOut && !failure) failure = new Error(`Snapshot helper timed out after ${this.timeoutMs}ms`);
    if (failure) throw failure;
    return result;
  }
}
function lines(text) {
  return text.split("\n").filter(Boolean);
}
