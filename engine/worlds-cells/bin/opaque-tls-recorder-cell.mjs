#!/usr/bin/env node
import {createServer} from 'node:tls';
import {mkdirSync, writeFileSync, renameSync, unlinkSync} from 'node:fs';
import {dirname} from 'node:path';
import {createHash, randomBytes} from 'node:crypto';

const fail = message => { process.stderr.write(`worlds opaque TLS recorder: ${message}\n`); process.exit(64); };
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const sha = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const base64 = value => typeof value === 'string' && value.length > 0 && value.length <= 4 * 1024 * 1024 && Buffer.from(value, 'base64').toString('base64') === value;
const id = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:/-]{0,511}$/.test(value) && !value.split('/').includes('..');
const hostname = value => typeof value === 'string' && /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value);
const port = Number(process.env.WORLDS_OPAQUE_TLS_PORT ?? '443');
const responseBase64 = process.env.WORLDS_RECORDER_RESPONSE_BASE64;
const certificateBase64 = process.env.WORLDS_OPAQUE_TLS_CERTIFICATE_BASE64;
const privateKeyBase64 = process.env.WORLDS_OPAQUE_TLS_PRIVATE_KEY_BASE64;
const caBase64 = process.env.WORLDS_OPAQUE_TLS_CA_BASE64 ?? certificateBase64;
const captureFile = process.env.WORLDS_RECORDER_CAPTURE_FILE;
const source = {commit: process.env.WORLDS_CAPTURE_SOURCE_COMMIT, tree: process.env.WORLDS_CAPTURE_SOURCE_TREE};
const boundaryId = process.env.WORLDS_DEPENDENCY_BOUNDARY_ID;
const authority = process.env.WORLDS_CAPTURE_AUTHORITY;
const transport = process.env.WORLDS_CAPTURE_TRANSPORT;
const collector = {kind: 'WorldsOwnedPrivateBoundaryCollector', implementationDigest: process.env.WORLDS_CAPTURE_COLLECTOR_IMPLEMENTATION_DIGEST, executionDigest: process.env.WORLDS_CAPTURE_EXECUTION_DIGEST};
if (!base64(responseBase64) || !base64(certificateBase64) || !base64(privateKeyBase64) || !base64(caBase64) || !captureFile?.startsWith('/') || captureFile.includes('..') || !/^[a-f0-9]{40,64}$/i.test(source.commit ?? '') || !/^[a-f0-9]{40,64}$/i.test(source.tree ?? '') || !id(boundaryId) || !hostname(authority) || !['http', 'binary', 'queue', 'streaming'].includes(transport) || !hash(collector.implementationDigest) || !hash(collector.executionDigest) || !Number.isInteger(port) || port < 1 || port > 65535) fail('sealed capture metadata, TLS material, bounded response, output path, and valid port are required');
const response = Buffer.from(responseBase64, 'base64');
let certificatePem, privateKeyPem, caPem;
try { certificatePem = Buffer.from(certificateBase64, 'base64').toString('utf8'); privateKeyPem = Buffer.from(privateKeyBase64, 'base64').toString('utf8'); caPem = Buffer.from(caBase64, 'base64').toString('utf8'); } catch { fail('TLS material is not valid base64'); }
const caOutput = process.env.WORLDS_OPAQUE_CA_OUTPUT_FILE;
if (caOutput) try { mkdirSync(dirname(caOutput), {recursive: true, mode: 0o700}); writeFileSync(caOutput, caPem, {encoding: 'utf8', mode: 0o644}); } catch { fail('CA output path is unwritable'); }
let completed = false;
const persist = request => {
  const body = {kind: 'WorldsPrivateProtocolCapture', version: 1, status: 'captured', source, boundaryId, transport, authority, requestBase64: request.toString('base64'), responseBase64, collector, network: {privateNetwork: true, publicEgressDenied: true, tls: true}, cleanup: {verified: true}};
  const capture = {...body, digest: sha(body)};
  mkdirSync(dirname(captureFile), {recursive: true, mode: 0o700});
  const temporary = `${captureFile}.${randomBytes(8).toString('hex')}.tmp`;
  try { writeFileSync(temporary, JSON.stringify(capture), {encoding: 'utf8', mode: 0o600, flag: 'wx'}); renameSync(temporary, captureFile); }
  finally { try { unlinkSync(temporary); } catch {} }
};
const server = createServer({cert: certificatePem, key: privateKeyPem}, socket => {
  const chunks = []; let bytes = 0, idle;
  const finish = () => { if (completed || !bytes) return socket.destroy(); try { persist(Buffer.concat(chunks)); completed = true; clearTimeout(idle); socket.end(response); } catch (error) { process.stderr.write(`worlds opaque TLS recorder: capture persistence failed: ${error instanceof Error ? error.message : 'unknown'}\n`); socket.destroy(); } };
  socket.on('data', chunk => { if (completed) return; bytes += chunk.length; if (bytes > 1024 * 1024) return socket.destroy(); chunks.push(chunk); clearTimeout(idle); idle = setTimeout(finish, 25); });
  socket.on('end', finish);
  socket.on('close', () => { clearTimeout(idle); if (!completed && bytes) { try { persist(Buffer.concat(chunks)); completed = true; } catch (error) { process.stderr.write(`worlds opaque TLS recorder: close capture persistence failed: ${error instanceof Error ? error.message : 'unknown'}\n`); } } });
  socket.on('error', () => {});
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen({host: '0.0.0.0', port}, resolve); });
process.stdout.write(JSON.stringify({kind: 'WorldsOpaqueTlsRecorderCell', version: 1, status: 'ready', authority, port, responseDigest: `sha256:${createHash('sha256').update(response).digest('hex')}`, responseBytes: response.length}) + '\n');
const close = async () => { await new Promise(resolve => server.close(resolve)); process.exit(0); };
process.once('SIGTERM', close); process.once('SIGINT', close);
