import {canonicalAssuranceJson} from './assurance-json.mjs';
const wireLimit=16*1024*1024,expandedLimit=128*1024*1024,referenceLimit=Math.floor(wireLimit/2);
const fail=()=>{throw Error('Invalid lossless Go source trace frame table');};
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const integer=(value,min=0)=>Number.isSafeInteger(value)&&value>=min;
const text=(value,max=wireLimit)=>typeof value==='string'&&value.length>0&&value.length<=max;
function frameKey(frame){
 if(!frame||!['repository','external','unresolved'].includes(frame.scope)||!exact(frame,['scope','path','line','raw',...(frame.function!==undefined?['function']:[]),...(frame.scope!=='external'?['mapping']:[])]))fail();
 if(!text(frame.path,4096)||!integer(frame.line,frame.scope==='repository'?1:0)||(frame.function!==undefined&&!text(frame.function))||!exact(frame.raw,['function','path','line'])||!text(frame.raw.function,4096)||!text(frame.raw.path,4096)||!integer(frame.raw.line))fail();
 if(frame.scope==='repository'&&(!exact(frame.mapping,['status','sourceDigest'])||!['unique','entry-token'].includes(frame.mapping.status)||!/^sha256:[a-f0-9]{64}$/.test(frame.mapping.sourceDigest??'')))fail();
 if(frame.scope==='unresolved'&&(!exact(frame.mapping,['status'])||!['ambiguous','unmapped'].includes(frame.mapping.status)))fail();
 return canonicalAssuranceJson(frame);
}
function mapStacks(value,map){
 if(!value||typeof value!=='object'||Array.isArray(value)||!Array.isArray(value.observedStacks))fail();
 const stack=row=>{if(!row||typeof row!=='object'||Array.isArray(row))fail();return {...row,frames:map(row.frames)};};
 const result={...value,observedStacks:value.observedStacks.map(stack)};
 if(value.spawnedWork!==undefined){
  if(!value.spawnedWork||typeof value.spawnedWork!=='object'||Array.isArray(value.spawnedWork)||!Array.isArray(value.spawnedWork.tasks))fail();
  result.spawnedWork={...value.spawnedWork,tasks:value.spawnedWork.tasks.map(task=>{
   if(!task||typeof task!=='object'||Array.isArray(task)||!task.created||typeof task.created!=='object'||Array.isArray(task.created)||!Array.isArray(task.observedStacks))fail();
   return {...task,observedStacks:task.observedStacks.map(stack),created:{...task.created,stack:map(task.created.stack),entryStack:map(task.created.entryStack)}};
  })};
 }
 return result;
}
/** Preserve the full V2 trace during collection. Only the final sealed wire is
 * factored; every frame field, occurrence, stack boundary and order survives. */
export function encodeGoSourceTraceFrames(value){
 if(value?.version!==2){if(value?.frameTable!==undefined)fail();return value;}
 if(value.frameTable!==undefined)fail();
 const frames=[],keys=new Map();let references=0,expanded=0,tableBytes=0;
 const result=mapStacks(value,stack=>{
  if(!Array.isArray(stack)||stack.length>256||(references+=stack.length)>referenceLimit)fail();
  return stack.map(frame=>{const key=frameKey(frame),bytes=Buffer.byteLength(key);expanded+=bytes;if(expanded>expandedLimit)fail();let id=keys.get(key);if(id===undefined){id=frames.length;keys.set(key,id);frames.push(frame);tableBytes+=bytes+1;if(tableBytes>wireLimit)fail();}return id;});
 });
 result.version=3;result.frameTable={kind:'GoSourceTraceFrameTable',version:1,frames};
 const encodedBytes=Buffer.byteLength(canonicalAssuranceJson(result));
 if(encodedBytes>wireLimit)fail();
 return encodedBytes<Buffer.byteLength(canonicalAssuranceJson(value))?result:value;
}
/** Reconstruct a typed/source-validation view without changing the signed
 * object. Each occurrence references its exact already validated table object. */
export function decodeGoSourceTraceFrames(value){
 if(value?.version!==3){if(value?.frameTable!==undefined)fail();return value;}
 const table=value.frameTable;
 if(!exact(table,['kind','version','frames'])||table.kind!=='GoSourceTraceFrameTable'||table.version!==1||!Array.isArray(table.frames)||table.frames.length>referenceLimit)fail();
 const unique=new Set(),lengths=[];let tableBytes=0;
 for(const frame of table.frames){const key=frameKey(frame);if(unique.has(key))fail();unique.add(key);const bytes=Buffer.byteLength(key);lengths.push(bytes);tableBytes+=bytes+1;if(tableBytes>wireLimit)fail();}
 let references=0,expanded=0,nextFirst=0;const used=new Set();
 const result=mapStacks(value,stack=>{
  if(!Array.isArray(stack)||stack.length>256||(references+=stack.length)>referenceLimit)fail();
  for(const id of stack){if(!integer(id)||id>=table.frames.length)fail();expanded+=lengths[id];if(expanded>expandedLimit)fail();if(!used.has(id)){if(id!==nextFirst++)fail();used.add(id);}}
  return stack.map(id=>table.frames[id]);
 });
 if(used.size!==table.frames.length||Buffer.byteLength(canonicalAssuranceJson(value))>wireLimit)fail();
 result.version=2;delete result.frameTable;return result;
}
