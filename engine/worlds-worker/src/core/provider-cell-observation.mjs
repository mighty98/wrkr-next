import { createHash } from 'node:crypto';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

// Runs *inside* the owned provider cell, where the loopback admin listener and
// short-lived token are reachable. It prints a deliberately token-free subset.
const program = `const fs=require('fs'),http=require('http');const token=fs.readFileSync('/tmp/worlds-provider/admin-token','utf8').trim();const get=p=>new Promise((ok,no)=>{const q=http.get({host:'127.0.0.1',port:9092,path:p,headers:{authorization:'Bearer '+token}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>r.statusCode===200?ok(JSON.parse(b)):no(Error('admin '+r.statusCode)))});q.on('error',no)});Promise.all([get('/status'),get('/observations')]).then(([s,o])=>{if(!s||!o||s.contractDigest!==o.contractDigest)throw Error('provider identity mismatch');console.log(JSON.stringify({kind:'ProviderCellPrivateObservation',version:1,worldId:s.worldId,contractDigest:s.contractDigest,tls:{caFingerprint:s.tls.caFingerprint,certificateFingerprint:s.tls.certificateFingerprint},coverage:o}));}).catch(e=>{console.error(e.message);process.exit(1)});`;

/** Prepare an argv for DockerBackend.exec. The token stays in the container,
 * is never returned or stored, and the request cannot cross the private world. */
export function prepareProviderCellPrivateObservation({ worldId, componentId, contractDigest, hostname } = {}) {
  if (typeof worldId !== 'string' || !worldId || typeof componentId !== 'string' || !componentId || !hash(contractDigest) || typeof hostname !== 'string' || !hostname) throw new Error('World, provider component, contract digest and hostname required');
  const body = { kind: 'ProviderCellPrivateObservationPlan', version: 1, worldId, componentId, contractDigest, hostname, argv: ['node', '-e', program], transport: 'container-loopback-admin-token', tokenRetention: 'none', network: 'private-only' };
  return Object.freeze({ ...body, digest: sha(body) });
}

/** Parse only the public status/coverage subset emitted by the in-cell probe. */
export function verifyProviderCellPrivateObservation({ plan, execution } = {}) {
  if (!plain(plan) || plan.kind !== 'ProviderCellPrivateObservationPlan' || !hash(plan.digest) || !plain(execution) || execution.exitCode !== 0 || typeof execution.stdout !== 'string' || execution.stdout.length > 1024 * 1024 || /admin-token|Bearer\s+/i.test(execution.stdout)) throw new Error('Provider private observation is missing or may expose an admin token');
  let value; try { value = JSON.parse(execution.stdout.trim()); } catch { throw new Error('Provider private observation is not JSON'); }
  if (!plain(value) || value.kind !== 'ProviderCellPrivateObservation' || value.version !== 1 || value.worldId !== plan.worldId || value.contractDigest !== plan.contractDigest || !plain(value.tls) || typeof value.tls.caFingerprint !== 'string' || typeof value.tls.certificateFingerprint !== 'string' || !plain(value.coverage)) throw new Error('Provider private observation does not match plan');
  return Object.freeze({ ...value, hostname: plan.hostname, probePlanDigest: plan.digest, tokenRetention: 'none', digest: sha(value) });
}
