// A callable value may retain its identity across a compiler-checked implicit
// return assignment. This is not evidence of invocation or exhaustive dispatch.
import {canonicalAssuranceJson} from './assurance-json.mjs';
const fail=()=>{throw Error('Invalid Go callable return assignment');};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer=v=>Number.isSafeInteger(v)&&v>=0,hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
const text=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=4096&&!/[\0\r\n]/.test(v);
const path=v=>text(v)&&!v.startsWith('/')&&!v.includes('\\')&&v.split('/').every(p=>p&&p!=='.'&&p!=='..');
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
function range(v){if(!exact(v,['startOffset','endOffset','startLine','endLine','startColumn','endColumn'])||!Object.values(v).every(integer)||v.endOffset<=v.startOffset||v.startLine<1||v.endLine<v.startLine||v.startColumn<1||v.endColumn<1||v.startLine===v.endLine&&v.endColumn-v.startColumn!==v.endOffset-v.startOffset)fail();}
export function validateGoCallableReturns(value,summary,types,inventory,repositoryContext){
 if(!exact(value,['version','slots'])||value.version!==1||!Array.isArray(value.slots)||value.slots.length>256||summary?.evaluationVersion!==5||summary.controlFlow?.version!==1||!Array.isArray(types))fail();
 const table=new Map(types.map(row=>[row.id,row.type])),seen=new Set();if(table.size!==types.length)fail();
 for(const slot of value.slots){
  if(!exact(slot,['source','resultIndex','valueNode','valueTypeKey','resultTypeKey','signatureTypeKey','assignment',...(slot.named===undefined?[]:['named'])])||!integer(slot.resultIndex)||!integer(slot.valueNode)||!['valueTypeKey','resultTypeKey','signatureTypeKey'].every(k=>hash(slot[k]))||!['identity','assignable'].includes(slot.assignment))fail();range(slot.source);
  const key=slot.source.startOffset+':'+slot.source.endOffset+':'+slot.resultIndex;if(seen.has(key))fail();seen.add(key);
  const returns=summary.controlFlow.returns.filter(r=>same(r.source,slot.source));if(returns.length!==1||returns[0].results[slot.resultIndex]!==slot.valueNode||summary.signatureTypeKeys?.results[slot.resultIndex]!==slot.resultTypeKey)fail();
  const node=summary.nodes[slot.valueNode],source=table.get(slot.valueTypeKey),target=table.get(slot.resultTypeKey),signature=table.get(slot.signatureTypeKey);
  if(!node||node.typeKey!==slot.valueTypeKey||source?.kind!=='signature'||signature?.kind!=='signature'||slot.signatureTypeKey!==slot.valueTypeKey||node.source.startOffset<slot.source.startOffset||node.source.endOffset>slot.source.endOffset||!target)fail();
  if(slot.assignment==='identity'){if(slot.valueTypeKey!==slot.resultTypeKey||slot.named!==undefined)fail();continue;}
  const proof=slot.named;if(slot.valueTypeKey===slot.resultTypeKey||target.kind!=='named'||target.declaration!==null||target.arguments.length||target.captures.length||!exact(proof,['typeKey','package','packageSourceDigest','path','fileDigest','source'])||proof.typeKey!==slot.resultTypeKey||proof.package!==target.package||!path(proof.package)||!path(proof.path)||!hash(proof.packageSourceDigest)||!hash(proof.fileDigest))fail();range(proof.source);
  if(inventory){const matches=inventory.packages?.filter(p=>p.importPath===proof.package);if(!Array.isArray(matches))fail();if(matches.length){if(matches.length!==1||matches[0].sourceDigest!==proof.packageSourceDigest||matches[0].files?.filter(f=>f.kind==='go'&&f.path===proof.path&&f.digest===proof.fileDigest).length!==1)fail();}else{const digests=new Set((repositoryContext?.repositoryEffects?.functions??[]).filter(r=>r.package===proof.package).map(r=>r.packageSourceDigest));if(digests.size!==1||!digests.has(proof.packageSourceDigest)||repositoryContext?.sourceDigests?.[proof.path]!==proof.fileDigest)fail();}}
 }
 return value;
}
