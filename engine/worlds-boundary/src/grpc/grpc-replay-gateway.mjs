import {createHash} from 'node:crypto';
import {createSecureServer} from 'node:http2';
import {requireHostAdmissionKey, sealHostAdmission, verifyHostAdmission} from '@thewrkr/worlds-boundary/core/host-admission';
const sha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const canonical=value=>JSON.stringify(value,(_,entry)=>entry&&typeof entry==='object'&&!Array.isArray(entry)?Object.fromEntries(Object.keys(entry).sort().map(key=>[key,entry[key]])):entry);
const sealedSha=value=>sha(canonical(value));
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/i.test(value);
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const method=value=>typeof value==='string'&&/^\/[A-Za-z][A-Za-z0-9_.]*(?:\/[A-Za-z][A-Za-z0-9_]*)$/.test(value);
const identifier=value=>typeof value==='string'&&/^[A-Za-z][A-Za-z0-9_.:/-]{0,511}$/.test(value)&&!value.split('/').includes('..');
const source=value=>plain(value)&&/^[a-f0-9]{40,64}$/i.test(value.commit)&&/^[a-f0-9]{40,64}$/i.test(value.tree);
const authority=value=>typeof value==='string'&&/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value);
const maxBytes=1024*1024;

/** The SecretStore purpose whose derived key seals replay checkpoints. */
export const GRPC_REPLAY_ADMISSION_KEY_PURPOSE='grpc-replay-checkpoint';

/** Build a private replay checkpoint. Raw protobuf frames stay in the model
 * checkpoint, never the portable observation receipt. The checkpoint is the
 * admission a replay cell serves, so it is HMAC-sealed with the host key:
 * a caller can recompute digests but cannot mint or reseal a checkpoint. */
export function createGrpcReplayCheckpoint({observation,requestBase64,responseBase64,status='0',key}={}) {
  requireHostAdmissionKey(key);
  const {digest,...body}=observation??{};
  if(observation?.kind!=='WorldsGrpcProtocolObservation'||observation.version!==1||observation.status!=='observed'||observation.stream?.kind!=='unary'||!hash(digest)||sealedSha(body)!==digest)throw new Error('Sealed unary gRPC observation required');
  if(typeof requestBase64!=='string'||typeof responseBase64!=='string'||typeof status!=='string'||!/^\d{1,2}$/.test(status))throw new Error('Exact gRPC frame payloads and status required');
  const request=Buffer.from(requestBase64,'base64'),response=Buffer.from(responseBase64,'base64');
  if(!request.length||!response.length||request.length>maxBytes||response.length>maxBytes||request.toString('base64')!==requestBase64||response.toString('base64')!==responseBase64)throw new Error('Invalid or oversized gRPC checkpoint frames');
  if(observation.request.frameDigests.length!==1||observation.response.frameDigests.length!==1||observation.request.frameDigests[0]!==sha(request)||observation.response.frameDigests[0]!==sha(response))throw new Error('gRPC checkpoint frames do not match sealed observation digests');
  const body2={kind:'WorldsGrpcReplayCheckpoint',version:1,transport:'grpc-protobuf-opaque-v1',observationDigest:digest,source:observation.source,boundaryId:observation.boundaryId,authority:observation.authority,method:observation.method,requestDigest:sha(request),responseDigest:sha(response),requestBase64,responseBase64,status};
  return sealHostAdmission(body2,key);
}

/** Verify the private checkpoint and its host HMAC before it enters a
 * runtime or cache. */
export function verifyGrpcReplayCheckpoint(checkpoint,{key}={}) {
  requireHostAdmissionKey(key);
  const {digest,...body}=checkpoint??{};
  if(!plain(checkpoint)||Object.keys(checkpoint).some(field=>!['kind','version','transport','observationDigest','source','boundaryId','authority','method','requestDigest','responseDigest','requestBase64','responseBase64','status','keyId','hmacSha256','digest'].includes(field))||checkpoint.kind!=='WorldsGrpcReplayCheckpoint'||checkpoint.version!==1||checkpoint.transport!=='grpc-protobuf-opaque-v1'||!hash(digest)||sealedSha(body)!==digest||!hash(checkpoint.observationDigest)||!source(checkpoint.source)||!identifier(checkpoint.boundaryId)||!authority(checkpoint.authority)||!method(checkpoint.method)||!hash(checkpoint.requestDigest)||!hash(checkpoint.responseDigest)||typeof checkpoint.requestBase64!=='string'||typeof checkpoint.responseBase64!=='string'||typeof checkpoint.status!=='string'||!/^\d{1,2}$/.test(checkpoint.status))throw new Error('Sealed gRPC replay checkpoint required');
  const request=Buffer.from(checkpoint.requestBase64,'base64'),response=Buffer.from(checkpoint.responseBase64,'base64');
  if(!request.length||!response.length||request.length>maxBytes||response.length>maxBytes||request.toString('base64')!==checkpoint.requestBase64||response.toString('base64')!==checkpoint.responseBase64||sha(request)!==checkpoint.requestDigest||sha(response)!==checkpoint.responseDigest)throw new Error('gRPC checkpoint payload integrity mismatch');
  verifyHostAdmission(checkpoint,key,'gRPC replay checkpoint');
  return Object.freeze(structuredClone(checkpoint));
}

/** Start an owned TLS HTTP/2 unary replay cell. It accepts only the exact
 * observed :authority, method, content-type, and binary request frame.
 * `onExchange`, when given, receives one record per stream: its gRPC method
 * path and whether the checkpoint matched it. */
export async function startGrpcReplayGateway({checkpoint,tls,host='127.0.0.1',port=0,key,onExchange}={}) {
  checkpoint=verifyGrpcReplayCheckpoint(checkpoint,{key});
  if(!tls?.certificatePem||!tls?.privateKeyPem||!['127.0.0.1','::1','0.0.0.0'].includes(host)||!Number.isInteger(port)||port<0||port>65535||(onExchange!==undefined&&typeof onExchange!=='function'))throw new Error('Private TLS listener required');
  const report=value=>{try{onExchange?.(value);}catch{}};
  const expected=Buffer.from(checkpoint.requestBase64,'base64'),response=Buffer.from(checkpoint.responseBase64,'base64');
  const server=createSecureServer({cert:tls.certificatePem,key:tls.privateKeyPem,allowHTTP1:false});
  server.on('stream',(stream,headers)=>{const chunks=[];let bytes=0;stream.on('data',chunk=>{bytes+=chunk.length;if(bytes<=maxBytes)chunks.push(chunk);else stream.close();});stream.on('end',()=>{const ok=bytes<=maxBytes&&headers[':method']==='POST'&&headers[':path']===checkpoint.method&&String(headers[':authority']??'').replace(/:\d+$/,'').toLowerCase()===checkpoint.authority.toLowerCase()&&String(headers['content-type']??'').startsWith('application/grpc')&&Buffer.concat(chunks).equals(expected);report({method:String(headers[':path']??''),matched:ok});if(!ok){stream.respond({':status':404,'grpc-status':'12'});stream.end();return;}// gRPC carries a reply's status in trailers after its message; clients
    // such as grpc-go reject a message whose stream ends without them.
    stream.respond({':status':200,'content-type':'application/grpc'},{waitForTrailers:true});stream.once('wantTrailers',()=>stream.sendTrailers({'grpc-status':checkpoint.status}));stream.end(response);});});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen({host,port},resolve)});const address=server.address();return Object.freeze({authority:checkpoint.authority,port:typeof address==='object'?address.port:port,close:()=>new Promise(resolve=>server.close(resolve))});
}

/** Admit a sealed unary checkpoint as a reusable exact-replay protocol model.
 * This intentionally does not represent a stateful protobuf implementation;
 * that needs the separate descriptor-and-state contract required by the
 * observation compiler. */
export function admitGrpcReplayModel({requirement, checkpoint, key} = {}) {
  const {digest: requirementDigest, ...requirementBody} = requirement ?? {};
  const {digest: checkpointDigest, ...checkpointBody} = checkpoint ?? {};
  if (requirement?.kind !== 'WorldsGrpcModelRequirement' || requirement.version !== 1 || requirement.status !== 'model-required' || requirement.mode !== 'exact-replay-observation-required' || !hash(requirementDigest) || sealedSha(requirementBody) !== requirementDigest) throw new Error('Sealed exact-replay gRPC model requirement required');
  try { verifyGrpcReplayCheckpoint(checkpoint, {key}); } catch { throw new Error('Checkpoint does not satisfy the exact gRPC model requirement'); }
  if (!hash(checkpointDigest) || sealedSha(checkpointBody) !== checkpointDigest || checkpoint.observationDigest !== requirement.observationDigest || checkpoint.boundaryId !== requirement.boundaryId || checkpoint.method !== requirement.method || checkpoint.source?.commit !== requirement.source?.commit || checkpoint.source?.tree !== requirement.source?.tree) throw new Error('Checkpoint does not satisfy the exact gRPC model requirement');
  const body = { kind: 'WorldsGrpcReplayModel', version: 1, status: 'admitted', fidelity: 'record-replay', source: requirement.source, boundaryId: requirement.boundaryId, method: requirement.method, observationDigest: requirement.observationDigest, checkpointDigest, cacheKey: sealedSha({ transport: checkpoint.transport, checkpointDigest }), runtime: { kind: 'WorldsOwnedProtocolCell', cell: 'grpc-replay', command: ['node', 'packages/worlds-cells/bin/grpc-replay-cell.mjs'], publicEgress: 'denied', tls: 'mounted-owned-material' }, limitations: ['Matches one sealed unary request frame exactly.', 'Stateful simulation requires a descriptor-and-state contract.'] };
  return Object.freeze({ ...body, digest: sealedSha(body) });
}
