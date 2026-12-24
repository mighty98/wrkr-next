// Typed collection edges express possible element provenance, never execution,
// cardinality, ordering, bounds safety, or exhaustive alias information.
const fail=()=>{throw Error('Invalid Go slice value provenance');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const num=v=>Number.isSafeInteger(v)&&v>=0;
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
const range=r=>{if(!exact(r,['startOffset','endOffset','startLine','endLine','startColumn','endColumn'])||!Object.values(r).every(num)||r.endOffset<=r.startOffset||r.startLine<1||r.endLine<r.startLine||r.startColumn<1||r.endColumn<1)fail();};
export function validateGoSliceValues(value,summary,types,owner){
 if(!exact(value,['version','appends','reads','bindings',...(value?.version===2?['ranges']:[])])||![1,2].includes(value.version)||summary?.evaluationVersion!==5||!Array.isArray(types)||!Array.isArray(summary.nodes))fail();
 const table=new Map(types.map(x=>[x.id,x.type]));
 for(const k of ['appends','reads','bindings',...(value.version===2?['ranges']:[])])if(!Array.isArray(value[k])||value[k].length>256)fail();
 const node=i=>{if(!num(i)||!summary.nodes[i]||summary.nodes[i].id!==i)fail();return summary.nodes[i];};
 const slice=(key,element)=>{const t=table.get(key);if(!hash(key)||t?.kind!=='slice'||element!==undefined&&t.element!==element||!table.has(t.element))fail();return t;};
 const seen=new Set(),objects=new Map();
 for(const a of value.appends){
  if(!exact(a,['node','baseNode','elements','spread','sliceTypeKey','elementTypeKey'])||!Array.isArray(a.elements)||!a.elements.length||a.elements.length>256||typeof a.spread!=='boolean'||a.spread&&a.elements.length!==1)fail();
  const n=node(a.node),b=node(a.baseNode);slice(a.sliceTypeKey,a.elementTypeKey);
  if(n.kind!=='call-result'||n.dispatch!=='builtin'||n.typeKey!==a.sliceTypeKey||b.typeKey!==a.sliceTypeKey||n.arguments?.length!==a.elements.length+1||n.arguments[0]!==a.baseNode||seen.has('a'+a.node))fail();seen.add('a'+a.node);
  a.elements.forEach((id,i)=>{const e=node(id);if(n.arguments[i+1]!==id||e.typeKey!==(a.spread?a.sliceTypeKey:a.elementTypeKey))fail();});
 }
 for(const r of value.reads){
  if(!exact(r,['node','baseNode','indexNode','sliceTypeKey','elementTypeKey']))fail();const n=node(r.node),b=node(r.baseNode);const index=node(r.indexNode),indexType=table.get(index.typeKey);if(indexType?.kind!=='basic'||!/^((u?int)(8|16|32|64)?|uintptr|untyped int|untyped rune)$/.test(indexType.name))fail();slice(r.sliceTypeKey,r.elementTypeKey);
  if(n.kind!=='storage-read'||n.operation!=='index'||n.base!==r.baseNode||n.typeKey!==r.elementTypeKey||b.typeKey!==r.sliceTypeKey||!n.operands.some(o=>o.node===r.indexNode)||seen.has('r'+r.node))fail();seen.add('r'+r.node);
 }
 for(const b of value.bindings){
  if(!exact(b,['objectId','declaration','source','lhs','rhs','valueNode','sliceTypeKey','execution'])||typeof b.objectId!=='string'||b.objectId.length>4096||b.execution!=='conditional-unordered'||!exact(b.declaration,['path','fileDigest','source'])||!hash(b.declaration.fileDigest)||typeof b.declaration.path!=='string')fail();
  for(const r of [b.source,b.lhs,b.rhs,b.declaration.source])range(r);slice(b.sliceTypeKey);const n=node(b.valueNode);
  if(n.typeKey!==b.sliceTypeKey||n.source.startOffset!==b.rhs.startOffset||n.source.endOffset!==b.rhs.endOffset||b.lhs.startOffset<b.source.startOffset||b.rhs.endOffset>b.source.endOffset||b.declaration.source.startOffset>b.lhs.startOffset||owner&&(!b.objectId.startsWith(owner.split('#')[0]+'#object:'))||seen.has('b'+b.source.startOffset))fail();seen.add('b'+b.source.startOffset);const identity=JSON.stringify([b.declaration.path,b.declaration.fileDigest,b.declaration.source,b.sliceTypeKey]);if(objects.has(b.objectId)&&objects.get(b.objectId)!==identity)fail();objects.set(b.objectId,identity);
 }
 for(const r of value.ranges??[]){
  if(!exact(r,['source','body','value','objectId','declaration','collectionNode','sliceTypeKey','elementTypeKey','execution'])||r.execution!=='zero-or-more-unordered'||typeof r.objectId!=='string'||r.objectId.length>4096||!exact(r.declaration,['path','fileDigest','source'])||typeof r.declaration.path!=='string'||!hash(r.declaration.fileDigest))fail();
  for(const x of [r.source,r.body,r.value,r.declaration.source])range(x);slice(r.sliceTypeKey,r.elementTypeKey);const n=node(r.collectionNode);
  if(n.typeKey!==r.sliceTypeKey||r.source.startOffset>=r.value.startOffset||r.value.endOffset>n.source.startOffset||n.source.endOffset>=r.body.startOffset||r.body.endOffset!==r.source.endOffset||r.declaration.source.startOffset!==r.value.startOffset||r.declaration.source.endOffset!==r.value.endOffset||r.objectId!==`${owner?.split('#')[0]}#object:${r.declaration.path}:${r.value.startOffset}`||seen.has('range'+r.source.startOffset)||seen.has('range-object'+r.objectId)||!summary.nodes.some(v=>v.kind==='unknown'&&v.source.startOffset===r.source.startOffset&&v.source.endOffset===r.source.endOffset&&v.unknowns.includes('evaluation-statement-unsupported')&&v.operands.some(o=>o.node===r.collectionNode&&o.evaluation==='conditional')))fail();
  seen.add('range'+r.source.startOffset);seen.add('range-object'+r.objectId);
 }

 return value;
}
