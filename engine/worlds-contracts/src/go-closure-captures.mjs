// Capture inventory validation; completeness here never certifies invocation effects.
const fail=()=>{throw Error('Invalid Go closure capture inventory');};
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const text=x=>typeof x==='string'&&x.length>0&&Buffer.byteLength(x)<=4096;
const hash=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/u.test(x);
const path=x=>text(x)&&!x.startsWith('/')&&!/[\\\0\r\n]/u.test(x)&&x.split('/').every(p=>p&&p!=='.'&&p!=='..');
function range(x){if(!exact(x,['startOffset','endOffset','startLine','endLine','startColumn','endColumn'])||!Object.values(x).every(integer)||x.endOffset<=x.startOffset||x.startLine<1||x.endLine<x.startLine||x.startColumn<1||x.endColumn<1||x.startLine===x.endLine&&x.endColumn-x.startColumn!==x.endOffset-x.startOffset)fail();}
export function validateGoClosureCaptures(value,context){
 if(!exact(value,['version','captures','complete','unknowns',...(value?.literalId===undefined?[]:['literalId'])])||value.version!==1||!Array.isArray(value.captures)||value.captures.length>64||!Array.isArray(value.unknowns)||value.unknowns.length>256||value.unknowns.some(x=>!text(x))||value.complete!==(value.unknowns.length===0))fail();
 if(value.literalId!==undefined&&!hash(value.literalId))fail();
 if(!context||!text(context.owner))fail();range(context.source);
 const types=context.types===undefined?undefined:new Set(context.types.map(row=>row.id));let previous='',uses=0;const allUses=[];
 for(const capture of value.captures){
  if(!exact(capture,['object','declaration','typeKey','storage','uses'])||!hash(capture.typeKey)||types&&!types.has(capture.typeKey)||!['value-only','reference-bearing','unknown'].includes(capture.storage))fail();
  const o=capture.object,keys=o?.kind==='package'?['kind','id']:o?.kind==='local'?['kind','id','owner']:o?.kind==='formal'?['kind','id','owner','formalKind',...(o.index===undefined?[]:['index'])]:[];
  if(!keys.length||!exact(o,keys)||!text(o.id)||previous&&Buffer.compare(Buffer.from(previous),Buffer.from(o.id))>=0||o.kind!=='package'&&o.owner!==context.owner)fail();previous=o.id;
  if(o.kind==='formal'&&(!['argument','receiver'].includes(o.formalKind)||o.formalKind==='argument'&&(!integer(o.index)||o.index>=64)||o.formalKind==='receiver'&&o.index!==undefined))fail();
  const d=capture.declaration;if(!exact(d,['path','fileDigest','source'])||!path(d.path)||!hash(d.fileDigest))fail();range(d.source);
  if(!Array.isArray(capture.uses)||capture.uses.length<1||(uses+=capture.uses.length)>256)fail();let end=context.source.startOffset;
  for(const use of capture.uses){range(use);if(use.startOffset<end||use.endOffset>context.source.endOffset)fail();end=use.endOffset;allUses.push(use);}
 }
 allUses.sort((a,b)=>a.startOffset-b.startOffset);for(let i=1;i<allUses.length;i++)if(allUses[i].startOffset<allUses[i-1].endOffset)fail();
 return value;
}
