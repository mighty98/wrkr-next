import {assuranceDigest} from './assurance-json.mjs';

/** Protocol actions are a projection of the already strictly parsed plan, never guest choices. */
export function deriveInvocationPlanActions(plan) {
  if(plan?.schemaVersion!==2||!Array.isArray(plan.steps)||plan.steps.length>100)throw Error('Temporal execution requires InvocationPlan v2');
  const actions=[];
  for(const step of plan.steps){
    actions.push({op:'start-step',stepId:step.id});
    if(step.op==='parallel')for(const action of step.schedule)actions.push({...action,stepId:step.id});
    actions.push({op:'finish-step',stepId:step.id});
  }
  actions.push({op:'complete'});
  return actions;
}
export function deriveInvocationPlanParticipants(plan){return plan.steps.flatMap(step=>step.op==='parallel'?step.lanes.map(lane=>`${step.id}/${lane.id}`):[step.id]);}
export function temporalControlDigest(value){return assuranceDigest(value);}

/** Runs inside the source-bound owned runner. Host action evidence is added separately. */
export function createTemporalControlRuntime({plan,product,controls,ports,context,nativeYield,nonce,digest,nextSequence,openReasons=[]}) {
  const trace=[],steps=[],timers=new Map(),timerHistory=new Set(),gates=new Map(),declaredGates=new Set();
  let now=plan.clock.startMs,sequence=0,timerSequence=0,stepIndex=0,active=null,failed=null;
  const scope=()=>context.getStore()??{};
  const emit=(kind,fields={},bound=scope())=>{
    if(trace.length>=10000)throw Error('Temporal control trace bound exceeded');
    trace.push({sequence:nextSequence?nextSequence():sequence++,kind,logicalTime:now,...bound,...fields});
  };
  const refuse=code=>{failed??=code;emit('control-refused',{code});throw Error(code);};
  const flush=async()=>{await Promise.resolve();await nativeYield();await Promise.resolve();};
  const portsById=new Map(ports.map(p=>[p.id,p]));
  const gateNames=node=>{if(!node||typeof node!=='object')return;if(node.kind==='defer'&&typeof node.gate==='string')declaredGates.add(node.gate);for(const value of Object.values(node))if(Array.isArray(value))value.forEach(gateNames);else if(value&&typeof value==='object')gateNames(value);};
  gateNames(controls.plan);
  const wait=gate=>{
    if(!declaredGates.has(gate)||gates.has(gate))return refuse('undeclared-or-repeated-temporal-gate');
    const bound={...scope()};emit('gate-wait',{gate},bound);
    return new Promise(resolve=>gates.set(gate,{resolve,bound}));
  };
  const timer=(portId,callback,delay)=>{
    const port=portsById.get(portId);
    if(!scope().stepId)return refuse('timer-outside-participant');
    if(!port||port.kind!=='setTimeout'||typeof callback!=='function'||delay!==port.delayMs)return refuse('timer-source-port-mismatch');
    if(timers.size>=1024)return refuse('timer-count-budget');
    const timerId=nonce+':'+(++timerSequence),bound={...scope()};
    timers.set(timerId,{callback,due:now+delay,port,bound});timerHistory.add(timerId);
    emit('timer-created',{timerId,portId,anchorSha256:port.anchorSha256,dueTime:now+delay},bound);
    return timerId;
  };
  const clearTimer=(portId,timerId)=>{
    const port=portsById.get(portId);
    if(!port||port.kind!=='clearTimeout')return refuse('timer-clear-source-port-mismatch');
    if(!timerHistory.has(timerId))return refuse('timer-handle-unavailable');
    if(timers.delete(timerId))emit('timer-cancelled',{timerId,portId,anchorSha256:port.anchorSha256});
    else emit('timer-cancel-noop',{timerId,portId,anchorSha256:port.anchorSha256});
  };
  const advance=async milliseconds=>{
    if(!Number.isSafeInteger(milliseconds)||milliseconds<=0||!Number.isSafeInteger(now+milliseconds))return refuse('clock-step-invalid');
    const end=now+milliseconds,from=now;emit('action-advance-time',{milliseconds,from,to:end});
    for(;;){
      const due=[...timers].filter(([,t])=>t.due<=end).sort((a,b)=>a[1].due-b[1].due||a[0].localeCompare(b[0]))[0];
      if(!due)break;
      const [id,t]=due;now=t.due;timers.delete(id);emit('timer-fired',{timerId:id},t.bound);
      try{context.run(t.bound,()=>t.callback());}catch(error){failed??='timer-callback-threw';throw error;}
      await flush();
    }
    now=end;await flush();
  };
  const observedError=error=>({name:error?.name??'Error',message:error?.message??String(error),code:typeof error?.code==='string'?error.code:null});
  const matches=(expect,result)=>{
    if(expect.outcome!==result.outcome)return false;
    if(expect.outcome==='returned')return !Object.hasOwn(expect,'value')||digest(expect.value)===digest(result.value);
    return ['name','message','code'].every(key=>!Object.hasOwn(expect,key)||expect[key]===result.error[key]);
  };
  const call=(item,bound)=>{
    if(item.op!=='call-export')return refuse('invocation-operation-unsupported');
    const names=item.exportName.split('.');let fn=product,receiver;
    for(const name of names){receiver=fn;const descriptor=Object.getOwnPropertyDescriptor(fn,name);if(!descriptor||!Object.hasOwn(descriptor,'value'))return refuse('export-path-unavailable');fn=descriptor.value;}
    if(typeof fn!=='function')return refuse('export-not-callable');
    const args=controls.hydrate(item.arguments,bound.stepId,[]),abort=new AbortController();
    if(item.abortSignalArgument!==undefined)args[item.abortSignalArgument]=abort.signal;
    const lane={item,bound,abort,settled:false,result:null};
    emit('lane-start',{lane:item.id},bound);
    context.run(bound,()=>{
      Promise.resolve().then(()=>Reflect.apply(fn,receiver,args)).then(value=>{
        if(value===undefined)value=null;
        digest(value);lane.result={outcome:'returned',value};lane.settled=true;emit('lane-settled',{lane:item.id,...lane.result},bound);
      },error=>{lane.result={outcome:'threw',error:observedError(error)};lane.settled=true;emit('lane-settled',{lane:item.id,...lane.result},bound);}).catch(error=>{failed??=error.message;});
    });
    return lane;
  };
  const action=async input=>{
    if(failed)throw Error(failed);
    if(input.op==='start-step'){
      if(active||plan.steps[stepIndex]?.id!==input.stepId)return refuse('step-order-mismatch');
      const step=plan.steps[stepIndex];active={step,lanes:[]};emit('step-start',{op:step.op},{stepId:step.id});
      if(step.op==='parallel')active.lanes=step.lanes.map(lane=>call(lane,{stepId:step.id,laneId:lane.id}));
      else if(step.op==='call-export')active.lanes=[call(step,{stepId:step.id})];
      else if(step.op==='advance-time')await context.run({stepId:step.id},()=>advance(step.milliseconds));
      else return refuse('invocation-operation-unsupported');
      await flush();return {started:step.id};
    }
    if(input.op==='complete'){
      await flush();if(active||stepIndex!==plan.steps.length)return refuse('plan-incomplete');
      const pendingTimers=timers.size,pendingGates=gates.size,pendingLanes=0;
      if(pendingTimers||pendingGates)return refuse('non-quiescent-controls');
      const audit=controls.audit();if(audit.pending.length||audit.unexpected.length)return refuse('incomplete-dependency-controls');
      return {outcome:'returned',value:{schemaVersion:2,satisfied:!failed,steps,controlTrace:trace,pendingTimers,pendingLanes,pendingGates,openReasons:[...openReasons]},mockCalls:audit.events};
    }
    if(!active||active.step.id!==input.stepId)return refuse('action-step-mismatch');
    const bound={stepId:active.step.id};
    if(input.op==='release'){
      const gate=gates.get(input.gate);if(!gate)return refuse('gate-not-waiting');
      emit('action-release',{gate:input.gate},bound);gates.delete(input.gate);emit('gate-released',{gate:input.gate},gate.bound);gate.resolve();await flush();return {released:input.gate};
    }
    if(input.op==='advance-time'){await context.run(bound,()=>advance(input.milliseconds));return {logicalTime:now};}
    if(input.op==='abort'){
      const lane=active.lanes.find(l=>l.item.id===input.lane);if(!lane||lane.item.abortSignalArgument===undefined)return refuse('abort-lane-unavailable');
      emit('action-abort',{lane:input.lane,...(input.reason===undefined?{}:{reason:input.reason})},bound);lane.abort.abort(input.reason);await flush();return {aborted:input.lane};
    }
    if(input.op==='finish-step'){
      await flush();if(active.lanes.some(l=>!l.settled))return refuse('unfinished-lanes');
      const step=active.step,lanes=active.lanes.map(l=>({id:l.item.id,...l.result,expectationMatched:matches(l.item.expect,l.result)}));
      const result=step.op==='parallel'?{outcome:'returned',value:lanes}:step.op==='advance-time'?{outcome:'returned',value:null}:active.lanes[0].result;
      const expectationMatched=matches(step.expect,result)&&lanes.every(l=>l.expectationMatched);
      const row={id:step.id,op:step.op,...result,expectationMatched,...(step.op==='parallel'?{lanes}:{})};
      steps.push(row);emit('step-settled',{op:step.op,outcome:result.outcome,expectationMatched},bound);active=null;stepIndex++;
      if(!expectationMatched)return refuse('expectation-mismatch');return row;
    }
    return refuse('unknown-plan-action');
  };
  return Object.freeze({action,wait,timer,clearTimer,snapshot:()=>({controlTrace:trace,logicalTime:now,pendingTimers:timers.size,pendingGates:gates.size})});
}

/** Exact finite dependency grammar for v2 execution; legacy controls stay separate. */
export function validateTemporalControls(controls){
  const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype&&Object.keys(value).every(key=>keys.includes(key));
  const json=value=>{assuranceDigest(value);const visit=v=>{if(v&&typeof v==='object'){if(Object.hasOwn(v,'$control'))throw Error('Returned temporal control aliases are unsupported');for(const child of Object.values(v))visit(child);}};visit(value);};
  if(!exact(controls,['schemaVersion','ports'])||controls.schemaVersion!==undefined&&controls.schemaVersion!==1||!Array.isArray(controls.ports)||controls.ports.length>64||Buffer.byteLength(JSON.stringify(controls))>65536)throw Error('Temporal controls exceed bounds');
  const ids=new Set(),gates=new Set();
  const terminal=outcome=>{
    if(!outcome||!['return','throw'].includes(outcome.kind)||!exact(outcome,outcome.kind==='return'?['kind','value','committed','ticks']:['kind','error','ambiguity','ticks'])||!Number.isSafeInteger(outcome.ticks??0)||(outcome.ticks??0)!==0)throw Error('Temporal controls require finite return/throw outcomes without native tick scheduling');
    if(outcome.kind==='return'){if(!Object.hasOwn(outcome,'value')||typeof outcome.committed!=='boolean')throw Error('Invalid finite return outcome');json(outcome.value);}
    else if(typeof outcome.error!=='string'||!['clear-failure','commit-with-response-lost','ambiguous'].includes(outcome.ambiguity))throw Error('Invalid finite throw outcome');
  };
  for(const port of controls.ports){
    if(!exact(port,['id','kind','operations'])||typeof port.id!=='string'||!port.id||port.id.length>80||ids.has(port.id)||typeof port.kind!=='string'||port.kind.length>80||!exact(port.operations,Object.keys(port.operations??{}))||Object.keys(port.operations).length>32)throw Error('Invalid temporal control port');ids.add(port.id);
    for(const [name,op]of Object.entries(port.operations)){
      if(name==='then'||!/^[A-Za-z_$][\w$]*$/.test(name)||!exact(op,['mode','outcomes'])||!['sync','async'].includes(op.mode)||!Array.isArray(op.outcomes)||op.outcomes.length>100)throw Error('Invalid temporal operation');
      for(const raw of op.outcomes){if(raw?.kind==='defer'){if(!exact(raw,['kind','gate','outcome'])||op.mode!=='async'||typeof raw.gate!=='string'||!raw.gate||raw.gate.length>80||gates.has(raw.gate))throw Error('Invalid or repeated temporal gate');gates.add(raw.gate);terminal(raw.outcome);}else terminal(raw);}
    }
  }
  assuranceDigest(controls);return controls;
}
