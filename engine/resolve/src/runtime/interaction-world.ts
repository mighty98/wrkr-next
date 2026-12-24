import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { closeOwnedPrivateDockerNetwork, destroyComposeWorkspace, launchComposeWorkspace, observeComposeWorkspace, openOwnedPrivateDockerNetwork, type WorldsComposeWorkspaceSession, type WorldsOwnedPrivateDockerNetworkLease } from "@thewrkr/worlds";
import { admitWorldsInteractionNetwork, admitWorldsPrivateInteractionNetwork, extractLinuxSocketConnectionCandidates, prepareLinuxProcessSupervisor, releaseWorldsInteractionNetwork, verifyLinuxProcessRawCapture, type LinuxProcessSupervisorCapture, type LinuxProcessSupervisorInput } from "./linux-process-supervisor.js";

const exec = promisify(execFile);
type InteractionSupervisorInput = Omit<LinuxProcessSupervisorInput, "privateNetwork" | "privateNetworkAlias" | "containerName" | "runMeasuredExecution" | "boundaryFabric" | "boundaryAdapter">;

export interface LinuxInteractionComposeSupportInput {
  composeFile: string;
  project: string;
  stateDirectory: string;
  rootService?: string;
  rootServices?: string[];
  overrideFiles?: string[];
  environment?: Record<string, string>;
  context?: string;
  /** Exact Worlds application-build receipts. Third-party images are
   * resolved by Worlds itself; callers never provide those identities. */
  sourceBuildReceipts?: Record<string, { image: string; revision: string; sourceDigest: string; effectiveSourceDigest: string }>;
}

export interface LinuxInteractionWorldSupport { readonly kind: "resolve-worlds-compose-support@1"; readonly workspaceId: string; }
type ComposeSupportRecord = { session: WorldsComposeWorkspaceSession & { membership: { memberIds: string[]; sha256: string } }; disposed: boolean };
const composeSupports = new WeakMap<LinuxInteractionWorldSupport, ComposeSupportRecord>();

/** Opens only an observed, Worlds-owned dependency closure. The returned
 * token is opaque at runtime: callers cannot forge a Docker network by copying
 * its public fields. `runLinuxInteractionWorld` consumes and tears it down. */
export async function openLinuxInteractionComposeSupport(input: LinuxInteractionComposeSupportInput): Promise<LinuxInteractionWorldSupport> {
  const session = await launchComposeWorkspace(input);
  try {
    const observed = await observeComposeWorkspace(session);
    admitWorldsInteractionNetwork(observed.network);
    const support = Object.freeze({ kind: "resolve-worlds-compose-support@1" as const, workspaceId: observed.workspaceId });
    composeSupports.set(support, { session: observed, disposed: false });
    return support;
  } catch (error) {
    releaseWorldsInteractionNetwork(session.network);
    await destroyComposeWorkspace(session).catch(() => {});
    throw error;
  }
}

/** A bounded host-owned interaction has one server process and one client
 * process. Neither process may select the Docker network or a container name.
 * The service must finish naturally within its declared guest allowance after
 * the client interaction; a permanently-running service is an incomplete
 * observation, never a background workload or a causal claim. */
export interface LinuxInteractionWorldInput {
  service: InteractionSupervisorInput;
  client: InteractionSupervisorInput;
  readiness: { port: number; timeoutSeconds: number };
  /** A host-observed dependency closure created by `openLinuxInteractionComposeSupport`.
   * It is consumed with this interaction and cannot be replaced by a caller network. */
  support?: LinuxInteractionWorldSupport;
  signal?: AbortSignal;
  onProgress?: (stage: "network" | "service" | "readiness" | "client" | "capture" | "cleanup", status: "started" | "completed") => Promise<void>;
}

export interface LinuxInteractionNetworkMembership {
  schemaVersion: 1;
  network: string;
  /** Exact Docker identities and bridge addresses observed by the host after
   * both supervisor namespaces attached. These are never caller input. */
  service: { container: string; containerId: string; ipv4: string };
  client: { container: string; containerId: string; ipv4: string };
  support?: { workspaceId: string; configSha256: string; auxiliaryMemberIds: string[]; membershipSha256: string };
  observedSha256: string;
}

export interface LinuxInteractionWorldCapture {
  schemaVersion: 1;
  network: string;
  service: LinuxProcessSupervisorCapture;
  client: LinuxProcessSupervisorCapture;
  networkMembership: LinuxInteractionNetworkMembership;
  /** This only proves orchestration completion. Source mapping and socket
   * correlation are intentionally separate, stricter operations. */
  readiness: { port: number; elapsedMs: number };
}

/** A sealed correlation for Linux runtimes whose server uses accept4(...,
 * NULL, NULL). Unlike the exact peer-tuple matcher, this combines the host's
 * exclusive two-member bridge observation with the complete raw syscall
 * bundles. It never accepts application-provided addresses. */
export interface SealedLinuxInteractionSocketMatch {
  schemaVersion: 1;
  kind: "resolve-sealed-interaction-socket-match@1";
  networkMembershipSha256: string;
  clientConnect: { processId: string; lineSha256: string; localEndpoint: string; remoteEndpoint: string };
  serviceBind: { processId: string; lineSha256: string; endpoint: string };
  serviceListen: { processId: string; lineSha256: string; endpoint: string };
  serviceAccept: { processId: string; lineSha256: string; endpoint: string };
  correlationSha256: string;
}

/** Prove one TCP interaction on the exact host-observed two-member bridge.
 * The normal `matchLinuxSocketConnections` remains stricter and is preferred
 * whenever accept exposes a peer tuple. This matcher is only for the kernel
 * convention where accept records NULL address storage. */
export function matchSealedLinuxInteractionSocket(capture: LinuxInteractionWorldCapture): SealedLinuxInteractionSocketMatch {
  validateInteractionMembership(capture.networkMembership, capture.network, capture.service, capture.client);
  verifyLinuxProcessRawCapture(capture.service);
  verifyLinuxProcessRawCapture(capture.client);
  const serviceIp = capture.networkMembership.service.ipv4;
  const port = capture.readiness.port;
  const expectedRemote = `${serviceIp}:${port}`;
  const connects = extractClientSocketEvents(capture.client, serviceIp, port);
  if (connects.length !== 1) throw new Error(`Sealed interaction requires exactly one client connect to ${expectedRemote}; observed ${connects.length}.`);
  const serviceEvents = extractServerSocketEvents(capture.service, port);
  const eligibleBind = serviceEvents.bind.filter(({ endpoint }) => endpointMatchesService(endpoint, serviceIp, port));
  if (eligibleBind.length !== 1) throw new Error(`Sealed interaction requires exactly one service bind exposing ${expectedRemote}; observed ${eligibleBind.length}.`);
  const bind = eligibleBind[0]!;
  const listens = serviceEvents.listen.filter((event) => event.processId === bind.processId && endpointMatchesService(event.endpoint, serviceIp, port));
  if (listens.length !== 1) throw new Error(`Sealed interaction requires exactly one listen for the observed service bind; observed ${listens.length}.`);
  const accepts = serviceEvents.accept.filter((event) => event.processId === bind.processId && endpointMatchesService(event.endpoint, serviceIp, port));
  if (accepts.length !== 1) throw new Error(`Sealed interaction requires exactly one accept on the observed service listener; observed ${accepts.length}.`);
  const clientConnect = connects[0]!, serviceListen = listens[0]!, serviceAccept = accepts[0]!;
  const body = {
    schemaVersion: 1 as const, kind: "resolve-sealed-interaction-socket-match@1" as const,
    networkMembershipSha256: capture.networkMembership.observedSha256,
    clientConnect: { processId: clientConnect.processId, lineSha256: clientConnect.lineSha256, localEndpoint: clientConnect.localEndpoint, remoteEndpoint: clientConnect.remoteEndpoint },
    serviceBind: bind, serviceListen, serviceAccept,
  };
  return { ...body, correlationSha256: sha(canonical(body)) };
}

/** Run exactly one client/service interaction. The Docker bridge has no
 * masquerading, both namespaces are supervisor-owned, and cleanup proves
 * exact-name absence before this function resolves or rejects. */
export async function runLinuxInteractionWorld(input: LinuxInteractionWorldInput): Promise<LinuxInteractionWorldCapture> {
  validate(input);
  const suffix = randomUUID().replace(/-/gu, "").slice(0, 8);
  const support = input.support ? composeSupports.get(input.support) : undefined;
  if (input.support && (!support || support.disposed)) throw new Error("Interaction support world is not an active Worlds lease.");
  const network = support ? support.session.network : `resolve-${process.pid}-${suffix}`;
  const serviceName = `resolve-interaction-service-${process.pid}-${suffix}`;
  const clientName = `resolve-interaction-client-${process.pid}-${suffix}`;
  const serviceHost = `resolve-service-${suffix}`;
  let service: Awaited<ReturnType<typeof prepareLinuxProcessSupervisor>> | null = null;
  let client: Awaited<ReturnType<typeof prepareLinuxProcessSupervisor>> | null = null;
  let privateNetworkLease: WorldsOwnedPrivateDockerNetworkLease | null = null;
  let primaryFailure: unknown;
  const cleanupFailures: unknown[] = [];
  try {
    await progress(input, "network", "started");
    if (!support) {
      privateNetworkLease = await openOwnedPrivateDockerNetwork({ execute: (args, timeoutSeconds) => docker(["docker", ...args], timeoutSeconds), scope: `resolve-interaction:${suffix}`, name: network });
      admitWorldsPrivateInteractionNetwork(privateNetworkLease);
    }
    await progress(input, "network", "completed");

    await progress(input, "service", "started");
    service = await prepareLinuxProcessSupervisor({ ...input.service, environment: { ...(input.service.environment ?? {}), RESOLVE_INTERACTION_SERVICE_PORT: String(input.readiness.port) }, privateNetwork: network, privateNetworkAlias: serviceHost, containerName: serviceName, ...(input.signal ? { signal: input.signal } : {}) });
    await service.release();
    await progress(input, "service", "completed");

    await progress(input, "readiness", "started");
    const readiness = await waitForServiceReadiness(service.processIdentity, input.readiness, input.signal);
    await progress(input, "readiness", "completed");

    await progress(input, "client", "started");
    client = await prepareLinuxProcessSupervisor({ ...input.client, environment: { ...(input.client.environment ?? {}), RESOLVE_INTERACTION_SERVICE_HOST: serviceHost, RESOLVE_INTERACTION_SERVICE_PORT: String(input.readiness.port) }, privateNetwork: network, containerName: clientName, ...(input.signal ? { signal: input.signal } : {}) });
    const networkMembership = await observeInteractionNetworkMembership(network, serviceName, service.processIdentity, clientName, client.processIdentity, support, privateNetworkLease);
    const clientCapture = await client.execute();
    await progress(input, "client", "completed");

    await progress(input, "capture", "started");
    const serviceCapture = await service.finalize();
    await progress(input, "capture", "completed");
    return { schemaVersion: 1, network, service: serviceCapture, client: clientCapture, networkMembership, readiness };
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    await progress(input, "cleanup", "started");
    // Dispose containers before the bridge. Each supervisor verifies its own
    // exact name; network cleanup then independently verifies the bridge is
    // absent. Do all cleanup even if one operation fails.
    for (const prepared of [client, service]) if (prepared) {
      try { await prepared.dispose(); } catch (error) { cleanupFailures.push(error); }
    }
    if (support) {
      try { await destroyComposeWorkspace(support.session); } catch (error) { cleanupFailures.push(error); }
      finally { support.disposed = true; releaseWorldsInteractionNetwork(network); }
    } else if (privateNetworkLease) {
      try { await closeOwnedPrivateDockerNetwork({ execute: (args, timeoutSeconds) => docker(["docker", ...args], timeoutSeconds), lease: privateNetworkLease }); }
      catch (error) { cleanupFailures.push(error); }
      finally { releaseWorldsInteractionNetwork(network); }
    }
    await progress(input, "cleanup", "completed");
    if (cleanupFailures.length) {
      const cleanup = new AggregateError(cleanupFailures, "Interaction world could not prove exact cleanup.");
      if (primaryFailure !== undefined) throw new AggregateError([primaryFailure, cleanup], "Interaction world failed and cleanup was incomplete.");
      throw cleanup;
    }
  }
}

async function observeInteractionNetworkMembership(network: string, serviceName: string, serviceIdentity: string, clientName: string, clientIdentity: string, support?: ComposeSupportRecord, privateNetworkLease?: WorldsOwnedPrivateDockerNetworkLease | null): Promise<LinuxInteractionNetworkMembership> {
  const inspected = await docker(["docker", "network", "inspect", "--format", "{{json .}}", network], 20);
  if (inspected.exitCode !== 0) throw new Error(`Interaction bridge membership inspection failed: ${inspected.stderr || inspected.stdout}`);
  let value: unknown;
  try { value = JSON.parse(inspected.stdout); } catch { throw new Error("Interaction bridge membership inspection was not valid JSON."); }
  if (!value || typeof value !== "object") throw new Error("Interaction bridge membership inspection was malformed.");
  const networkRecord = value as { Name?: unknown; Driver?: unknown; Internal?: unknown; Labels?: unknown; Containers?: unknown };
  const labels = networkRecord.Labels as Record<string, unknown> | undefined;
  const owned = support
    ? labels?.["dev.worlds.compose-workspace"] === network
    : privateNetworkLease?.name === network && labels?.[privateNetworkLease.label.key] === privateNetworkLease.label.value && networkRecord.Internal === true;
  if (networkRecord.Name !== network || networkRecord.Driver !== "bridge" || !labels || !owned) throw new Error("Interaction bridge lost its exact runtime ownership identity.");
  if (support && (networkRecord as { Internal?: unknown }).Internal !== true) throw new Error("Worlds support bridge does not deny public egress.");
  if (!networkRecord.Containers || typeof networkRecord.Containers !== "object") throw new Error("Interaction bridge has no host-observed member inventory.");
  const members = Object.entries(networkRecord.Containers as Record<string, unknown>).map(([id, entry]) => ({ id, entry: asDockerMember(entry) }));
  const auxiliaryIds = support ? support.session.membership.memberIds : [];
  const expectedCount = 2 + auxiliaryIds.length;
  if (members.length !== expectedCount) throw new Error(`Interaction bridge must contain exactly its declared namespaces; observed ${members.length}.`);
  if (support) {
    if (new Set(auxiliaryIds).size !== auxiliaryIds.length || auxiliaryIds.some(id => !/^[a-f0-9]{64}$/iu.test(id)) || members.filter(({ id }) => auxiliaryIds.includes(id)).length !== auxiliaryIds.length) throw new Error("Worlds support bridge membership differs from its observed dependency closure.");
  }
  const service = await observeExactInteractionMember(members, network, serviceName, serviceIdentity);
  const client = await observeExactInteractionMember(members, network, clientName, clientIdentity);
  if (service.containerId === client.containerId || service.ipv4 === client.ipv4) throw new Error("Interaction bridge participants do not have distinct host-observed identities and IPv4 addresses.");
  const supportEvidence = support ? { workspaceId: support.session.workspaceId, configSha256: support.session.configSha256, auxiliaryMemberIds: [...auxiliaryIds].sort(), membershipSha256: support.session.membership.sha256 } : undefined;
  const body = { schemaVersion: 1 as const, network, service, client, ...(supportEvidence ? { support: supportEvidence } : {}) };
  return { ...body, observedSha256: sha(canonical(body)) };
}

function asDockerMember(value: unknown): { Name?: unknown; IPv4Address?: unknown } {
  if (!value || typeof value !== "object") throw new Error("Interaction bridge member inventory was malformed.");
  return value as { Name?: unknown; IPv4Address?: unknown };
}

async function observeExactInteractionMember(members: Array<{ id: string; entry: { Name?: unknown; IPv4Address?: unknown } }>, network: string, container: string, identity: string): Promise<{ container: string; containerId: string; ipv4: string }> {
  const matching = members.filter(({ entry }) => entry.Name === container);
  if (matching.length !== 1) throw new Error(`Interaction bridge does not contain exactly one expected namespace '${container}'.`);
  const member = matching[0]!;
  if (!/^[a-f0-9]{64}$/iu.test(member.id)) throw new Error("Interaction bridge member did not expose an exact Docker container ID.");
  const ipv4 = typeof member.entry.IPv4Address === "string" ? member.entry.IPv4Address.replace(/\/\d+$/u, "") : "";
  if (!validIpv4(ipv4)) throw new Error("Interaction bridge member did not expose a valid IPv4 bridge address.");
  const inspected = await docker(["docker", "inspect", "--format", "{{json .}}", container], 20);
  if (inspected.exitCode !== 0) throw new Error(`Interaction namespace inspection failed: ${inspected.stderr || inspected.stdout}`);
  let value: unknown;
  try { value = JSON.parse(inspected.stdout); } catch { throw new Error("Interaction namespace inspection was not valid JSON."); }
  if (!value || typeof value !== "object") throw new Error("Interaction namespace inspection was malformed.");
  const record = value as { Id?: unknown; Name?: unknown; Config?: { Labels?: unknown }; NetworkSettings?: { Networks?: unknown } };
  const labels = record.Config?.Labels;
  const networks = record.NetworkSettings?.Networks;
  if (record.Id !== member.id || record.Name !== `/${container}` || !labels || typeof labels !== "object" || (labels as Record<string, unknown>)["resolve.process-supervisor"] !== "1" || (labels as Record<string, unknown>)["resolve.owner-pid"] !== String(process.pid) || !networks || typeof networks !== "object" || Object.keys(networks).length !== 1) throw new Error("Interaction namespace does not have the exact host-owned supervisor identity.");
  const attached = (networks as Record<string, unknown>)[network];
  if (!attached || typeof attached !== "object" || (attached as { IPAddress?: unknown }).IPAddress !== ipv4) throw new Error("Interaction namespace network attachment differs from bridge membership evidence.");
  // The supervisor returns its exact container name as the process identity;
  // this prevents an unrelated attached container from being substituted.
  if (identity !== container) throw new Error("Interaction supervisor identity did not bind to its exact host-issued namespace name.");
  return { container, containerId: member.id, ipv4 };
}

interface ServerSocketEvent { processId: string; lineSha256: string; endpoint: string }
interface ClientSocketEvent { processId: string; lineSha256: string; localEndpoint: string; remoteEndpoint: string }
function extractClientSocketEvents(capture: LinuxProcessSupervisorCapture, serviceIp: string, port: number): ClientSocketEvent[] {
  const expectedRemote = `${serviceIp}:${port}`;
  const byLine = new Map<string, ClientSocketEvent>();
  // Retain the richer -yy candidate when it exists, but do not require it:
  // Linux often renders connect()'s sockaddr without a socket tuple.
  for (const candidate of extractLinuxSocketConnectionCandidates(capture)) if (candidate.direction === "connect" && candidate.remoteEndpoint === expectedRemote) byLine.set(candidate.lineSha256, { processId: candidate.processId, lineSha256: candidate.lineSha256, localEndpoint: candidate.localEndpoint, remoteEndpoint: candidate.remoteEndpoint });
  for (const file of capture.raw.files.filter(({ name }) => /^trace\.\d+$/u.test(name))) {
    const processId = file.name.slice("trace.".length);
    for (const line of traceLines(file.body)) {
      if (!/^\d+\.\d+\s+connect\(/u.test(line) || !successfulConnect(line) || !socketAddressTargets(line, serviceIp, port)) continue;
      const lineSha256 = sha(line);
      byLine.set(lineSha256, { processId, lineSha256, localEndpoint: "unobserved", remoteEndpoint: expectedRemote });
    }
  }
  return [...byLine.values()].sort((left, right) => `${left.processId}\0${left.lineSha256}`.localeCompare(`${right.processId}\0${right.lineSha256}`));
}
function extractServerSocketEvents(capture: LinuxProcessSupervisorCapture, port: number): { bind: ServerSocketEvent[]; listen: ServerSocketEvent[]; accept: ServerSocketEvent[] } {
  const bind: ServerSocketEvent[] = [], listen: ServerSocketEvent[] = [], accept: ServerSocketEvent[] = [];
  const listeners = new Map<string, string>();
  for (const file of capture.raw.files.filter(({ name }) => /^trace\.\d+$/u.test(name))) {
    const processId = file.name.slice("trace.".length);
    for (const line of traceLines(file.body)) {
      const syscall = /^\d+\.\d+\s+([A-Za-z0-9_]+)\(/u.exec(line)?.[1];
      if (!syscall || !successfulSocketCall(line)) continue;
      const lineSha256 = sha(line), fd = socketFd(line);
      if (syscall === "bind") {
        const endpoint = bindEndpoint(line, port);
        if (!endpoint || fd === null) continue;
        listeners.set(`${processId}\0${fd}`, endpoint);
        bind.push({ processId, lineSha256, endpoint });
        continue;
      }
      if ((syscall === "listen" || syscall === "accept" || syscall === "accept4") && fd !== null) {
        const endpoint = listeners.get(`${processId}\0${fd}`) ?? descriptorEndpoint(line, port);
        if (!endpoint) continue;
        const event = { processId, lineSha256, endpoint };
        if (syscall === "listen") listen.push(event); else accept.push(event);
      }
    }
  }
  const sort = (values: ServerSocketEvent[]): ServerSocketEvent[] => values.sort((left, right) => `${left.processId}\0${left.lineSha256}`.localeCompare(`${right.processId}\0${right.lineSha256}`));
  return { bind: sort(bind), listen: sort(listen), accept: sort(accept) };
}
function successfulSocketCall(line: string): boolean { return /\)\s+=\s*(?:0|[1-9]\d*)(?:<|\s|$)/u.test(line); }
function successfulConnect(line: string): boolean { return /\)\s+=\s*0(?:<|\s|$)|\)\s+=\s*-1 EINPROGRESS(?:\s|$)/u.test(line); }
function socketFd(line: string): string | null { return /^\d+\.\d+\s+(?:bind|listen|accept|accept4)\(\s*(\d+)\s*(?:<|,)/u.exec(line)?.[1] ?? null; }
function bindEndpoint(line: string, port: number): string | null {
  if (!socketAddressHasPort(line, port)) return null;
  return socketAddress(line, port) ?? descriptorEndpoint(line, port);
}
function descriptorEndpoint(line: string, port: number): string | null {
  return [...line.matchAll(/<(?:TCP|TCPv6):\[([^\]]+)\]>/gu)].map((match) => match[1] ?? "").find((endpoint) => !endpoint.includes("->") && endpointPort(endpoint) === port) ?? null;
}
function socketAddressTargets(line: string, ip: string, port: number): boolean { return socketAddressHasPort(line, port) && socketAddress(line, port) === `${ip}:${port}`; }
function socketAddressHasPort(line: string, port: number): boolean { return new RegExp(`(?:sin|sin6)_port=htons\\(${port}\\)`, "u").test(line); }
function socketAddress(line: string, port: number): string | null {
  const address = /(?:sin|sin6)_addr=(?:inet_addr\("([^"]+)"\)|inet_pton\([^,]+, "([^"]+)"|\[?([0-9a-f:.]+)\]?)/iu.exec(line);
  const value = address?.[1] ?? address?.[2] ?? address?.[3];
  return value ? `${value}:${port}` : null;
}
function endpointMatchesService(endpoint: string, serviceIp: string, port: number): boolean {
  if (endpointPort(endpoint) !== port) return false;
  const address = endpoint.slice(0, endpoint.lastIndexOf(":"));
  return address === serviceIp || address === "0.0.0.0" || address === "::";
}
function endpointPort(endpoint: string): number | null { const separator = endpoint.lastIndexOf(":"); const value = separator < 1 ? "" : endpoint.slice(separator + 1); return /^\d+$/u.test(value) && Number(value) >= 1 && Number(value) <= 65_535 ? Number(value) : null; }
function validIpv4(value: string): boolean { const values = value.split("."); return values.length === 4 && values.every((part) => /^\d+$/u.test(part) && Number(part) >= 0 && Number(part) <= 255); }
function traceLines(body: string): string[] { const lines = body.split(/\r?\n/u); if (lines.at(-1) === "") lines.pop(); return lines; }
function validateInteractionMembership(membership: LinuxInteractionNetworkMembership, network: string, service: LinuxProcessSupervisorCapture, client: LinuxProcessSupervisorCapture): void {
  const support = membership?.support;
  const validSupport = support === undefined || (typeof support.workspaceId === "string" && /^pwcw-[a-f0-9]{12}-[a-f0-9]{12}$/u.test(support.workspaceId) && /^[a-f0-9]{64}$/u.test(support.configSha256) && /^[a-f0-9]{64}$/u.test(support.membershipSha256) && Array.isArray(support.auxiliaryMemberIds) && support.auxiliaryMemberIds.length > 0 && new Set(support.auxiliaryMemberIds).size === support.auxiliaryMemberIds.length && support.auxiliaryMemberIds.every(id => /^[a-f0-9]{64}$/iu.test(id)));
  if (!membership || membership.schemaVersion !== 1 || membership.network !== network || (!support && !/^resolve-\d+-[a-f0-9]{8}$/u.test(network)) || (support && membership.network !== support.workspaceId) || membership.service.container !== service.processIdentity || membership.client.container !== client.processIdentity || membership.service.container === membership.client.container || membership.service.containerId === membership.client.containerId || membership.service.ipv4 === membership.client.ipv4 || !/^[a-f0-9]{64}$/iu.test(membership.service.containerId) || !/^[a-f0-9]{64}$/iu.test(membership.client.containerId) || !validIpv4(membership.service.ipv4) || !validIpv4(membership.client.ipv4) || !validSupport) throw new Error("Sealed interaction lacks valid host-observed network membership.");
  const body = { schemaVersion: 1 as const, network: membership.network, service: membership.service, client: membership.client, ...(support ? { support } : {}) };
  if (membership.observedSha256 !== sha(canonical(body))) throw new Error("Sealed interaction network membership digest is invalid.");
}
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }

async function waitForServiceReadiness(container: string, readiness: LinuxInteractionWorldInput["readiness"], signal?: AbortSignal): Promise<{ port: number; elapsedMs: number }> {
  const started = performance.now(), deadline = started + readiness.timeoutSeconds * 1_000;
  // Inspect the namespace's kernel listener table instead of opening a probe
  // connection. A readiness connection can consume a one-shot protocol or
  // create an extra accept() trace, neither of which belongs to the requested
  // client interaction.
  const script = `import sys\nport=format(int(sys.argv[1]),'04X')\nfor path in ('/proc/net/tcp','/proc/net/tcp6'):\n try:\n  with open(path) as stream:\n   if any(line.split()[1].rsplit(':',1)[-1]==port and line.split()[3]=='0A' for line in stream.readlines()[1:]): sys.exit(0)\n except FileNotFoundError: pass\nsys.exit(1)`;
  while (performance.now() < deadline) {
    if (signal?.aborted) throw abortError();
    const attempt = await docker(["docker", "exec", "--user", "root", container, "python3", "-I", "-S", "-c", script, String(readiness.port)], 5);
    if (attempt.exitCode === 0) return { port: readiness.port, elapsedMs: Math.ceil(performance.now() - started) };
    const state = await docker(["docker", "inspect", "--format", "{{.State.Running}}", container], 5);
    if (state.stdout.trim() !== "true") throw new Error("Interaction service exited before host readiness observation.");
    await wait(50, signal);
  }
  // Preserve bounded guest diagnostics before the enclosing lifecycle tears
  // down the namespace. A readiness failure is actionable evidence, not a
  // reason to guess whether the entrypoint, interpreter, or bind address was
  // wrong on the next attempt.
  const diagnostic = await docker(["docker", "exec", "--user", "root", container, "sh", "-c", "for f in /resolve-private/stdout /resolve-private/stderr /resolve-private/collector-stderr /proc/net/tcp /proc/net/tcp6; do [ -r \"$f\" ] && { echo \"---$f\"; head -c 65536 \"$f\"; echo; }; done"], 5);
  const detail = (diagnostic.stdout + diagnostic.stderr).slice(-262144).trim();
  throw new Error(`Interaction service did not become ready on port ${readiness.port} within ${readiness.timeoutSeconds}s.${detail ? ` Guest diagnostics:\n${detail}` : ""}`);
}

async function docker(argv: string[], timeoutSeconds: number): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const result = await exec(argv[0]!, argv.slice(1), { timeout: timeoutSeconds * 1_000, maxBuffer: 4_000_000, encoding: "utf8" });
    return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const value = error as Error & { code?: number | string; stdout?: string; stderr?: string };
    return { exitCode: typeof value.code === "number" ? value.code : 1, stdout: value.stdout ?? "", stderr: value.stderr ?? value.message };
  }
}

async function progress(input: LinuxInteractionWorldInput, stage: Parameters<NonNullable<LinuxInteractionWorldInput["onProgress"]>>[0], status: Parameters<NonNullable<LinuxInteractionWorldInput["onProgress"]>>[1]): Promise<void> { try { await input.onProgress?.(stage, status); } catch { /* diagnostic sink only */ } }
async function wait(milliseconds: number, signal?: AbortSignal): Promise<void> { await new Promise<void>((resolvePromise, reject) => { const timer = setTimeout(done, milliseconds); const aborted = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", aborted); reject(abortError()); }; function done(): void { signal?.removeEventListener("abort", aborted); resolvePromise(); } signal?.addEventListener("abort", aborted, { once: true }); }); }
function abortError(): Error { const error = new Error("Interaction world was cancelled."); error.name = "AbortError"; return error; }
function validate(input: LinuxInteractionWorldInput): void {
  if (!input || !input.service || !input.client || !Number.isInteger(input.readiness?.port) || input.readiness.port < 1 || input.readiness.port > 65_535 || !Number.isInteger(input.readiness.timeoutSeconds) || input.readiness.timeoutSeconds < 1 || input.readiness.timeoutSeconds > 120) throw new Error("Linux interaction world input is invalid.");
  for (const participant of [input.service, input.client]) {
    if ("privateNetwork" in participant || "privateNetworkAlias" in participant || "containerName" in participant || "runMeasuredExecution" in participant || "boundaryFabric" in participant || "boundaryAdapter" in participant) throw new Error("Interaction world participants cannot select network, namespace, execution ownership, or an unrelated boundary frontend.");
  }
  for (const participant of [input.service, input.client]) if (participant.environment?.RESOLVE_INTERACTION_SERVICE_PORT !== undefined) throw new Error("Interaction world reserves RESOLVE_INTERACTION_SERVICE_PORT for the exact runtime-owned service listener.");
  if (input.client.environment?.RESOLVE_INTERACTION_SERVICE_HOST !== undefined) throw new Error("Interaction world reserves RESOLVE_INTERACTION_SERVICE_HOST for the exact runtime-owned service identity.");
}
