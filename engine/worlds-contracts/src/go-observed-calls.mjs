/** Source-to-source stack paths observed in one instrumented request. External
 * frames remain explicit: a library callback is never relabelled a direct call.
 * This is additive evidence, not enumeration of all possible dispatch targets. */
export function deriveGoObservedCalls(symbols, calls, stacks) {
  const byPath=new Map(),byOwnerLine=new Map();
  for(const symbol of symbols){const list=byPath.get(symbol.path)??[];list.push(symbol);byPath.set(symbol.path,list);}
  for(const call of calls){const key=call.owner+'\0'+call.line,list=byOwnerLine.get(key)??[];list.push(call);byOwnerLine.set(key,list);}
  const locate=(frame,entryId)=>{
    if(frame.scope!=='repository')return null;
    if(entryId){const exact=(byPath.get(frame.path)??[]).filter(s=>s.entryId===entryId&&s.startLine<=frame.line&&s.endLine>=frame.line);return exact.length===1?exact[0]:null;}
    const candidates=(byPath.get(frame.path)??[]).filter(s=>s.startLine<=frame.line&&s.endLine>=frame.line).sort((a,b)=>(a.endLine-a.startLine)-(b.endLine-b.startLine));
    if(!candidates.length || candidates.length>1&&candidates[0].endLine-candidates[0].startLine===candidates[1].endLine-candidates[1].startLine)return null;
    return candidates[0];
  };
  const found=new Map();
  for(const [stackIndex,stack] of (stacks??[]).entries()){
    // An unresolved source frame is not an external callback bridge.
    if(stack.frames.some(frame=>frame.scope==='unresolved'))continue;
    for(let calleeFrame=0;calleeFrame<stack.frames.length-1;calleeFrame++){
      const callee=locate(stack.frames[calleeFrame],calleeFrame===0?stack.source?.entryId:undefined);if(!callee)continue;
      let callerFrame=calleeFrame+1;
      while(callerFrame<stack.frames.length&&stack.frames[callerFrame].scope!=='repository')callerFrame++;
      if(callerFrame===stack.frames.length)continue;
      const frame=stack.frames[callerFrame],caller=locate(frame);if(!caller)continue;
      const sites=byOwnerLine.get(caller.id+'\0'+frame.line)??[];if(!sites.length)continue;
      const value={owner:caller.id,target:callee.id,path:frame.path,line:frame.line,columns:[...new Set(sites.map(s=>s.column))].sort((a,b)=>a-b),stackIndex,calleeFrame,callerFrame,externalFrames:callerFrame-calleeFrame-1};
      const key=JSON.stringify(value);found.set(key,value);
    }
  }
  return [...found.values()];
}

const observedCallWireLimit=8*1024*1024;
// Even the shortest four-integer witness takes at least nine JSON bytes.
const observedCallCountLimit=Math.floor(observedCallWireLimit/9);
const observedHeaderKeys=['owner','target','path','line','columns','externalFrames'];
const observedRowKeys=[...observedHeaderKeys,'stackIndex','calleeFrame','callerFrame'];
const exactObservedKeys=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const observedInteger=(value,min=0)=>Number.isSafeInteger(value)&&value>=min;
const invalidObservedCalls=()=>{throw Error('Invalid lossless Go observed-call groups');};
function observedHeader(value){
  if(['owner','target','path'].some(key=>typeof value[key]!=='string'||value[key].length===0||Buffer.byteLength(value[key])>observedCallWireLimit)
    ||!observedInteger(value.line,1)||!observedInteger(value.externalFrames)||!Array.isArray(value.columns)||value.columns.length===0||value.columns.length>observedCallWireLimit
    ||value.columns.some((column,index)=>!observedInteger(column,1)||(index>0&&value.columns[index-1]>=column)))invalidObservedCalls();
  return {owner:value.owner,target:value.target,path:value.path,line:value.line,columns:value.columns,externalFrames:value.externalFrames};
}
function observedWitness(value){
  if(!observedInteger(value.stackIndex)||!observedInteger(value.calleeFrame)||!observedInteger(value.callerFrame)||value.callerFrame<=value.calleeFrame||value.externalFrames!==value.callerFrame-value.calleeFrame-1)invalidObservedCalls();
}
/** Lossless factorization only. Each original source-stack witness and its
 * ordinal remain present; no repeated observation becomes completeness. */
export function encodeGoObservedCallGroups(calls){
  if(!Array.isArray(calls)||calls.length>observedCallCountLimit)invalidObservedCalls();
  const groups=[],byHeader=new Map();
  for(let ordinal=0;ordinal<calls.length;ordinal++){
    const call=calls[ordinal];if(!exactObservedKeys(call,observedRowKeys))invalidObservedCalls();
    const header=observedHeader(call);observedWitness(call);const key=JSON.stringify(header);
    let group=byHeader.get(key);if(!group){group={...header,witnesses:[]};groups.push(group);byHeader.set(key,group);}
    group.witnesses.push([ordinal,call.stackIndex,call.calleeFrame,call.callerFrame]);
  }
  return {kind:'GoObservedCallGroups',version:1,callCount:calls.length,groups};
}
/** Validate the compact wire before yielding any row. The ordinal table holds
 * references to existing groups/witnesses, not an expanded compiler envelope. */
export function* iterateGoObservedCalls(facts){
  if(!facts||typeof facts!=='object'||Array.isArray(facts))invalidObservedCalls();
  if(facts.observedCallGroups!==undefined&&facts.observedCalls!==undefined)invalidObservedCalls();
  if(facts.observedCallGroups===undefined){
    if(facts.observedCalls!==undefined&&!Array.isArray(facts.observedCalls))invalidObservedCalls();
    for(const call of facts.observedCalls??[]){if(!exactObservedKeys(call,observedRowKeys))invalidObservedCalls();observedHeader(call);observedWitness(call);yield call;}return;
  }
  const value=facts.observedCallGroups;
  if(!exactObservedKeys(value,['kind','version','callCount','groups'])||value.kind!=='GoObservedCallGroups'||value.version!==1||!observedInteger(value.callCount)||value.callCount>observedCallCountLimit||!Array.isArray(value.groups)||value.groups.length>value.callCount)invalidObservedCalls();
  const ordered=new Array(value.callCount),seenHeaders=new Set();let count=0,lastFirst=-1,wireBytes=Buffer.byteLength(JSON.stringify({...value,groups:[]}));
  for(const group of value.groups){
    if(!exactObservedKeys(group,[...observedHeaderKeys,'witnesses'])||!Array.isArray(group.witnesses)||group.witnesses.length===0||group.witnesses.length>value.callCount-count)invalidObservedCalls();
    const header=observedHeader(group),key=JSON.stringify(header);if(seenHeaders.has(key))invalidObservedCalls();seenHeaders.add(key);
    let previous=-1;
    for(const witness of group.witnesses){
      if(!Array.isArray(witness)||witness.length!==4||witness.some(v=>!observedInteger(v))||witness[0]>=value.callCount||witness[0]<=previous||ordered[witness[0]]!==undefined||witness[3]<=witness[2]||witness[3]-witness[2]-1!==group.externalFrames)invalidObservedCalls();
      previous=witness[0];ordered[witness[0]]={group,witness};count++;
    }
    if(group.witnesses[0][0]<=lastFirst)invalidObservedCalls();lastFirst=group.witnesses[0][0];
    wireBytes+=Buffer.byteLength(JSON.stringify(group))+(seenHeaders.size>1?1:0);if(wireBytes>observedCallWireLimit)invalidObservedCalls();
  }
  if(count!==value.callCount)invalidObservedCalls();
  for(const entry of ordered){if(!entry)invalidObservedCalls();const {group,witness}=entry;yield {owner:group.owner,target:group.target,path:group.path,line:group.line,columns:group.columns,stackIndex:witness[1],calleeFrame:witness[2],callerFrame:witness[3],externalFrames:group.externalFrames};}
}
