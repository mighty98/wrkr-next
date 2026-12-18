import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const sha=value=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fileSha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const id=value=>typeof value==='string'&&value.length>0&&value.length<=256;
function git(repository,args){return execFileSync('git',['-C',repository,...args],{encoding:'utf8',maxBuffer:16*1024*1024});}
function refusal(discovery,state,code,message,evidence=[]){const body={kind:'DatabaseStateRestorationEvidencePlan',version:1,status:'discovery-required',source:discovery.source,discoveryDigest:discovery.capsule.discoveryDigest,state:{id:state.id,domain:state.domain,kind:state.kind},refusal:{code,message,evidence}};return Object.freeze({...body,digest:sha(body)});}
function candidateFiles(repository,commit,directory){return git(repository,['ls-tree','-r','--name-only',commit]).split(/\r?\n/).filter(file=>file.startsWith(directory)&&/\.(?:[cm]?[jt]sx?)$/i.test(file)&&!/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file)).sort().slice(0,512);}
function literalPoolSites(source,file){
  // A type-only import does not make a process a DB client. Require a runtime
  // Pool import, then a local pool construction, then an explicit operation.
  if(!/import\s+\{[^}]*\bPool\b[^}]*\}\s+from\s+["']pg["']/m.test(source)||/import\s+type\s+\{[^}]*\bPool\b/m.test(source))return [];
  const variables=new Set([...source.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Pool\s*\(/g)].map(match=>match[1]));const sites=[];
  for(const variable of variables)for(const match of source.matchAll(new RegExp(`\\b${variable.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\.(query|connect|end)\\s*\\(`,'g'))){const before=source.slice(0,match.index),line=before.split(/\r?\n/).length,digest=fileSha(source);sites.push({path:file,digest,line,variable,operation:match[1],chain:[{path:file,digest,line:source.slice(0,source.indexOf(`new Pool`)).split(/\r?\n/).length,symbol:variable,role:'pool-construction'},{path:file,digest,line,symbol:variable,role:`client-${match[1]}`} ]});}
  return sites;
}
function resolveLocalImport(from,specifier,files){
  if(!specifier.startsWith('.'))return null;const base=path.posix.normalize(path.posix.join(path.posix.dirname(from),specifier));
  for(const candidate of [base,`${base}.ts`,`${base}.tsx`,`${base}.js`,`${base}.mjs`,`${base}/index.ts`,`${base}/index.js`])if(files.has(candidate))return candidate;
  return null;
}
function importedPoolSites(records){
  const files=new Set(records.keys()), exported=[];
  for(const [file,source] of records){
    if(!/import\s+\{[^}]*\bPool\b[^}]*\}\s+from\s+["']pg["']/m.test(source)||/import\s+type\s+\{[^}]*\bPool\b/m.test(source))continue;
    for(const match of source.matchAll(/export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Pool\s*\(/g))exported.push({file,source,variable:match[1],line:source.slice(0,match.index).split(/\r?\n/).length});
  }
  const sites=[];
  for(const origin of exported)for(const [file,source] of records){
    for(const imported of source.matchAll(/import\s+\{\s*([^}]+)\s*\}\s+from\s+["']([^"']+)["']/g)){
      const importedName=imported[1].split(',').map(value=>value.trim().split(/\s+as\s+/i)[0]).find(value=>value===origin.variable);if(!importedName||resolveLocalImport(file,imported[2],files)!==origin.file)continue;
      const importLine=source.slice(0,imported.index).split(/\r?\n/).length,local=origin.variable;
      for(const operation of source.matchAll(new RegExp(`\\b${local.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\.(query|connect|end)\\s*\\(`,'g'))){const line=source.slice(0,operation.index).split(/\r?\n/).length;sites.push({path:file,digest:fileSha(source),line,variable:local,operation:operation[1],chain:[{path:origin.file,digest:fileSha(origin.source),line:origin.line,symbol:origin.variable,role:'exported-pool-construction'},{path:file,digest:fileSha(source),line:importLine,symbol:local,role:'local-import'},{path:file,digest:fileSha(source),line,symbol:local,role:`client-${operation[1]}`} ]});}
    }
  }
  return sites;
}
/** Derive the minimum host-owned restoration collector requirements from a
 * pinned source tree. It never converts a package import into a DB protocol or
 * a restored database; only a literal local client operation can schedule the
 * later raw observation. */
export function compileDatabaseStateRestorationEvidencePlan({repository,commit,discovery,stateId}={}){
  if(typeof repository!=='string'||!path.isAbsolute(repository)||typeof commit!=='string'||!/^[a-f0-9]{40,64}$/i.test(commit)||!discovery||discovery.kind!=='RepositoryDiscovery'||discovery.status!=='proposed'||discovery.source?.commit!==commit||!id(stateId))throw new Error('Pinned repository discovery and database state id required');
  const resolved=git(repository,['rev-parse',`${commit}^{commit}`]).trim();if(resolved!==commit)throw new Error('Pinned database evidence commit mismatch');
  const state=discovery.stateCandidates?.find(item=>item?.id===stateId);if(!state||state.kind!=='application-data-client'||typeof state.domain!=='string')throw new Error('Application database state candidate required');
  const packageEvidence=state.evidence?.find(item=>typeof item?.path==='string');if(!packageEvidence)return refusal(discovery,state,'DATABASE_STATE_SOURCE_UNAVAILABLE','Database state candidate has no source coordinate.');
  const directory=path.posix.dirname(packageEvidence.path);const sourcePrefix=directory==='.'?'src/':`${directory}/src/`;const files=candidateFiles(repository,commit,sourcePrefix),records=new Map(),sites=[];
  for(const file of files){let source;try{source=git(repository,['show',`${commit}:${file}`]);}catch{continue;}if(Buffer.byteLength(source)>1024*1024)continue;records.set(file,source);sites.push(...literalPoolSites(source,file));}
  sites.push(...importedPoolSites(records));
  if(!sites.length)return refusal(discovery,state,'DATABASE_CLIENT_OPERATION_CHAIN_UNPROVEN','Package/declaration evidence and local imports do not prove a literal database client operation chain.',[{path:packageEvidence.path, ...(packageEvidence.digest?{digest:packageEvidence.digest}:{})},{scannedSourceFiles:records.size,excluded:'test-and-spec-source'}]);
  const ordered=sites.sort((a,b)=>`${a.path}:${a.line}:${a.variable}:${a.operation}`.localeCompare(`${b.path}:${b.line}:${b.variable}:${b.operation}`));const collector={kind:'owned-database-restoration-transcript',stateId:state.id,sourceOperations:ordered,capture:'raw',requirements:['owned-state-handle','restoration-verified','operation-observed','cleanup-verified']};const body={kind:'DatabaseStateRestorationEvidencePlan',version:1,status:'observation-required',source:discovery.source,discoveryDigest:discovery.capsule.discoveryDigest,state:{id:state.id,domain:state.domain,kind:state.kind},collector};return Object.freeze({...body,digest:sha(body)});
}
