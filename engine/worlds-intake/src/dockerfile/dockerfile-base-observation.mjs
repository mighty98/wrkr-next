import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {compileRepositoryDiscovery} from '@thewrkr/worlds-intake/repository/repository-discovery';

const sha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;

/** Read committed Dockerfile bytes and describe floating bases without asking a
 * daemon or registry what a tag means. The receipt is an evidence frontier,
 * never a tag-to-digest mapping or build admission. */
export function observeDockerfileBaseIdentity({repository,commit,dockerfile}={}) {
  if(typeof repository!=='string'||!path.isAbsolute(repository)||typeof commit!=='string'||!/^[a-f0-9]{40,64}$/i.test(commit)||typeof dockerfile!=='string'||!dockerfile||dockerfile.startsWith('/')||dockerfile.split('/').includes('..')||!/(^|\/)Dockerfile[^/]*$/i.test(dockerfile)) throw refusal('INVALID_DOCKERFILE_BASE_OBSERVATION','Absolute repository, full commit, and committed Dockerfile path required');
  const discovery=compileRepositoryDiscovery({repository,commit});
  const evidence=discovery.evidence.find(item=>item.path===dockerfile);
  if(!evidence||typeof evidence.digest!=='string')throw refusal('DOCKERFILE_NOT_DISCOVERED','Dockerfile is not exact pinned discovery evidence');
  let source;try{source=execFileSync('git',['-C',repository,'show',`${discovery.source.commit}:${dockerfile}`],{encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:1024*1024});}catch{throw refusal('DOCKERFILE_UNREADABLE','Dockerfile cannot be read from pinned Git source');}
  if(sha(source)!==evidence.digest)throw refusal('DOCKERFILE_EVIDENCE_DRIFT','Committed Dockerfile bytes differ from discovery evidence');
  const lines=source.split(/\r?\n/), stages=new Set(lines.map(line=>/^\s*FROM\s+(?:--platform=[^\s]+\s+)?[^\s]+\s+AS\s+([^\s]+)\s*$/i.exec(line)?.[1]?.toLowerCase()).filter(Boolean)), frontier=[];
  for(const [offset,line] of lines.entries()) {
    const lineNumber=offset+1, sourceRange={startLine:lineNumber,endLine:lineNumber};
    const from=/^\s*FROM\s+(?:--platform=[^\s]+\s+)?([^\s]+)(?:\s+AS\s+[^\s]+)?\s*$/i.exec(line);
    if(from) { const reference=from[1]; if(stages.has(reference.toLowerCase())||reference==='scratch'||/@sha256:[a-f0-9]{64}$/i.test(reference))continue; frontier.push({kind:reference.startsWith('$')||reference.includes('${')?'dynamic-base-reference':'image-tag-reference',instruction:'from',reference,sourceRange,sourceDigest:evidence.digest,resolution:'unresolved-no-network',tagIdentity:'not-assumed'}); continue; }
    const copy=/^\s*(?:COPY|ADD)\s+(?:--[^\s]+\s+)*--from=([^\s]+)/i.exec(line);
    if(!copy)continue; const reference=copy[1];
    if(stages.has(reference.toLowerCase())||/^\d+$/.test(reference)||!/[/:@]/.test(reference)||/@sha256:[a-f0-9]{64}$/i.test(reference))continue;
    frontier.push({kind:reference.startsWith('$')||reference.includes('${')?'dynamic-copy-image-reference':'image-tag-reference',instruction:'copy-from',reference,sourceRange,sourceDigest:evidence.digest,resolution:'unresolved-no-network',tagIdentity:'not-assumed'});
  }
  const body={kind:'WorldsDockerfileBaseIdentityObservation',version:1,status:'observed',source:discovery.source,discoveryDigest:discovery.capsule?.discoveryDigest??digest(discovery),dockerfile:{path:dockerfile,digest:evidence.digest},policy:{network:false,registryLookup:false,daemonLookup:false,tagIdentity:'never-assumed',execution:'not-authorized'},frontier};
  return Object.freeze({...body,digest:digest(body)});
}
function refusal(code,message){return Object.assign(new Error(message),{name:'DockerfileBaseObservationRefusal',code});}
