import { createServer as createTcpServer, connect } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createSocket } from 'node:dgram';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract';
import { ProviderWorld } from '@thewrkr/worlds-boundary/provider/provider-contract';
import { OwnedTlsProxy } from '@thewrkr/worlds-boundary/core/owned-tls';
import { startDomainPreservingSimulatorGateway } from '@thewrkr/worlds-boundary/core/domain-preserving-simulator-gateway';
import { startGrpcReplayGateway } from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
import { startOpaqueTlsReplayGateway } from '@thewrkr/worlds-boundary/core/opaque-tls-replay';

/**
 * The data plane of one network world. It runs inside a Worlds-owned
 * container on the world's internal network and is the world's only DNS
 * server and only reachable address:
 *
 * - DNS answers every name the container runtime could not resolve with this
 *   gateway's address, and records the name.
 * - Every listened port peeks the first bytes of each connection. TLS is routed
 *   by SNI and plain HTTP by Host to the one admitted cut for that authority;
 *   anything else is an escape, recorded and refused.
 * - Each cut is served by an existing model: a stateful provider model (a
 *   state machine or catalogue emulator) behind the owned TLS proxy, or a
 *   host-sealed replay checkpoint (domain-preserving HTTP or HTTPS, gRPC or
 *   opaque TLS).
 *
 * Every decision is written as one JSON line (`{"pwnet":1,...}`) through `log`.
 * The host turns those lines into the world execution receipt; nothing here
 * claims a fidelity.
 */
export const NETWORK_WORLD_GATEWAY_LIMITS = Object.freeze({ routes: 32, peekBytes: 16 * 1024, dnsNameBytes: 253 });
/**
 * An idle connection stays open for the world's lifetime: whether a client
 * reuses its connection or opens (and handshakes) a new one must not depend
 * on how long the host took between two requests, or the instances of one
 * world would see different random streams and outside calls.
 */
export const NETWORK_WORLD_KEEP_ALIVE_MS = 3600000;
const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** `bind` maps an authority port to the port actually listened on (identity in
 * a container; tests bind ephemeral ports). */
export async function startNetworkWorldGateway({ config, keys = {}, host = '0.0.0.0', ports, dnsPort = 53, address, stateDirectory = '/tmp/worlds-network-world', log, bind = port => port } = {}) {
  if (typeof log !== 'function') throw new Error('Network world gateway needs a log sink');
  const routes = validateConfig(config);
  const record = value => { try { log({ pwnet: 1, at: new Date().toISOString(), ...value }); } catch {} };
  const answer = address ?? gatewayAddress();
  const closers = [];
  const close = async () => { for (const action of closers.reverse()) { try { await action(); } catch {} } };
  try {
    const inner = new Map();
    for (const route of routes) {
      const exchange = value => record({ event: 'exchange', cutId: route.cutId, authority: `${route.hostname}:${route.port}`, ...value });
      inner.set(routeKey(route.hostname, route.port), { route, ...await startRoute({ route, tls: config.tls, keys, stateDirectory, exchange, closers }) });
    }
    const listenPorts = [...new Set([80, 443, ...routes.map(route => route.port), ...(ports ?? [])])].sort((left, right) => left - right);
    const bound = [];
    for (const port of listenPorts) {
      const sockets = new Set();
      const server = createTcpServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); frontConnection({ socket, port, inner, record }); });
      await listen(server, host, bind(port));
      closers.push(() => new Promise(resolve => { server.close(() => resolve()); for (const socket of sockets) socket.destroy(); }));
      bound.push(server.address().port);
    }
    const dns = createSocket('udp4');
    dns.on('message', (message, remote) => {
      const query = parseDnsQuery(message);
      if (!query) return;
      record({ event: 'dns', name: query.name, type: query.type });
      dns.send(dnsAnswer(message, query, answer), remote.port, remote.address);
    });
    await new Promise((resolve, reject) => { dns.once('error', reject); dns.bind(dnsPort, host, () => { dns.off('error', reject); resolve(); }); });
    closers.push(() => new Promise(resolve => dns.close(() => resolve())));
    const ready = { event: 'ready', worldId: config.worldId, address: answer, ports: bound, dnsPort: dns.address().port, routes: routes.map(route => ({ cutId: route.cutId, authority: `${route.hostname}:${route.port}`, protocol: route.protocol, model: route.model.kind })) };
    record(ready);
    return Object.freeze({ address: answer, ports: Object.fromEntries(listenPorts.map((port, index) => [port, bound[index]])), dnsPort: dns.address().port, close });
  } catch (error) { await close(); throw error; }
}

function validateConfig(config) {
  if (!plain(config) || config.kind !== 'WorldsNetworkWorldGatewayConfig' || config.version !== 1 || typeof config.worldId !== 'string' || !plain(config.tls) || typeof config.tls.certificatePem !== 'string' || typeof config.tls.privateKeyPem !== 'string' || !Array.isArray(config.routes) || !config.routes.length || config.routes.length > NETWORK_WORLD_GATEWAY_LIMITS.routes) throw new Error('Invalid network world gateway configuration');
  const seen = new Set();
  return config.routes.map(route => {
    if (!plain(route) || typeof route.cutId !== 'string' || !hostnamePattern.test(route.hostname ?? '') || !Number.isSafeInteger(route.port) || route.port < 1 || route.port > 65535 || !['grpc', 'http', 'https', 'tls'].includes(route.protocol) || !Array.isArray(route.operations) || !route.operations.length || !plain(route.model)) throw new Error('Invalid network world route');
    const key = routeKey(route.hostname, route.port);
    if (seen.has(key)) throw new Error(`Network world routes ${key} twice`);
    seen.add(key);
    return route;
  });
}

async function startRoute({ route, tls, keys, stateDirectory, exchange, closers }) {
  const model = route.model;
  if (model.kind === 'state-machine' || model.kind === 'emulator') {
    if (!['http', 'https'].includes(route.protocol)) throw new Error('Stateful provider models serve HTTP and HTTPS cuts only');
    const contract = verifyProviderPlan(model.contract);
    if (contract.providers.length !== 1 || contract.providers[0].id !== model.providerId) throw new Error('A cut needs a provider model with exactly its one provider');
    const directory = join(stateDirectory, route.cutId.replace(/[^A-Za-z0-9-]/gu, '-'));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const world = new ProviderWorld({ directory, worldId: `network-${route.cutId.slice(4, 16).toLowerCase()}`, contract, resolveSecret: async () => { throw new Error('Network world provider models carry no credentials'); } });
    closers.push(() => world.close());
    const upstream = (await world.start({ host: '127.0.0.1' }))[model.providerId];
    const outcome = status => status === 501 ? 'model-did-not-answer' : null;
    if (route.protocol === 'http') {
      const server = plainForwarder({ upstream, paths: route.operations, exchange, outcome });
      await listen(server, '127.0.0.1', 0);
      closers.push(() => new Promise(resolve => server.close(() => resolve())));
      return { port: server.address().port, tls: false };
    }
    const proxy = new OwnedTlsProxy({ routes: [{ hostname: route.hostname, upstream, paths: route.operations }], key: tls.privateKeyPem, cert: tls.certificatePem, keepAliveMs: NETWORK_WORLD_KEEP_ALIVE_MS,
      onExchange: value => exchange({ operation: pathname(value.path), method: value.method, status: value.status, matched: value.reason === 'forwarded' && !outcome(value.status), ...(value.reason !== 'forwarded' ? { reason: value.reason === 'path-not-admitted' ? 'operation-not-admitted' : 'refused' } : outcome(value.status) ? { reason: outcome(value.status) } : {}) }) });
    const started = await proxy.start({ host: '127.0.0.1', port: 0 });
    closers.push(() => proxy.close());
    return { port: started.port, tls: true };
  }
  if (model.kind !== 'replay') throw new Error(`Unknown network model kind ${String(model.kind)}`);
  if (['http', 'https'].includes(route.protocol) && model.transport === 'http') {
    // Recorded HTTP(S): the same host-sealed domain gateway, with TLS under the
    // cut's DNS identity for HTTPS and plain HTTP under its Host identity.
    const secure = route.protocol === 'https';
    const gateway = await startDomainPreservingSimulatorGateway({ keepAliveMs: NETWORK_WORLD_KEEP_ALIVE_MS, admission: model.admission, key: keys.domain, sourceBinding: model.sourceBinding, credential: model.credential, checkpointDirectory: model.checkpointDirectory, ...(secure ? { tls } : {}), host: '127.0.0.1', port: 0,
      onExchange: value => exchange({ operation: pathname(value.path), method: value.method, status: value.status, matched: value.matched, ...(value.matched ? {} : { reason: 'no-recorded-exchange' }) }) });
    closers.push(() => gateway.close());
    return { port: gateway.port, tls: secure };
  }
  if (route.protocol === 'grpc' && model.transport === 'grpc') {
    const gateway = await startGrpcReplayGateway({ checkpoint: model.checkpoint, tls, key: keys.grpc, host: '127.0.0.1', port: 0,
      onExchange: value => exchange({ operation: value.method, matched: value.matched, ...(value.matched ? {} : { reason: 'no-recorded-exchange' }) }) });
    closers.push(() => gateway.close());
    return { port: gateway.port, tls: true };
  }
  if (route.protocol === 'tls' && model.transport === 'tls') {
    const gateway = await startOpaqueTlsReplayGateway({ checkpoint: model.checkpoint, tls, key: keys.opaque, host: '127.0.0.1', port: 0,
      onExchange: value => exchange({ operation: '*', bytes: value.bytes, matched: value.matched, ...(value.matched ? {} : { reason: 'no-recorded-exchange' }) }) });
    closers.push(() => gateway.close());
    return { port: gateway.port, tls: true };
  }
  throw new Error(`A ${String(model.transport)} replay cannot serve a ${route.protocol} cut`);
}

/** Route one inbound connection by its first bytes, or record it as an escape. */
function frontConnection({ socket, port, inner, record }) {
  let buffered = Buffer.alloc(0), decided = false;
  const timer = setTimeout(() => { if (!decided) { decided = true; record({ event: 'escape', protocol: 'tcp', authority: null, port, reason: 'no-routable-preamble' }); socket.destroy(); } }, 5000);
  socket.on('error', () => {});
  const decide = () => {
    if (decided) return;
    if (buffered[0] === 0x16) {
      const hello = clientHelloServerName(buffered);
      if (!hello.complete) { if (buffered.length >= NETWORK_WORLD_GATEWAY_LIMITS.peekBytes) refuse('tls', null, 'unreadable-client-hello'); return; }
      const name = hello.servername?.toLowerCase() ?? null, target = name ? inner.get(routeKey(name, port)) : undefined;
      if (!target || !target.tls) return refuse('tls', name, name ? 'authority-not-admitted' : 'no-server-name');
      return pipe(target, name);
    }
    const end = buffered.indexOf('\r\n\r\n');
    if (end < 0) { if (buffered.length >= NETWORK_WORLD_GATEWAY_LIMITS.peekBytes) refuse('http', null, 'unreadable-request-head'); return; }
    const head = buffered.subarray(0, end).toString('latin1');
    const hostHeader = /\r\nhost:[ \t]*([^\r\n]+)/iu.exec(head)?.[1]?.trim().toLowerCase() ?? null;
    const name = hostHeader ? hostHeader.replace(/:\d+$/u, '') : null, target = name ? inner.get(routeKey(name, port)) : undefined;
    if (!target || target.tls) {
      if (!decided) socket.end('HTTP/1.1 421 Misdirected Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      return refuse('http', name, name ? 'authority-not-admitted' : 'no-host-header', false);
    }
    return pipe(target, name);
  };
  const refuse = (protocol, name, reason, destroy = true) => {
    decided = true; clearTimeout(timer);
    record({ event: 'escape', protocol, authority: name && hostnamePattern.test(name) ? `${name}:${port}` : null, port, reason });
    if (destroy) socket.destroy();
  };
  const pipe = (target, name) => {
    decided = true; clearTimeout(timer);
    socket.removeListener('data', onData); socket.pause();
    record({ event: 'connection', cutId: target.route.cutId, authority: `${name}:${port}` });
    const upstream = connect({ host: '127.0.0.1', port: target.port }, () => { upstream.write(buffered); socket.pipe(upstream); upstream.pipe(socket); socket.resume(); });
    upstream.on('error', () => socket.destroy()); socket.on('close', () => upstream.destroy());
  };
  const onData = chunk => { buffered = Buffer.concat([buffered, chunk]); decide(); };
  socket.on('data', onData);
  socket.on('end', () => { if (!decided) refuse(buffered[0] === 0x16 ? 'tls' : 'tcp', null, 'closed-before-routing'); });
}

/** A plain-HTTP cut: admit only the cut's paths and forward to the model. */
function plainForwarder({ upstream, paths, exchange, outcome }) {
  const target = new URL(upstream), wildcard = paths.includes('/*');
  const server = createHttpServer((request, response) => {
    const operation = pathname(request.url);
    if (!wildcard && !paths.includes(operation)) {
      exchange({ operation, method: request.method, status: 404, matched: false, reason: 'operation-not-admitted' });
      response.writeHead(404, { connection: 'close' }).end(); request.resume(); return;
    }
    const forwarded = httpRequest({ hostname: target.hostname, port: Number(target.port), path: request.url, method: request.method, headers: request.headers, agent: false }, remote => {
      const reason = outcome(remote.statusCode);
      exchange({ operation, method: request.method, status: remote.statusCode, matched: !reason, ...(reason ? { reason } : {}) });
      response.writeHead(remote.statusCode, remote.headers); remote.pipe(response);
    });
    forwarded.on('error', () => { exchange({ operation, method: request.method, status: 502, matched: false, reason: 'model-unavailable' }); if (!response.headersSent) response.writeHead(502).end(); else response.destroy(); });
    request.pipe(forwarded);
  });
  server.keepAliveTimeout = NETWORK_WORLD_KEEP_ALIVE_MS;
  return server;
}

/** Extract SNI from a TLS ClientHello. `complete` is false until the whole first record arrived. */
export function clientHelloServerName(buffer) {
  if (buffer.length < 5) return { complete: false };
  const recordLength = buffer.readUInt16BE(3);
  if (buffer.length < 5 + recordLength) return { complete: false };
  try {
    let offset = 5;
    if (buffer[offset] !== 0x01) return { complete: true, servername: null };
    offset += 4 + 2 + 32;
    offset += 1 + buffer[offset];
    offset += 2 + buffer.readUInt16BE(offset);
    offset += 1 + buffer[offset];
    const extensionsEnd = offset + 2 + buffer.readUInt16BE(offset);
    offset += 2;
    while (offset + 4 <= extensionsEnd) {
      const type = buffer.readUInt16BE(offset), length = buffer.readUInt16BE(offset + 2);
      if (type === 0) {
        let entry = offset + 4 + 2;
        const listEnd = offset + 4 + length;
        while (entry + 3 <= listEnd) {
          const nameType = buffer[entry], nameLength = buffer.readUInt16BE(entry + 1);
          if (nameType === 0) return { complete: true, servername: buffer.subarray(entry + 3, entry + 3 + nameLength).toString('ascii') };
          entry += 3 + nameLength;
        }
      }
      offset += 4 + length;
    }
  } catch {}
  return { complete: true, servername: null };
}

/** Parse the single question of a DNS query; null when it is not a well-formed query. */
export function parseDnsQuery(message) {
  if (message.length < 12 || (message[2] & 0x80) !== 0 || message.readUInt16BE(4) !== 1) return null;
  const labels = [];
  let offset = 12;
  while (offset < message.length && message[offset] !== 0) {
    const length = message[offset];
    if (length > 63 || offset + 1 + length > message.length) return null;
    labels.push(message.subarray(offset + 1, offset + 1 + length).toString('latin1'));
    offset += 1 + length;
  }
  if (offset + 5 > message.length) return null;
  const name = labels.join('.').toLowerCase();
  if (!name || name.length > NETWORK_WORLD_GATEWAY_LIMITS.dnsNameBytes) return null;
  return { name, type: message.readUInt16BE(offset + 1), questionEnd: offset + 5 };
}
function dnsAnswer(message, query, address) {
  const header = Buffer.alloc(12);
  message.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8400 | (message.readUInt16BE(2) & 0x0100) | 0x0080, 2);
  const a = query.type === 1;
  header.writeUInt16BE(1, 4); header.writeUInt16BE(a ? 1 : 0, 6);
  const question = message.subarray(12, query.questionEnd);
  if (!a) return Buffer.concat([header, question]);
  const record = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, ...address.split('.').map(Number)]);
  return Buffer.concat([header, question, record]);
}
function gatewayAddress() {
  const found = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal);
  return found?.address ?? '127.0.0.1';
}
function pathname(value) { try { return new URL(value ?? '/', 'http://route.invalid').pathname; } catch { return '/'; } }
function routeKey(hostname, port) { return `${hostname}:${port}`; }
function listen(server, host, port) { return new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host, port }, () => { server.off('error', reject); resolve(); }); }); }
