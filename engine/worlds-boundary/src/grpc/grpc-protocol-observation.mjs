import { createHash } from 'node:crypto';
const sha=value=>`sha256:${createHash('sha256').update(JSON.stringify(value,(_,entry)=>entry&&typeof entry==='object'&&!Array.isArray(entry)?Object.fromEntries(Object.keys(entry).sort().map(key=>[key,entry[key]])):entry)).digest('hex')}`;
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/i.test(value);
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const source=value=>plain(value)&&/^[a-f0-9]{40,64}$/i.test(value.commit)&&/^[a-f0-9]{40,64}$/i.test(value.tree);
const id=value=>typeof value==='string'&&/^[A-Za-z][A-Za-z0-9_.:/-]{0,511}$/.test(value)&&!value.split('/').includes('..');
const method=value=>typeof value==='string'&&/^\/[A-Za-z][A-Za-z0-9_.]*(?:\/[A-Za-z][A-Za-z0-9_]*)$/.test(value);

/**
 * Seal a bounded, opaque gRPC exchange captured by an owned private proxy.
 * The payload bytes never enter the receipt.  This is deliberately a transport
 * observation, not a claim that an arbitrary protobuf exchange is modelled.
 */
export function sealGrpcProtocolObservation(input={}) {
  if(!plain(input)||Object.keys(input).some(key=>!['source','boundaryId','authority','method','request','response','stream','network','cleanup'].includes(key))||!source(input.source)||!id(input.boundaryId)||typeof input.authority!=='string'||!input.authority||!method(input.method)||!plain(input.request)||!plain(input.response)||!plain(input.stream)||!plain(input.network)||!plain(input.cleanup))throw new Error('Exact source, boundary, gRPC exchange, private network, and cleanup required');
  const frames=(value,label)=>{if(Object.keys(value).some(key=>!['frameDigests','bytes'].includes(key))||!Array.isArray(value.frameDigests)||!value.frameDigests.length||value.frameDigests.length>64||value.frameDigests.some(item=>!hash(item))||!Number.isSafeInteger(value.bytes)||value.bytes<0||value.bytes>1048576)throw new Error(`Invalid bounded ${label} frames`);};
  frames(input.request,'request');frames(input.response,'response');
  if(Object.keys(input.stream).some(key=>!['requestMessages','responseMessages','kind'].includes(key))||!Number.isInteger(input.stream.requestMessages)||input.stream.requestMessages<1||input.stream.requestMessages>64||!Number.isInteger(input.stream.responseMessages)||input.stream.responseMessages<1||input.stream.responseMessages>64||!['unary','server-stream','client-stream','bidi'].includes(input.stream.kind))throw new Error('Invalid gRPC stream shape');
  if((input.stream.kind==='unary'&&(input.stream.requestMessages!==1||input.stream.responseMessages!==1))||(input.stream.kind==='server-stream'&&input.stream.requestMessages!==1)||(input.stream.kind==='client-stream'&&input.stream.responseMessages!==1))throw new Error('gRPC stream shape conflicts with method kind');
  if(Object.keys(input.network).some(key=>!['privateNetwork','publicEgressDenied','tls','httpVersion'].includes(key))||input.network.privateNetwork!==true||input.network.publicEgressDenied!==true||input.network.tls!==true||input.network.httpVersion!=='2')throw new Error('gRPC observation requires private TLS HTTP/2 with public egress denied');
  if(Object.keys(input.cleanup).some(key=>!['verified'].includes(key))||input.cleanup.verified!==true)throw new Error('gRPC observation requires verified cleanup');
  const body={kind:'WorldsGrpcProtocolObservation',version:1,status:'observed',transport:'grpc-protobuf-opaque-v1',...input,redaction:'No protobuf payload bytes, credentials, or raw headers are retained.'};
  return Object.freeze({...body,digest:sha(body)});
}

/** A gRPC model can be admitted only after method-specific observations exist.
 * Opaque capture supports exact replay classification; stateful simulation also
 * needs a descriptor-and-state contract and is intentionally not implied. */
export function compileGrpcModelRequirement({observation,stateContract}={}) {
  const {digest,...body}=observation??{};
  if(observation?.kind!=='WorldsGrpcProtocolObservation'||observation.version!==1||observation.status!=='observed'||!hash(digest)||sha(body)!==digest)throw new Error('Sealed gRPC observation required');
  const mode=stateContract===undefined?'exact-replay-observation-required':'descriptor-state-contract-required';
  if(stateContract!==undefined&&(!plain(stateContract)||!hash(stateContract.digest)))throw new Error('gRPC state contract must be content-addressed');
  const result={kind:'WorldsGrpcModelRequirement',version:1,status:'model-required',observationDigest:digest,source:observation.source,boundaryId:observation.boundaryId,transport:observation.transport,method:observation.method,stream:observation.stream,mode,...(stateContract?{stateContractDigest:stateContract.digest}:{}),policy:{publicEgress:'denied',payloadRetention:'digest-only',model:'exact-replay-until-descriptor-state-contract'}};
  return Object.freeze({...result,digest:sha(result)});
}
