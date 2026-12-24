import {installOwnedOriginProxy} from './browser-origin-proxy.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import {proxyHttpUpgrade} from '@thewrkr/worlds-core/core/http-upgrade-proxy';
import net from 'node:net';
import { writeFileSync, writeSync } from 'node:fs';
import { mkdir, statfs, writeFile } from 'node:fs/promises';

const port = Number(process.env.WORLDS_BROWSER_PORT ?? '9222');
const controlPort = Number(process.env.WORLDS_BROWSER_CONTROL_PORT ?? '9223');
const startupDeadline = Number(process.env.WORLDS_BROWSER_STARTUP_DEADLINE);
// Private Docker-exec handshake only: never exposed in a URL or page environment.
const controlCapability = randomBytes(32).toString('hex');
const root = '/tmp/worlds-chromium';
const profile = `${root}/profile`;
const cache = `${root}/cache`;
const display = ':99';
const displayGeometry = '1280x800x24';
const handshakePath = '/tmp/worlds-browser.json';
const relayObservationPath = '/tmp/worlds-cdp-relay.json';
const relayClosures = [];
let relayConnection = 0, relayClosureCount = 0;
function recordRelayClose(connection, reason) {
  relayClosureCount++;
  relayClosures.push({ connection, at: new Date().toISOString(), reason });
  if (relayClosures.length > 16) relayClosures.shift();
  try { writeFileSync(relayObservationPath, JSON.stringify({ kind: 'WorldsBrowserControlRelayObservation', version: 1, closureCount: relayClosureCount, closures: relayClosures }), { mode: 0o600 }); } catch { /* Diagnostic failure cannot change browser ownership. */ }
}

if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535 || controlPort === port) throw new Error('Invalid browser control port');
if (!Number.isSafeInteger(startupDeadline) || startupDeadline <= Date.now()) throw new Error('Invalid browser startup deadline');

async function storage(directory) {
  const info = await statfs(directory);
  const blockBytes = Number(info.bsize);
  const available = Number(info.bavail) * blockBytes;
  if (!Number.isSafeInteger(blockBytes) || blockBytes < 1 || !Number.isSafeInteger(available) || available < 0) throw new Error('Browser tmpfs statistics unavailable');
  return { kind: 'tmpfs', root, tmpfsAvailableBytes: available, blockBytes };
}

async function endpoint(terminated) {
  while (Date.now() < startupDeadline) {
    if (terminated()) throw new Error('Chromium ended before its control endpoint was ready');
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(Math.max(1, startupDeadline - Date.now())) });
      const value = await response.json();
      const parsed = new URL(value.webSocketDebuggerUrl);
      if (value.Browser?.includes('Chrome') && parsed.protocol === 'ws:' && parsed.port === String(port) && /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(parsed.pathname)) return parsed.pathname;
    } catch { /* Chromium has not opened its owned loopback endpoint yet. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Chromium control endpoint did not become ready');
}

// Target code shares the private application network. That network does not
// authorize browser control: only the owning controller can read the cell's
// private handshake and authenticate this exact WebSocket endpoint.
async function startControlRelay(pathname) {
  const active = new Set();
  const server = http.createServer({maxHeaderSize:8192,headersTimeout:5000,requestTimeout:5000}, (_request,response) => {
    response.writeHead(401, {'connection':'close','content-length':'0'}); response.end();
  });
  server.maxConnections = 64; server.maxHeadersCount = 32; server.setTimeout(5000);
  server.on('clientError', (_error,socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  server.on('upgrade', (request,socket,head) => {
    const connection = ++relayConnection;
    const count = name => request.rawHeaders.filter((value,index) => index%2===0 && value.toLowerCase()===name).length;
    const supplied = request.headers.authorization;
    const expected = `Bearer ${controlCapability}`;
    const authorized = count('authorization')===1 && typeof supplied==='string' && /^Bearer [a-f0-9]{64}$/.test(supplied)
      && supplied.length===expected.length && timingSafeEqual(Buffer.from(supplied),Buffer.from(expected));
    if (!authorized) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
    if (request.method!=='GET' || request.url!==pathname || count('upgrade')!==1 || request.headers.upgrade?.toLowerCase()!=='websocket'
      || count('connection')!==1 || request.headers.connection?.toLowerCase()!=='upgrade'
      || count('sec-websocket-key')!==1 || !/^[A-Za-z0-9+/]{22}==$/.test(request.headers['sec-websocket-key']??'')
      || count('sec-websocket-version')!==1 || request.headers['sec-websocket-version']!=='13'
      || request.headers.origin!==undefined || request.headers['content-length']!==undefined || request.headers['transfer-encoding']!==undefined) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
    }
    socket.setTimeout(0);
    let close;
    close=proxyHttpUpgrade(request,socket,head,{url:`http://127.0.0.1:${port}${pathname}`,expiresAt:startupDeadline,
      onClose:event=>{active.delete(close);recordRelayClose(connection,event.reason.startsWith('upstream')?'chromium-peer-close':'gateway-peer-close');}});
    active.add(close);
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(controlPort,'0.0.0.0',resolve);});
  return {close(){for(const close of active)close();active.clear();server.close();}};
}

await mkdir(profile, { recursive: true, mode: 0o700 });
await mkdir(cache, { recursive: true, mode: 0o700 });
const originProxy = await installOwnedOriginProxy(root);
const chromium = process.env.WORLDS_CHROMIUM_BINARY ?? '/usr/bin/chromium-browser';
// The page under test can influence Chromium diagnostics. Never relay its raw
// stderr to host logs; retain a bounded digest and process exit facts instead.
const stderrHash = createHash('sha256');
let stderrBytes = 0, stderrTruncated = false, terminalPublished = false, stopping = false;
function publishTerminal(phase, exitCode = null, exitSignal = null, spawnErrorCode = null) {
  if (terminalPublished) return;
  terminalPublished = true;
  const event = { kind: 'WorldsBrowserCellTerminal', version: 1, phase,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    exitSignal: typeof exitSignal === 'string' ? exitSignal : null,
    spawnErrorCode: typeof spawnErrorCode === 'string' && /^[A-Z0-9_]{1,32}$/.test(spawnErrorCode) ? spawnErrorCode : null,
    displayExitCode: Number.isInteger(displayTermination?.exitCode) ? displayTermination.exitCode : null,
    displayExitSignal: typeof displayTermination?.exitSignal === 'string' ? displayTermination.exitSignal : null,
    displaySpawnErrorCode: typeof displayTermination?.spawnErrorCode === 'string' && /^[A-Z0-9_]{1,32}$/.test(displayTermination.spawnErrorCode) ? displayTermination.spawnErrorCode : null,
    stderrBytes, stderrTruncated, stderrDigest: `sha256:${stderrHash.digest('hex')}` };
  try { writeSync(2, `WORLDS_BROWSER_TERMINAL=${JSON.stringify(event)}\n`); } catch { /* Exit still fails closed if the log pipe is unavailable. */ }
}
const xvfb = spawn('/usr/bin/Xvfb', [display, '-screen', '0', displayGeometry, '-nolisten', 'tcp', '-noreset'], { stdio: 'ignore' });
let displayTermination = null;
const displayClosed = new Promise(resolve => {
  xvfb.once('error', error => { displayTermination = { spawnErrorCode: error.code ?? null }; resolve(); });
  xvfb.once('close', (exitCode, exitSignal) => { displayTermination ??= { exitCode, exitSignal }; resolve(); });
});
async function waitForDisplay() {
  while (Date.now() < startupDeadline) {
    if (displayTermination) throw new Error('Owned virtual display ended before it was ready');
    try {
      await new Promise((resolve, reject) => {
        const socket = net.createConnection({ path: '/tmp/.X11-unix/X99' });
        socket.setTimeout(100, () => socket.destroy(new Error('Virtual display socket timed out')));
        socket.once('connect', () => { socket.setTimeout(0); socket.end(); resolve(); });
        socket.once('error', reject);
      });
      return;
    } catch { /* The virtual display has not opened its local socket yet. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Owned virtual display did not become ready');
}
let child;
let phase = 'display';
try {
  await waitForDisplay();
} catch (error) {
  publishTerminal(phase, displayTermination?.exitCode, displayTermination?.exitSignal, displayTermination?.spawnErrorCode);
  xvfb.kill('SIGTERM');
  originProxy.close();
  throw error;
}
child = spawn(chromium, [
  '--no-first-run', '--no-default-browser-check', '--no-sandbox',
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-breakpad', '--disable-crash-reporter', '--disable-gpu', '--disable-features=HttpsUpgrades',
  '--disable-dev-shm-usage', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, `--disk-cache-dir=${cache}`, '--disk-cache-size=33554432',
  ...originProxy.args, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, DISPLAY: display, HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root } });
let childTermination = null;
let settleChild;
const childClosed = new Promise(resolve => { settleChild = resolve; });
child.once('error', error => { childTermination = { exitCode: null, exitSignal: null, spawnErrorCode: error.code ?? null }; settleChild(childTermination); });
child.once('close', (exitCode, exitSignal) => {
  if (!childTermination) { childTermination = { exitCode, exitSignal, spawnErrorCode: null }; settleChild(childTermination); }
});
child.stderr.on('data', value => {
  if (terminalPublished) return;
  const bytes = Buffer.from(value), remaining = Math.max(0, 65536 - stderrBytes);
  stderrHash.update(bytes.subarray(0, remaining));
  stderrBytes += Math.min(bytes.length, remaining);
  if (bytes.length > remaining) stderrTruncated = true;
});
phase = 'control-endpoint';
try {
  const pathname = await endpoint(() => childTermination !== null || displayTermination !== null);
  phase = 'control-relay';
  const relay = await startControlRelay(pathname);
  phase = 'storage-observation';
  const [cacheStorage, cacheProcessStorage] = await Promise.all([storage(cache), storage(profile)]);
  phase = 'handshake';
  await writeFile(handshakePath, `${JSON.stringify({
    version: 2, transport: 'cdp-relay-v1', controlAuth: {scheme:'bearer',capability:controlCapability}, browser: 'chromium', endpoint: `ws://127.0.0.1:${controlPort}${pathname}`,
    display: { kind: 'owned-xvfb', name: display, geometry: displayGeometry },
    cacheStorage: { ...cacheStorage, cache, configuredCacheBytes: 33554432 },
    cacheProcessStorage: { ...cacheProcessStorage, profile, configuredFloor: 33554432, scope: 'Owned Chromium profile and process-written state share the browser-cell tmpfs; the cell tmpfs is the physical quota' },
  })}\n`, { mode: 0o600 });
  phase = 'active';
  await new Promise((resolve, reject) => {
    const stop = signal => { stopping = true; relay.close(); child.kill(signal); resolve(); };
    process.once('SIGTERM', () => stop('SIGTERM')); process.once('SIGINT', () => stop('SIGINT'));
    void childClosed.then(({exitCode,exitSignal,spawnErrorCode}) => {
      if (stopping) return;
      publishTerminal(phase,exitCode,exitSignal,spawnErrorCode);
      reject(new Error('Chromium exited before shutdown'));
    });
    void displayClosed.then(() => {
      if (stopping) return;
      reject(new Error('Owned virtual display exited before shutdown'));
    });
  });
} catch (error) {
  if (!stopping) publishTerminal(phase, childTermination?.exitCode??child.exitCode, childTermination?.exitSignal??child.signalCode, childTermination?.spawnErrorCode??null);
  throw error;
} finally {
  stopping = true;
  originProxy.close();
  child.kill('SIGTERM');
  xvfb.kill('SIGTERM');
}
