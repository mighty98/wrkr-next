import {decodeGoSourceTraceFrames} from './go-source-trace-frames.mjs';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {createHash} from 'node:crypto';
import {redactServiceRequestAuth} from './service-request-auth.mjs';
const digestPattern=/^sha256:[a-f0-9]{64}$/;
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const physicalCoordinates=value=>record(value)&&Object.keys(value).length===3&&value.kind==='GoSourceCoordinates'&&value.version===1&&value.scope==='physical-file-utf8-v1';
const rawFrame=value=>record(value)&&typeof value.function==='string'&&value.function.length>0&&value.function.length<=4096&&typeof value.path==='string'&&value.path.length>0&&value.path.length<=4096&&!/[\0\r\n]/u.test(value.path)&&Number.isSafeInteger(value.line)&&value.line>=0;
const mappedFrame=value=>rawFrame(value)&&rawFrame(value.raw)&&value.function===value.raw.function&&(
  value.scope==='repository'&&value.line>0&&record(value.mapping)&&['unique','entry-token'].includes(value.mapping.status)&&digestPattern.test(value.mapping.sourceDigest)||
  value.scope==='external'&&value.path===value.raw.path&&value.line===value.raw.line&&value.mapping===undefined||
  value.scope==='unresolved'&&value.path===value.raw.path&&value.line===value.raw.line&&record(value.mapping)&&['ambiguous','unmapped'].includes(value.mapping.status));
function stable(value){if(Array.isArray(value))return value.map(stable);if(record(value))return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));return value;}
export function sourceExecutionEvidenceDigest(value){return 'sha256:'+createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');}
export function serviceObservationRequestDigest(input){
 const request=input.workflow??{method:input.method,path:input.path,headers:input.headers,body:input.body??null,...(input.rawBody===undefined?{}:{rawBody:input.rawBody}),...(input.auth===undefined?{}:{auth:redactServiceRequestAuth(input.auth)}),...(input.captureResponseHeaders?{captureResponseHeaders:input.captureResponseHeaders}:{})};
 // Preserve legacy request identities; an explicit observation interval is a
 // separate bounded premise, never evidence that all background work finished.
 const observation=input.postResponseObservationMs===undefined?request:{request,postResponseObservationMs:input.postResponseObservationMs};
 const withCarrier=input.carrierDemand===undefined?observation:{request:observation,carrierDemand:input.carrierDemand};
 return sourceExecutionEvidenceDigest(input.evaluationDemand===undefined?withCarrier:{request:withCarrier,evaluationDemand:input.evaluationDemand});
}

/** Validate a sealed worker observation against independently supplied proof
 * coordinates. This is request-local entry coverage, not a closed causal world.
 * Distinct requests remain separate even when a workflow shares a trace ID. */
export function verifyGoRequestSourceTrace(value,expected){
  const sealedValue=value;
  value=decodeGoSourceTraceFrames(value);
  if(!record(value)||value.kind!=='GoRequestSourceTrace'||![1,2].includes(value.version)||value.scope!=='http-request-goroutine-entries'||value.causalCompleteness!==false||value.nativeParity!=='requires-independent-native-observation')throw new Error('Unsupported request source observation');
  if(value.version===2){
    if(!physicalCoordinates(value.sourceCoordinates)||!digestPattern.test(value.catalogDigest)||!digestPattern.test(value.sourceInventoryDigest)||!record(value.sourceDigests)||!Array.isArray(value.coordinateGaps)||value.coordinateGaps.length>10000)throw Error('Invalid physical source observation authority');
    for(const gap of value.coordinateGaps)if(!record(gap)||!Number.isSafeInteger(gap.request)||gap.request<0||gap.request>=expected.requestCount||!rawFrame(gap.frame)||!['ambiguous','unmapped'].includes(gap.reason))throw Error('Invalid source-coordinate gap');
    const descendants=value.spawnedWork?.tasks??[];
    for(const entry of descendants.flatMap(task=>task.executed??[]))if(value.sourceDigests[entry.path]!==entry.sourceDigest)throw Error('Spawned entry differs from its selected source digest');
    for(const stack of [...value.observedStacks??[],...descendants.flatMap(task=>[...task.observedStacks??[],{request:task.request,frames:task.created?.stack},{request:task.request,frames:task.created?.entryStack}])]){
      if(!Array.isArray(stack.frames)||!stack.frames.every(mappedFrame))throw Error('Invalid mapped source observation stack');
      for(const frame of stack.frames){
        if(frame.scope==='repository'&&value.sourceDigests[frame.path]!==frame.mapping.sourceDigest)throw Error('Mapped source frame differs from its source digest');
        if(frame.scope==='unresolved'&&!value.coordinateGaps.some(gap=>gap.request===stack.request&&gap.reason===frame.mapping.status&&JSON.stringify(gap.frame)===JSON.stringify(frame.raw)))throw Error('Unresolved source frame lacks a coordinate gap');
      }
    }
  }else if(value.sourceCoordinates!==undefined||value.catalogDigest!==undefined||value.coordinateGaps!==undefined)throw Error('Legacy trace cannot claim physical source authority');
  for(const key of ['revision','traceId','sessionId','image','requestDigest'])if(typeof expected[key]!=='string'||!expected[key]||value[key]!==expected[key])throw new Error('Request source observation belongs to another proof');
  if(!/^[a-f0-9]{40,64}$/.test(value.revision)||!/^[a-f0-9]{32}$/.test(value.traceId)||!/^[a-f0-9-]{36}$/.test(value.sessionId)||!digestPattern.test(value.image)||!digestPattern.test(value.requestDigest)||!digestPattern.test(value.rawDigest)||!digestPattern.test(value.instrumentationDigest)||typeof value.compiler!=='string'||!/^go version go1\.\d+/.test(value.compiler))throw new Error('Invalid request source observation identity');
  if(!Number.isSafeInteger(expected.requestCount)||expected.requestCount<1||expected.requestCount>16||!Array.isArray(value.requests)||value.requests.length!==expected.requestCount||!Array.isArray(value.executed)||value.executed.length>100000)throw new Error('Invalid request source observation extent');
  const totals=new Map(),coordinates=new Set();
  for(const [ordinal,request] of value.requests.entries()){
    if(!record(request)||request.ordinal!==ordinal||request.complete!==true||typeof request.goroutine!=='string'||!/^\d{1,20}$/.test(request.goroutine)||!Number.isSafeInteger(request.entries)||request.entries<0||request.entries>100000)throw new Error('Incomplete request source observation');
    totals.set(ordinal,0);
  }
  for(const entry of value.executed){
    if(!record(entry)||typeof entry.path!=='string'||!entry.path||entry.path.length>4096||entry.path.startsWith('/')||entry.path.split('/').some(p=>p==='..'||p==='.'||!p)||/[\\\0\r\n]/.test(entry.path)||typeof entry.symbol!=='string'||!entry.symbol||entry.symbol.length>4096||!Number.isSafeInteger(entry.line)||entry.line<1||!Number.isSafeInteger(entry.count)||entry.count<1||entry.count>100000||!totals.has(entry.request))throw new Error('Invalid request source coordinate');
    if(value.version===2&&(!/^[a-f0-9]{64}$/u.test(entry.entryId)||!digestPattern.test(entry.sourceDigest)||value.sourceDigests[entry.path]!==entry.sourceDigest))throw Error('Instrumented entry lacks physical source identity');
    const key=JSON.stringify([entry.request,entry.path,entry.symbol,entry.line]);if(coordinates.has(key))throw new Error('Duplicate request source coordinate');coordinates.add(key);totals.set(entry.request,totals.get(entry.request)+entry.count);
  }
  if(value.requests.some(request=>totals.get(request.ordinal)!==request.entries))throw new Error('Request source event accounting differs');
  if(value.spawnedWork!==undefined){if(value.spawnedWork.version!==value.version)throw Error('Go request and spawned coordinates differ');verifyGoSpawnedWork(value.spawnedWork,{requests:value.requests});}
  return value.requests.map(request=>({kind:'request-source-observation',version:1,scope:value.scope,causalCompleteness:false,revision:value.revision,traceId:value.traceId,sessionId:value.sessionId,requestOrdinal:request.ordinal,requestDigest:value.requestDigest,evidenceDigest:sourceExecutionEvidenceDigest(sealedValue),image:value.image,codePaths:[...new Set(value.executed.filter(entry=>entry.request===request.ordinal).map(entry=>entry.path))].sort(),eventCount:request.entries}));
}

/** Verify every process lifetime of an owned stateful service workflow. A
 * checkpoint terminates one observation window and starts another; the same
 * container and trace ID do not make its Go counters continuous. */
export function verifyGoServiceObservationSegments(value,expected){
  const fail=()=>{throw new Error('Service source observations do not cover every owned process and checkpoint');};
  const {workflow,session,output,revision,traceId,requestDigest,finalTrace,finalExecution}=expected??{};
  if(!Array.isArray(workflow)||workflow.length<1||workflow.length>16||!Array.isArray(value)||!value.length||value.length>16||!record(session)||!record(output)||!Array.isArray(output.steps)||output.steps.length!==workflow.length)fail();
  const restarts=workflow.flatMap((action,index)=>action?.kind==='restart'?[index]:[]);
  if(value.length!==restarts.length+1||!Array.isArray(session.stateCheckpoints)||session.stateCheckpoints.length!==restarts.length)fail();
  const observations=[];
  for(let ordinal=0;ordinal<value.length;ordinal++){
    const segment=value[ordinal],first=ordinal?restarts[ordinal-1]+1:0,last=ordinal<restarts.length?restarts[ordinal]-1:workflow.length-1;
    if(!record(segment)||segment.firstActionIndex!==first||segment.lastActionIndex!==last||segment.requestCount!==last-first+1||segment.requestCount<1||!workflow.slice(first,last+1).every(action=>record(action)&&/^(GET|POST|PUT|PATCH|DELETE)$/.test(action.method)))fail();
    const preceding=ordinal?assuranceDigest(session.stateCheckpoints[ordinal-1]):undefined;
    const following=ordinal<restarts.length?assuranceDigest(session.stateCheckpoints[ordinal]):undefined;
    if(segment.precedingCheckpointDigest!==preceding||segment.followingCheckpointDigest!==following)fail();
    if(following!==undefined&&assuranceDigest(output.steps[restarts[ordinal]].stateCheckpoint)!==following)fail();
    const window=segment.sourceExecution;
    if(!record(window)||window.kind!=='GoSourceExecutionWindow'||window.version!==1||window.scope!=='request-window-not-exclusive-causality'||window.nativeParity!=='requires-independent-native-observation'||window.revision!==revision||window.image!==session.image||window.sessionId!==session.id||window.requestDigest!==requestDigest||!digestPattern.test(window.baselineDigest)||!digestPattern.test(window.finalDigest)||!Array.isArray(window.executed))fail();
    observations.push(...verifyGoRequestSourceTrace(segment.sourceTrace,{revision,traceId,sessionId:session.id,image:session.image,requestDigest,requestCount:segment.requestCount}).map(item=>({
      ...item,actionIndex:first+item.requestOrdinal,processOrdinal:ordinal,
      ...(preceding?{precedingCheckpointDigest:preceding}:{}),
      ...(following?{followingCheckpointDigest:following}:{})
    })));
  }
  if(canonicalAssuranceJson(value.at(-1).sourceTrace)!==canonicalAssuranceJson(finalTrace)||canonicalAssuranceJson(value.at(-1).sourceExecution)!==canonicalAssuranceJson(finalExecution))fail();
  return observations;
}

/** Native birth ancestry gives an observed child scope. Completion means only
 * goroutine termination before this snapshot, never exhaustive effect closure. */
export function verifyGoSpawnedWork(value,{requests}) {
  if(!record(value)||value.kind!=='GoRequestSpawnedWork'||![1,2].includes(value.version)||value.scope!=='observed-request-descendants'||value.exhaustive!==false||value.causalCompleteness!==false||value.requestAssociation!=='creator-request-not-exclusive-causality'||value.executionScope!=='goroutine-lifetime-after-observed-birth'||value.attribution!=='native-goroutine-creation'||value.snapshot!=='trace-end'||!Array.isArray(value.tasks)||value.tasks.length>10000||!Array.isArray(value.pending)||!Array.isArray(requests))throw new Error('Invalid spawned Go work scope');
  if(value.version===2?!physicalCoordinates(value.sourceCoordinates):value.sourceCoordinates!==undefined)throw Error('Invalid spawned source coordinate authority');
  const id=value=>typeof value==='string'&&/^\d{1,20}$/.test(value);
  const path=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!value.startsWith('/')&&!/[\\\0\r\n]/.test(value)&&!value.split('/').some(part=>!part||part==='.'||part==='..');
  const coordinate=value=>record(value)&&path(value.path)&&typeof value.symbol==='string'&&value.symbol.length>0&&value.symbol.length<=4096&&Number.isSafeInteger(value.line)&&value.line>0;
  const clock=value=>record(value)&&Number.isSafeInteger(value.eventOrder)&&value.eventOrder>0&&value.eventOrder<=100000&&typeof value.timeNs==='string'&&/^\d{1,30}$/.test(value.timeNs);
  const frames=items=>Array.isArray(items)&&items.length<=256&&items.every(frame=>(value.version===2?mappedFrame(frame):rawFrame(frame)&&frame.line>0&&['repository','external'].includes(frame.scope))&&(frame.scope!=='repository'||path(frame.path)));
  const tasks=new Map(),pending=[],eventOrders=new Set();let lastCreation=0,lastCreationTime=0n,totalEntries=0,totalStacks=0;
  for(const task of value.tasks) {
    if(!record(task)||!Number.isSafeInteger(task.request)||!requests.some(request=>request.ordinal===task.request)||!id(task.goroutine)||!id(task.parentGoroutine)||task.goroutine===task.parentGoroutine||tasks.has(task.goroutine)||requests.some(request=>request.goroutine===task.goroutine)||!clock(task.created)||task.created.eventOrder<=lastCreation||BigInt(task.created.timeNs)<lastCreationTime||!frames(task.created.stack)||!task.created.stack.length||!frames(task.created.entryStack)||!Array.isArray(task.executed)||task.executed.length>100000||!Array.isArray(task.observedStacks)||task.observedStacks.length>100000)throw new Error('Invalid spawned Go task');
    const parent=tasks.get(task.parentGoroutine),request=requests.find(request=>request.ordinal===task.request);
    if(parent ? parent.request!==task.request||parent.created.eventOrder>=task.created.eventOrder||BigInt(parent.created.timeNs)>BigInt(task.created.timeNs)||parent.completed&&(parent.completed.eventOrder<=task.created.eventOrder||BigInt(parent.completed.timeNs)<BigInt(task.created.timeNs)) : request.goroutine!==task.parentGoroutine)throw new Error('Go spawned task lacks a matching birth ancestor');
    if(task.completed!==null) {
      if(!clock(task.completed)||task.completed.eventOrder<=task.created.eventOrder||BigInt(task.completed.timeNs)<BigInt(task.created.timeNs)||task.status!=='completed')throw new Error('Invalid spawned Go task completion');
    }else {if(task.status!=='pending-at-snapshot')throw new Error('Invalid pending Go task state');pending.push(task.goroutine);}
    for(const event of [task.created,task.completed].filter(Boolean)){if(eventOrders.has(event.eventOrder))throw new Error('Duplicated Go task lifecycle event');eventOrders.add(event.eventOrder);}
    const entries=new Map(),stackIdentities=new Set(),stackCounts=new Map();
    for(const entry of task.executed){
      if(!coordinate(entry)||entry.request!==task.request||!Number.isSafeInteger(entry.count)||entry.count<1||entry.count>100000)throw new Error('Invalid spawned Go source entry');
      if(value.version===2&&(!/^[a-f0-9]{64}$/u.test(entry.entryId)||!digestPattern.test(entry.sourceDigest)))throw Error('Spawned entry lacks physical source identity');
      const key=JSON.stringify([entry.path,entry.symbol,entry.line]);if(entries.has(key))throw new Error('Duplicate spawned Go source entry');entries.set(key,entry.count);totalEntries+=entry.count;if(totalEntries>100000)throw new Error('Spawned Go source extent exceeds bound');
    }
    for(const observation of task.observedStacks){
      if(!record(observation)||observation.request!==task.request||!coordinate(observation.source)||!frames(observation.frames)||!observation.frames.length||!Number.isSafeInteger(observation.count)||observation.count<1||observation.count>100000)throw new Error('Invalid spawned Go source stack');
      if(value.version===2&&(!/^[a-f0-9]{64}$/u.test(observation.source.entryId)||!digestPattern.test(observation.source.sourceDigest)||!task.executed.some(entry=>entry.entryId===observation.source.entryId&&entry.sourceDigest===observation.source.sourceDigest&&entry.path===observation.source.path&&entry.line===observation.source.line)))throw Error('Spawned stack lacks exact instrumented entry identity');
      const first=observation.frames[0],key=JSON.stringify([observation.source.path,observation.source.symbol,observation.source.line]),identity=JSON.stringify([key,observation.frames]);
      if((!(value.version===2&&first.scope==='unresolved')&&(first.scope!=='repository'||first.path!==observation.source.path||first.line!==observation.source.line))||!entries.has(key)||stackIdentities.has(identity))throw new Error('Spawned Go stack differs from its source entry');
      stackIdentities.add(identity);stackCounts.set(key,(stackCounts.get(key)??0)+observation.count);if(stackCounts.get(key)>entries.get(key))throw new Error('Spawned Go stack accounting differs');totalStacks++;
    }
    if(totalEntries>100000||totalStacks>100000)throw new Error('Spawned Go source extent exceeds bound');
    tasks.set(task.goroutine,task);lastCreation=task.created.eventOrder;lastCreationTime=BigInt(task.created.timeNs);
  }
  if(JSON.stringify(value.pending)!==JSON.stringify(pending))throw new Error('Go pending task inventory differs');
  return value;
}
