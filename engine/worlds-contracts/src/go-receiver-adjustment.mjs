// Typed receiver projection metadata, not a synthetic source expression.
// Original struct-field/source and addressability checks belong to the consumer.
const fail=()=>{throw Error('Invalid Go receiver adjustment');};
const hash=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/u.test(x);
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const text=x=>typeof x==='string'&&x.length>0&&Buffer.byteLength(x)<=4096;
const path=x=>text(x)&&!x.startsWith('/')&&!/[\\\0\r\n]/u.test(x)&&x.split('/').every(p=>p&&p!=='.'&&p!=='..');
function range(x){if(!exact(x,['startOffset','endOffset','startLine','endLine','startColumn','endColumn'])||!Object.values(x).every(integer)||x.endOffset<=x.startOffset||x.startLine<1||x.endLine<x.startLine||x.startColumn<1||x.endColumn<1||x.startLine===x.endLine&&x.endColumn-x.startColumn!==x.endOffset-x.startOffset)fail();}
export function validateGoReceiverAdjustment(value,context){
 if(!exact(value,['kind','version','actualIndex','actualTypeKey','projectedTypeKey','receiverTypeKey','passing','steps','mayPanic'])||value.kind!=='GoReceiverAdjustment'||value.version!==1||value.actualIndex!==0||!['actualTypeKey','projectedTypeKey','receiverTypeKey'].every(k=>hash(value[k]))||!['value','implicit-address','implicit-deref'].includes(value.passing)||!Array.isArray(value.steps)||value.steps.length<1||value.steps.length>8||typeof value.mayPanic!=='boolean')fail();
 const types=context?.types===undefined?undefined:new Map(context.types.map(row=>[row.id,row.type]));
 if(types&&types.size!==context.types.length)fail();
 const type=id=>{if(types&&!types.has(id))fail();return types?.get(id);};
 for(const k of ['actualTypeKey','projectedTypeKey','receiverTypeKey'])type(value[k]);
 if(context?.actualTypeKey!==undefined&&context.actualTypeKey!==value.actualTypeKey||context?.receiverTypeKey!==undefined&&context.receiverTypeKey!==value.receiverTypeKey)fail();
 let current=value.actualTypeKey,mayPanic=value.passing==='implicit-deref',fields=0;
 for(const step of value.steps){
  if(!exact(step,step?.kind==='deref'?['kind','fromTypeKey','toTypeKey']:['kind','fromTypeKey','toTypeKey','index','name','embedded','declaration'])||!hash(step.fromTypeKey)||!hash(step.toTypeKey)||step.fromTypeKey!==current)fail();
  const from=type(step.fromTypeKey);type(step.toTypeKey);
  if(step.kind==='deref'){mayPanic=true;if(types&&(from?.kind!=='pointer'||from.element!==step.toTypeKey))fail();}
  else if(step.kind==='field'){
   fields++;if(!integer(step.index)||step.index>=512||!text(step.name)||step.embedded!==true||!exact(step.declaration,['package','path','fileDigest','source'])||!path(step.declaration.package)||!path(step.declaration.path)||!hash(step.declaration.fileDigest))fail();range(step.declaration.source);
   // Named types retain their declaration identity, not an expanded recursive
   // struct. Their selected fields must be checked against original source.
   if(types&&from?.kind!=='named'&&from?.kind!=='struct')fail();
   if(from?.kind==='struct'){const field=from.fields?.[step.index];if(!field||field.name!==step.name||field.type!==step.toTypeKey||field.embedded!==true)fail();}
  }else fail();current=step.toTypeKey;
 }
 if(!fields||current!==value.projectedTypeKey||value.mayPanic!==mayPanic)fail();
 if(value.passing==='value'&&current!==value.receiverTypeKey)fail();
 if(types&&value.passing==='implicit-address'){const receiver=type(value.receiverTypeKey);if(receiver?.kind!=='pointer'||receiver.element!==current)fail();}
 if(types&&value.passing==='implicit-deref'){const projected=type(current);if(projected?.kind!=='pointer'||projected.element!==value.receiverTypeKey)fail();}
 return value;
}
