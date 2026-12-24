#!/usr/bin/env node
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {startGrpcReplayGateway} from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';

const fail = message => { process.stderr.write(`worlds grpc replay cell: ${message}\n`); process.exit(64); };
const checkpointRaw = process.env.WORLDS_GRPC_REPLAY_CHECKPOINT;
const checkpointPath = process.env.WORLDS_GRPC_REPLAY_CHECKPOINT_FILE;
const certificatePath = process.env.WORLDS_GRPC_TLS_CERTIFICATE_FILE;
const keyPath = process.env.WORLDS_GRPC_TLS_PRIVATE_KEY_FILE;
const certificateBase64 = process.env.WORLDS_GRPC_TLS_CERTIFICATE_BASE64;
const privateKeyBase64 = process.env.WORLDS_GRPC_TLS_PRIVATE_KEY_BASE64;
const caBase64 = process.env.WORLDS_GRPC_TLS_CA_BASE64;
const caOutputPath = process.env.WORLDS_GRPC_CA_OUTPUT_FILE;
const port = Number(process.env.WORLDS_GRPC_TLS_PORT ?? '443');
// The host gRPC replay admission key re-verifies the checkpoint HMAC here, so
// a checkpoint that reaches this cell without the host's seal never serves.
const replayKeyBase64 = process.env.WORLDS_GRPC_REPLAY_KEY_BASE64;
if ((!checkpointRaw && !checkpointPath) || (checkpointRaw && checkpointPath) || (!!certificatePath === !!certificateBase64) || (!!keyPath === !!privateKeyBase64) || !certificatePath !== !keyPath || !Number.isInteger(port) || port < 1 || port > 65535 || typeof replayKeyBase64 !== 'string' || !replayKeyBase64) fail('one checkpoint source, one TLS certificate/key source, the host replay key, and valid port are required');
const key = Buffer.from(replayKeyBase64, 'base64');
if (key.toString('base64') !== replayKeyBase64) fail('host replay key base64 is invalid');
let checkpoint;
try { checkpoint = JSON.parse(checkpointPath ? readFileSync(checkpointPath, 'utf8') : checkpointRaw); } catch { fail('checkpoint is unreadable JSON'); }
let tls, caPem;
try { tls = { certificatePem: certificateBase64 ? Buffer.from(certificateBase64, 'base64').toString('utf8') : readFileSync(certificatePath, 'utf8'), privateKeyPem: privateKeyBase64 ? Buffer.from(privateKeyBase64, 'base64').toString('utf8') : readFileSync(keyPath, 'utf8') }; caPem = caBase64 ? Buffer.from(caBase64, 'base64').toString('utf8') : tls.certificatePem; if ((certificateBase64 && Buffer.from(tls.certificatePem, 'utf8').toString('base64') !== certificateBase64) || (privateKeyBase64 && Buffer.from(tls.privateKeyPem, 'utf8').toString('base64') !== privateKeyBase64) || (caBase64 && Buffer.from(caPem, 'utf8').toString('base64') !== caBase64)) throw new Error('TLS base64 is invalid'); } catch { fail('TLS material is unreadable'); }
if (caOutputPath) { try { mkdirSync(dirname(caOutputPath), { recursive: true, mode: 0o700 }); writeFileSync(caOutputPath, caPem, { encoding: 'utf8', mode: 0o644 }); } catch { fail('CA output path is unwritable'); } }
let gateway;
try { gateway = await startGrpcReplayGateway({ checkpoint, tls, host: '0.0.0.0', port, key }); }
catch (error) { fail(error instanceof Error ? error.message : 'gateway startup failed'); }
// Stop handlers are in place before readiness is announced, so a supervisor
// that stops the cell as soon as it is ready always gets a clean exit.
let closing = false;
const close = async () => { if (closing) return; closing = true; await gateway.close(); process.exit(0); };
process.once('SIGTERM', close); process.once('SIGINT', close);
process.stdout.write(JSON.stringify({ kind: 'WorldsGrpcReplayCell', version: 1, status: 'ready', authority: gateway.authority, port: gateway.port, checkpointDigest: checkpoint.digest }) + '\n');
