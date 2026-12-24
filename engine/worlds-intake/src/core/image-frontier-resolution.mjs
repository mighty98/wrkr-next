import {createHash} from 'node:crypto';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {observeDockerfileBaseIdentity} from '@thewrkr/worlds-intake/dockerfile/dockerfile-base-observation';
import {observeComposeImageIdentity} from '@thewrkr/worlds-intake/core/compose-image-observation';

const canonical=value=>JSON.stringify(stable(value));
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)])):value;
const frontierDigest=value=>`sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const normalizedRepository=reference=>{let value=reference.split('@')[0],slash=value.lastIndexOf('/'),colon=value.lastIndexOf(':');if(colon>slash)value=value.slice(0,colon);return value.replace(/^docker\.io\/library\//,'').replace(/^index\.docker\.io\/library\//,'').replace(/^library\//,'');};

/** Resolve only an exact, previously observed static image frontier via an
 * owned backend. A tag is never trusted from cache: explicit network authority
 * pulls it, inspection yields a registry digest, and the receipt binds that
 * result to the original topology coordinate. */
export async function resolveObservedImageFrontier({repository,commit,kind,path,observation,backend,platform,allowNetwork=false}={}) {
  if(!backend||typeof backend.run!=='function'||typeof backend.identity!=='function'||allowNetwork!==true)throw refusal('OWNED_NETWORKED_BACKEND_REQUIRED','Resolution requires an owned backend and explicit network authority');
  if(kind!=='dockerfile'&&kind!=='compose'||typeof path!=='string'||!observation)throw refusal('INVALID_IMAGE_FRONTIER_REQUEST','Request needs a Dockerfile or Compose observation and path');
  const current=kind==='dockerfile'?observeDockerfileBaseIdentity({repository,commit,dockerfile:path}):observeComposeImageIdentity({repository,commit,compose:path});
  if(canonical(observation)!==canonical(current))throw refusal('IMAGE_FRONTIER_OBSERVATION_MISMATCH','Resolution request does not match the exact current source-bound frontier');
  if(platform!==undefined&&!/^[a-z0-9]+\/[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/.test(platform))throw refusal('INVALID_IMAGE_FRONTIER_PLATFORM','Platform must be a normalized OCI platform');
  const engine=await backend.identity(), resolved=[], unresolved=[];
  for(const frontier of current.frontier){if(!['image-tag-reference','compose-image-tag-reference'].includes(frontier.kind)){unresolved.push({frontierDigest:frontierDigest(frontier),kind:frontier.kind,reference:frontier.reference,reason:'dynamic-reference'});continue;}await backend.run(['pull',...(platform?['--platform',platform]:[]),frontier.reference],{timeout:1800000,discardOutput:true});const data=JSON.parse(await backend.run(['image','inspect',...(platform?['--platform',platform]:[]),frontier.reference]));const record=data?.[0], repoDigest=(record?.RepoDigests??[]).find(value=>typeof value==='string'&&normalizedRepository(value)===normalizedRepository(frontier.reference)&&/@sha256:[a-f0-9]{64}$/i.test(value));if(!repoDigest)throw refusal('IMAGE_FRONTIER_DIGEST_UNAVAILABLE',`Owned backend did not return a registry digest for ${frontier.reference}`);resolved.push({frontierDigest:frontierDigest(frontier),reference:frontier.reference,resolvedReference:repoDigest,imageId:record.Id,sourceRange:frontier.sourceRange,sourceDigest:frontier.sourceDigest,...(frontier.instruction?{instruction:frontier.instruction}:{}),...(frontier.service?{service:frontier.service}:{})});}
  const topology={kind,path,digest:current[kind]?.digest??current.compose?.digest??current.dockerfile?.digest,resolutions:resolved,unresolved};
  const body={kind:'WorldsImageFrontierResolution',version:1,status:unresolved.length?'partially-resolved':'resolved',source:current.source,discoveryDigest:current.discoveryDigest,observationDigest:current.digest,backend:engine,policy:{network:'explicit-owned-backend',registryLookup:true,daemonLookup:true,execution:'not-authorized'},topology,topologyDigest:frontierDigest(topology)};return Object.freeze({...body,digest:digest(body)});
}
function refusal(code,message){return Object.assign(new Error(message),{name:'ImageFrontierResolutionRefusal',code});}
