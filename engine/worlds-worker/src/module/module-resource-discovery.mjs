import {resourceDigest,validateModuleResourceCandidates} from "@thewrkr/worlds-contracts/module-resource";
import {Worker,isMainThread,parentPort,workerData} from "node:worker_threads";
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {parse} from '@babel/parser';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {admitModuleResources} from '@thewrkr/worlds-worker/module/module-resource-world';
import {getModuleResourceProfile} from '@thewrkr/worlds-worker/module/module-resource-profiles';
const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const walk=(node,visit)=>{if(!node||typeof node!=='object')return;visit(node);for(const [key,value]of Object.entries(node)){if(['loc','start','end','comments','leadingComments','trailingComments','innerComments'].includes(key))continue;if(Array.isArray(value))value.forEach(child=>walk(child,visit));else if(value&&typeof value==='object')walk(value,visit);}};
const envMember=node=>node?.type==='MemberExpression'&&node.object?.type==='MemberExpression'&&node.object.object?.name==='process'&&node.object.property?.name==='env'?(node.computed?node.property?.value:node.property?.name):null;
/** Provisional source hypotheses only. SDK/runtime admission remains mandatory. */
async function discoverSource(source,input){
 const entry=input.entrypointPath;
 if(typeof entry!=='string'||entry.length>1024||path.posix.isAbsolute(entry)||entry.split(/[\\/]/).includes('..')||entry.includes('\0')||! /\.[cm]?[jt]s$/.test(entry))throw Error('Invalid module resource discovery entrypoint');
 const git=args=>execFileSync('git',['-C',source.repository,...args],{maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']});
 const read=file=>git(['show',`${source.revision}:${file}`]);read(entry);
 let scope=path.posix.dirname(entry);while(scope!=='.'){try{JSON.parse(read(scope+'/package.json'));break;}catch{scope=path.posix.dirname(scope);}}
 if(scope==='.') {try{JSON.parse(read('package.json'));}catch{throw Error('Module resource discovery requires a committed package owner');}}
 const prefix=scope==='.'?'':scope+'/';const files=git(['ls-tree','-r','--name-only',source.revision,'--',scope]).toString().trim().split('\n').filter(file=>/\.[cm]?[jt]s$/.test(file));
 const gaps=[{code:'RESOURCE_DISCOVERY_PROVISIONAL_SCOPE',message:'Entry-package protocol examples are provisional hypotheses; complete dependency dataflow and import reachability are not established.'}];const profile=getModuleResourceProfile('object-store.gcs-json');const examples=[];
 let matched=[];try{matched=git(['grep','-l','-I','-F',profile.uriScheme+'://',source.revision,'--',scope]).toString().trim().split('\n').map(line=>line.slice(source.revision.length+1)).filter(file=>files.includes(file));}catch(error){if(error.status!==1)throw error;}
 if(matched.length>64)gaps.push({code:'RESOURCE_DISCOVERY_EXAMPLE_LIMIT',message:'Protocol example discovery exceeded64 source files.'});
 for(const file of matched.slice(0,64)){const bytes=read(file);if(bytes.length>1024*1024)continue;let ast;try{ast=parse(bytes.toString(),{sourceType:'unambiguous',plugins:['typescript','jsx','decorators-legacy']});}catch{continue;}
 walk(ast,node=>{let key,value;if(node.type==='AssignmentExpression'){key=envMember(node.left);value=node.right?.value;}else if(node.type==='CallExpression'&&node.callee?.type==='MemberExpression'&&node.callee.property?.name==='stubEnv'&&node.arguments.length===2){key=node.arguments[0]?.value;value=node.arguments[1]?.value;}
 if(typeof key==='string'&&/^[A-Z][A-Z0-9_]{0,99}$/.test(key)&&typeof value==='string'&&value.startsWith(profile.uriScheme+'://'))examples.push({environment:key,protocolSource:{path:file,digest:sha(bytes)}});});}
 const candidates=[];const seen=new Set();
 for(const example of [...new Map(examples.map(item=>[item.environment,item])).values()]){let readers=[];try{readers=git(['grep','-l','-I','-F',example.environment,source.revision,'--',scope]).toString().trim().split('\n').map(line=>line.slice(source.revision.length+1)).filter(file=>files.includes(file)&&!/(?:^|\/)(?:__tests__|test|tests|vitest)(?:\/|$)|\.(?:test|spec)\./.test(file));}catch(error){if(error.status!==1)throw error;}
 if(readers.length>64)gaps.push({code:'RESOURCE_DISCOVERY_READER_LIMIT',message:'Configuration reader discovery exceeded64 source files.'});
 for(const file of readers.slice(0,64)){if(!file.startsWith(prefix))continue;const evidence={path:file,digest:sha(read(file))};const id='resource-'+assuranceDigest({revision:source.revision,entry,capability:profile.capability,environment:example.environment,source:evidence}).slice(7,31);if(seen.has(id))continue;
 const declaration={id,capability:profile.capability,environment:example.environment,source:evidence};try{admitModuleResources({source,resources:[declaration]});}catch{continue;}
 seen.add(id);candidates.push({...declaration,fidelity:profile.fidelity,protocolSource:example.protocolSource,scope:'entry-package',provisional:true,reason:'Committed protocol example and configuration read in the entry package; review and exact runtime verification required. Import reachability is not established.',sourceRefs:[file,example.protocolSource.path]});}}
 candidates.sort((a,b)=>a.id.localeCompare(b.id));if(!candidates.length)gaps.push({code:'RESOURCE_DISCOVERY_UNRESOLVED',message:'No supported source-grounded resource hypothesis found; this is not proof of no dependencies.'});
 const body={kind:'WorldsModuleResourceCandidates',version:1,repositoryId:source.repositoryId,revision:source.revision,entrypointPath:entry,discoveryVersion:'1',candidates:candidates.slice(0,32),gaps};if(candidates.length>32)gaps.push({code:'RESOURCE_DISCOVERY_CANDIDATE_LIMIT',message:'Candidate limit32 reached.'});return validateModuleResourceCandidates({...body,digest:resourceDigest(body)},{repositoryId:source.repositoryId,revision:source.revision,entrypointPath:entry});
}

const cache=new Map(),flights=new Map();let cacheBytes=0,active=0;
async function discoverUnshared(source,input){
 const key=assuranceDigest({source,input});const cached=cache.get(key);if(cached){cache.delete(key);cache.set(key,cached);return JSON.parse(cached);}
 if(active>=2)throw Object.assign(Error('Module resource discovery capacity is busy'),{code:'CONFLICT'});active++;
 const result=await new Promise((resolve,reject)=>{const worker=new Worker(new URL(import.meta.url),{workerData:{kind:'module-resource-discovery',source,input},execArgv:process.execArgv.filter(arg=>!arg.startsWith('--input-type')),resourceLimits:{maxOldGenerationSizeMb:256}});const timer=setTimeout(()=>{void worker.terminate();reject(Error('Bounded module resource discovery timed out'));},30000);worker.once('message',message=>{clearTimeout(timer);if(message.error)reject(Error(message.error));else resolve(message.result);});worker.once('error',error=>{clearTimeout(timer);reject(error)});worker.once('exit',code=>{clearTimeout(timer);reject(Error('Module resource discovery worker exited before returning a result: '+code));});}).finally(()=>{active--;});
 const serialized=JSON.stringify(result),bytes=Buffer.byteLength(serialized);if(bytes<=4*1024*1024){if(cache.has(key)){cacheBytes-=Buffer.byteLength(cache.get(key));cache.delete(key);}while(cache.size>=8||cacheBytes+bytes>4*1024*1024){const oldest=cache.keys().next().value;cacheBytes-=Buffer.byteLength(cache.get(oldest));cache.delete(oldest);}cache.set(key,serialized);cacheBytes+=bytes;}return result;
}
if(!isMainThread&&workerData?.kind==='module-resource-discovery')discoverSource(workerData.source,workerData.input).then(result=>parentPort.postMessage({result}),error=>parentPort.postMessage({error:error.message}));

/** Identical callers share one bounded worker; distinct excess requests retry explicitly. */
export async function discoverModuleResources(source,input){
 const key=assuranceDigest({source,input});
 let flight=flights.get(key);
 if(!flight){flight=discoverUnshared(source,input).then(result=>JSON.stringify(result)).finally(()=>{if(flights.get(key)===flight)flights.delete(key);});flights.set(key,flight);}
 return JSON.parse(await flight);
}
