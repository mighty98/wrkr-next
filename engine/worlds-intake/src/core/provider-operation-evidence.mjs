import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const digest=value=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fileDigest=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const git=(repository,args)=>execFileSync('git',['-C',repository,...args],{encoding:'utf8',maxBuffer:16*1024*1024});
const lineAt=(source,offset)=>source.slice(0,offset).split(/\r?\n/).length;
function refuse(discovery,boundary,code,message,evidence=[]){const body={kind:'ProviderOperationEvidencePlan',version:1,status:'discovery-required',source:discovery.source,discoveryDigest:discovery.capsule.discoveryDigest,boundary:{id:boundary.id,target:boundary.target,kind:boundary.kind},refusal:{code,message,evidence}};return Object.freeze({...body,digest:digest(body)});}
function literalOperations(source){
  const operations=[];
  const direct=/(?:\bfetch|\baxios\.(get|post|put|patch|delete))\s*\(\s*['"](https:\/\/[^/'"\s]+)(\/[^'"?\s]*)?/g;
  for(const match of source.matchAll(direct)){const client=match[0].startsWith('fetch')?'fetch':'axios-direct',method=client==='fetch'?(new RegExp(`method\\s*:\\s*['"](GET|POST|PUT|PATCH|DELETE)['"]`,'i').exec(source.slice(match.index,match.index+360))?.[1]?.toUpperCase()??'GET'):match[1].toUpperCase();operations.push({client,method,origin:match[2],pathTemplate:match[3]||'/',line:lineAt(source,match.index)});}
  // Axios instances are a common local wrapper. Require both a literal base URL
  // and a literal call on the exact locally-created variable.
  const made=/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*axios\.create\s*\(\s*\{[\s\S]{0,240}?\bbaseURL\s*:\s*['"](https:\/\/[^/'"\s]+)['"][\s\S]{0,240}?\}\s*\)/g;
  for(const create of source.matchAll(made)){const name=create[1].replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),call=new RegExp(`\\b${name}\\.(get|post|put|patch|delete)\\s*\\(\\s*['"](\\/[^'"?\\s]*)?`,'g');const found=call.exec(source.slice(create.index+create[0].length));if(found)operations.push({client:'axios-instance',method:found[1].toUpperCase(),origin:create[2],pathTemplate:found[2]||'/',line:lineAt(source,create.index+create[0].length+found.index)});}
  return operations;
}
/** Compiles a contract-discovery obligation only for an exact, literal source
 * HTTP operation. It never guesses SDK internals, dynamic URLs, or provider
 * behavior; those remain discovery-required. */
export function compileProviderOperationEvidencePlan({repository,commit,discovery,boundaryId}={}){
  if(typeof repository!=='string'||!path.isAbsolute(repository)||typeof commit!=='string'||!/^[a-f0-9]{40,64}$/i.test(commit)||!discovery||discovery.kind!=='RepositoryDiscovery'||discovery.status!=='proposed'||discovery.source?.commit!==commit||typeof boundaryId!=='string'||!boundaryId)throw new Error('Pinned repository discovery and boundary id required');
  if(git(repository,['rev-parse',`${commit}^{commit}`]).trim()!==commit)throw new Error('Pinned provider evidence commit mismatch');
  const boundary=discovery.boundaryCandidates?.find(item=>item?.id===boundaryId);if(!boundary)throw new Error('Discovered boundary required');
  const evidence=boundary.evidence?.find(item=>typeof item?.path==='string'&&typeof item?.digest==='string');
  if(boundary.semantics!=='static-literal-http-request'||!evidence?.origin||!evidence?.pathTemplate||!evidence?.method)return refuse(discovery,boundary,'PROVIDER_OPERATION_NOT_LITERAL','The selected boundary has no exact literal HTTP operation; contract discovery cannot be scheduled from imports, declarations, or dynamic source.',evidence?[{path:evidence.path,digest:evidence.digest}]:[]);
  let source;try{source=git(repository,['show',`${commit}:${evidence.path}`]);}catch{return refuse(discovery,boundary,'PROVIDER_OPERATION_SOURCE_UNAVAILABLE','The source blob named by the boundary is unavailable at the pinned commit.',[{path:evidence.path,digest:evidence.digest}]);}
  if(fileDigest(source)!==evidence.digest)return refuse(discovery,boundary,'PROVIDER_OPERATION_SOURCE_DIGEST_MISMATCH','The boundary evidence digest does not bind the pinned source blob.',[{path:evidence.path,expected:evidence.digest,actual:fileDigest(source)}]);
  const operation=literalOperations(source).find(item=>item.origin===evidence.origin&&item.pathTemplate===evidence.pathTemplate&&item.method===evidence.method);if(!operation)return refuse(discovery,boundary,'PROVIDER_OPERATION_SOURCE_UNPROVEN','The declared operation cannot be reproduced from the exact source blob without inferring wrapper behavior.',[{path:evidence.path,digest:evidence.digest,origin:evidence.origin,pathTemplate:evidence.pathTemplate,method:evidence.method}]);
  const collector={kind:'contract-bound-provider-operation-transcript',boundaryId:boundary.id,provider:boundary.target,operation:{...operation,source:{path:evidence.path,digest:evidence.digest,line:operation.line}},capture:'raw',requirements:['validated-provider-contract','contract-bound-simulator-handle','operation-observed','cleanup-verified']};
  const body={kind:'ProviderOperationEvidencePlan',version:1,status:'contract-discovery-required',source:discovery.source,discoveryDigest:discovery.capsule.discoveryDigest,boundary:{id:boundary.id,target:boundary.target,kind:boundary.kind},collector};return Object.freeze({...body,digest:digest(body)});
}
