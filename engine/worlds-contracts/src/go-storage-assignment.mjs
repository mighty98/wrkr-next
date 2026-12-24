// Source-linked writes describe value dependencies after operand evaluation.
// They do not certify alias uniqueness, race freedom or successful stores.
const fail=()=>{throw Error('Invalid Go storage assignment witness');};
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const hash=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/u.test(x);
function range(x){if(!exact(x,['startOffset','endOffset','startLine','endLine','startColumn','endColumn'])||!Object.values(x).every(integer)||x.endOffset<=x.startOffset||x.startLine<1||x.endLine<x.startLine||x.startColumn<1||x.endColumn<1||x.startLine===x.endLine&&x.endColumn-x.startColumn!==x.endOffset-x.startOffset)fail();}
const sameRange=(a,b)=>a.startOffset===b.startOffset&&a.endOffset===b.endOffset&&a.startLine===b.startLine&&a.endLine===b.endLine&&a.startColumn===b.startColumn&&a.endColumn===b.endColumn;
export function validateGoStorageAssignments(value,summary,types){
 if(!exact(value,['version','writes'])||value.version!==1||!Array.isArray(value.writes)||value.writes.length>256||summary?.evaluationVersion!==5||summary.controlFlow?.version!==1||!Array.isArray(types))fail();
 const inventory=new Map(types.map(row=>[row.id,row.type]));let end=summary.startOffset;
 for(const write of value.writes){
  if(!exact(write,['source','lhs','rhs','addressNode','valueNode','targetTypeKey','valueTypeKey','conversion','guard','phase'])||!integer(write.addressNode)||!integer(write.valueNode)||!integer(write.guard)||!hash(write.targetTypeKey)||!hash(write.valueTypeKey)||!['identity','nil'].includes(write.conversion)||write.phase!=='after-operands')fail();
  for(const key of ['source','lhs','rhs'])range(write[key]);
  if(write.source.startOffset<end||write.source.endOffset>summary.endOffset||write.lhs.startOffset<write.source.startOffset||write.lhs.endOffset>write.rhs.startOffset||write.rhs.endOffset>write.source.endOffset)fail();end=write.source.endOffset;
  const address=summary.nodes[write.addressNode],valueNode=summary.nodes[write.valueNode],target=inventory.get(write.targetTypeKey);
  if(!address||address.kind!=='operation'||address.operation!=='address'||!address.addressTarget||address.addressTarget.targetTypeKey!==write.targetTypeKey||address.addressTarget.steps.some(step=>step.kind==='element')||!valueNode||valueNode.typeKey!==write.valueTypeKey||!target||!inventory.has(write.valueTypeKey)||!sameRange(address.source,write.lhs)||!sameRange(valueNode.source,write.rhs)||!summary.controlFlow.guards[write.guard])fail();
  if(![write.addressNode,write.valueNode].every(node=>summary.roots.some(root=>root.node===node&&root.guard?.flow===write.guard)))fail();
  if(write.conversion==='identity'&&write.targetTypeKey!==write.valueTypeKey)fail();
  if(write.conversion==='nil'&&(valueNode.kind!=='constant'||valueNode.constantKind!=='nil'||!['pointer','slice','map','channel','signature','interface'].includes(target.kind)))fail();
 }
 return value;
}
