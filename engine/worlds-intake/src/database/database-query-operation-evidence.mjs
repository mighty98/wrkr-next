import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const sha=value=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fileSha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const git=(repository,args)=>execFileSync('git',['-C',repository,...args],{encoding:'utf8',maxBuffer:32*1024*1024});
const line=(source,index)=>source.slice(0,index).split(/\r?\n/).length;
function files(repository,commit,prefix){return git(repository,['ls-tree','-r','--name-only',commit]).split(/\r?\n/).filter(file=>file.startsWith(prefix)&&/\.(?:[cm]?[jt]sx?)$/i.test(file)&&!/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file)).sort().slice(0,512);}
function refusal(discovery,state,code,message,evidence=[]){const body={kind:'DatabaseQueryOperationEvidencePlan',version:1,status:'discovery-required',source:discovery.source,discoveryDigest:discovery.capsule.discoveryDigest,state:{id:state.id,domain:state.domain,kind:state.kind},refusal:{code,message,evidence}};return Object.freeze({...body,digest:sha(body)});}
function functionEnd(source,start){let depth=0,quote=null,escaped=false;for(let index=start;index<source.length;index++){const c=source[index];if(quote){if(escaped){escaped=false;continue;}if(c==='\\'){escaped=true;continue;}if(c===quote)quote=null;continue;}if(c==='"'||c==="'"||c==='`'){quote=c;continue;}if(c==='{')depth++;else if(c==='}'&&--depth===0)return index+1;}return null;}
function operations(source,file){
  // Require an actual runtime Kysely SQL import and an exported function body.
  // The adapter intentionally does not infer generated ZenStack CRUD or ORM
  // method behavior; it certifies only raw, literal SQL templates ending in a
  // direct `execute` call on an explicit query-builder expression.
  if(!/import\s+\{[^}]*\bsql\b[^}]*\}\s+from\s+["']kysely["']/m.test(source))return [];
  const found=[], head=/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)[^\{]{0,120}\{/g;
  for(const match of source.matchAll(head)){const end=functionEnd(source,match.index+match[0].length-1);if(!end)continue;const body=source.slice(match.index,end), execute=/\bsql(?:\s*<[^`]{0,400}>)?\s*`([\s\S]{0,65536}?)`\s*\.execute\s*\(\s*([A-Za-z_$][\w$]*(?:\.\$qb(?:Raw)?)?)\s*\)/g;
    for(const query of body.matchAll(execute)){const index=match.index+query.index, template=query[1], endIndex=index+query[0].length, digest=fileSha(source);found.push({id:`kysely:${file}:${match[1]}:${line(source,index)}`,function:{name:match[1],path:file,digest,range:{startLine:line(source,match.index),endLine:line(source,end-1)}},query:{dialect:'kysely-sql-template',templateDigest:fileSha(template),parameterized:template.includes('${'),executeArgument:query[2],range:{startLine:line(source,index),endLine:line(source,endIndex-1)}}});}
  }return found;
}
/** Source adapter for explicit exported Kysely raw-SQL operations. It binds the
 * exported function body and its literal query source range, but does not
 * claim a route reaches that export or that ORM abstractions equal SQL. */
export function compileDatabaseQueryOperationEvidencePlan({repository,commit,discovery,stateId}={}){
  if(typeof repository!=='string'||!path.isAbsolute(repository)||typeof commit!=='string'||!/^[a-f0-9]{40,64}$/i.test(commit)||!discovery||discovery.kind!=='RepositoryDiscovery'||discovery.status!=='proposed'||discovery.source?.commit!==commit||typeof stateId!=='string'||!stateId)throw new Error('Pinned repository discovery and database state id required');if(git(repository,['rev-parse',`${commit}^{commit}`]).trim()!==commit)throw new Error('Pinned database query commit mismatch');
  const state=discovery.stateCandidates?.find(item=>item?.id===stateId);if(!state||state.kind!=='application-data-client')throw new Error('Application database state candidate required');const evidence=state.evidence?.find(item=>typeof item?.path==='string');if(!evidence)return refusal(discovery,state,'DATABASE_STATE_SOURCE_UNAVAILABLE','Database state candidate has no source coordinate.');const directory=path.posix.dirname(evidence.path),prefix=directory==='.'?'src/':`${directory}/src/`, records=[];
  for(const file of files(repository,commit,prefix)){let source;try{source=git(repository,['show',`${commit}:${file}`]);}catch{continue;}if(Buffer.byteLength(source)>1024*1024)continue;records.push(...operations(source,file));}
  if(!records.length)return refusal(discovery,state,'DATABASE_LITERAL_EXPORTED_QUERY_UNPROVEN','No exported function with a literal Kysely SQL template and direct query-builder execute call was proven from the pinned local source.',[{path:evidence.path,...(evidence.digest?{digest:evidence.digest}:{})},{adapter:'kysely-literal-exported-query-v1'}]);const ordered=records.sort((a,b)=>a.id.localeCompare(b.id)),collector={kind:'owned-database-query-operation-transcript',adapter:'kysely-literal-exported-query-v1',stateId:state.id,operations:ordered,capture:'raw',requirements:['owned-state-handle','restoration-verified','selected-operation-observed','cleanup-verified']},body={kind:'DatabaseQueryOperationEvidencePlan',version:1,status:'observation-required',source:discovery.source,discoveryDigest:discovery.capsule.discoveryDigest,state:{id:state.id,domain:state.domain,kind:state.kind},collector};return Object.freeze({...body,digest:sha(body)});
}
