import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {compileRepositoryDiscovery} from '@thewrkr/worlds-intake/repository/repository-discovery';

const sha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;

/** Observe only committed Compose image declarations. Registry and local daemon
 * state are deliberately unavailable, so a tag remains a frontier not an ID. */
export function observeComposeImageIdentity({repository,commit,compose}={}) {
  if(typeof repository!=='string'||!path.isAbsolute(repository)||typeof commit!=='string'||!/^[a-f0-9]{40,64}$/i.test(commit)||typeof compose!=='string'||!/(^|\/)(?:compose|docker-compose)\.(?:ya?ml)$/i.test(compose)||compose.startsWith('/')||compose.split('/').includes('..'))throw refusal('INVALID_COMPOSE_IMAGE_OBSERVATION','Absolute repository, full commit, and committed Compose path required');
  const discovery=compileRepositoryDiscovery({repository,commit}), evidence=discovery.evidence.find(item=>item.path===compose);
  if(!evidence?.digest)throw refusal('COMPOSE_NOT_DISCOVERED','Compose file is not exact pinned discovery evidence');
  let source;try{source=execFileSync('git',['-C',repository,'show',`${discovery.source.commit}:${compose}`],{encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:1024*1024});}catch{throw refusal('COMPOSE_UNREADABLE','Compose file cannot be read from pinned Git source');}
  if(sha(source)!==evidence.digest)throw refusal('COMPOSE_EVIDENCE_DRIFT','Committed Compose bytes differ from discovery evidence');
  let inServices=false, service=null;const frontier=[];
  for(const [offset,line] of source.split(/\r?\n/).entries()) {const lineNumber=offset+1;if(/^services:\s*(?:#.*)?$/i.test(line)){inServices=true;service=null;continue;}if(inServices&&/^[^\s#][^:]*:\s*(?:#.*)?$/.test(line)){inServices=false;service=null;continue;}if(!inServices)continue;const serviceMatch=/^ {2}([A-Za-z0-9_.-]+):\s*(?:#.*)?$/.exec(line);if(serviceMatch){service=serviceMatch[1];continue;}const imageMatch=/^ {4}image:\s*([^#\s]+|['"][^'"]+['"])(?:\s+#.*)?$/.exec(line);if(!imageMatch||!service)continue;const reference=imageMatch[1].replace(/^['"]|['"]$/g,'');if(/@sha256:[a-f0-9]{64}$/i.test(reference))continue;frontier.push({kind:reference.includes('${')?'dynamic-compose-image-reference':'compose-image-tag-reference',service,reference,sourceRange:{startLine:lineNumber,endLine:lineNumber},sourceDigest:evidence.digest,resolution:'unresolved-no-network',tagIdentity:'not-assumed'});}
  const body={kind:'WorldsComposeImageIdentityObservation',version:1,status:'observed',source:discovery.source,discoveryDigest:discovery.capsule?.discoveryDigest??digest(discovery),compose:{path:compose,digest:evidence.digest},policy:{network:false,registryLookup:false,daemonLookup:false,tagIdentity:'never-assumed',execution:'not-authorized'},frontier};return Object.freeze({...body,digest:digest(body)});
}
function refusal(code,message){return Object.assign(new Error(message),{name:'ComposeImageObservationRefusal',code});}
