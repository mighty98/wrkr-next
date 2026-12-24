import { parseInvocationPlan, type InvocationPlan, type InvocationExpectation } from "@thewrkr/worlds/invocation-plan";
import { deriveInvocationPlanActions, deriveInvocationPlanParticipants, validateTemporalControls, temporalControlDigest as digest } from "@thewrkr/worlds/temporal-control";
import { verifyTemporalSourceInstallation, type TemporalSourceInstallation } from "@thewrkr/worlds/temporal-source-controls";

type Row = Record<string, any>;
export interface TemporalControlContext {
  plan: unknown;
  installation: TemporalSourceInstallation;
  sources: Array<{path:string;source:string}>;
  controls: unknown;
  enforcement: unknown;
  hostActions: unknown;
  /** Values supplied from the authenticated host receipt, never target stdout. */
  expected: { containerId:string; processIdentity:unknown; runnerDigest:string; controlContractDigest:string; sourceInventoryDigest:string; sessionId?:string };
}
export interface VerifiedTemporalControlObservation {
  kind: "VerifiedFiniteTemporalObservation"; version:1;
  sessionId:string; containerId:string; processIdentity:string; controlTraceDigest:string; controlsDigest:string; runnerDigest:string; planDigest:string; sourceInventoryDigest:string; installationDigest:string;
  observationDigest:string; enforcementDigest:string;
  participants:string[]; interval:{startMs:number;endMs:number};
  stepCount:number; actionCount:number; timerCount:number; dependencyCallCount:number;
  scope:"exact-source-controls-participants-and-interval";
}
export class TemporalObservationUnprovenError extends Error {
  readonly code = "TEMPORAL_OBSERVATION_UNPROVEN";
  constructor(message:string) { super(`Temporal control observation remains unproven: ${message}`); this.name="TemporalObservationUnprovenError"; }
}
function unproven(message:string):never {throw new TemporalObservationUnprovenError(message);}
function fail(message:string):never { throw new Error(`Temporal control observation: ${message}`); }
function row(value:unknown,label:string):Row { if(!value || typeof value!=="object" || Array.isArray(value)) fail(`${label} must be an object`);return value as Row; }
function array(value:unknown,label:string,max=10000):any[] { if(!Array.isArray(value)||value.length>max)fail(`${label} exceeds its array bound`);return value; }
function eq(a:unknown,b:unknown,label:string):void { if(digest(a)!==digest(b))fail(`${label} differs`); }
function keys(value:Row,required:string[],optional:string[]=[],label="record"):void { if(required.some(k=>!Object.hasOwn(value,k))||Object.keys(value).some(k=>!required.includes(k)&&!optional.includes(k)))fail(`${label} fields are invalid`); }
function integer(value:unknown,label:string,min=0):number {if(!Number.isSafeInteger(value)||Number(value)<min)fail(`${label} is not a bounded integer`);return Number(value);}
function matches(expect:InvocationExpectation|undefined,result:Row):boolean {
  if(!expect||expect.outcome!==result.outcome)return false;
  if(expect.outcome==="returned")return !Object.hasOwn(expect,"value")||digest(expect.value)===digest(result.value);
  return !!result.error&&["name","message","code"].every(k=>!Object.hasOwn(expect,k)||(expect as Row)[k]===result.error[k]);
}
function result(value:unknown,label:string):Row {
  const r=row(value,label); if(r.outcome==="returned"){if(!Object.hasOwn(r,"value"))fail(`${label} return value absent`);digest(r.value);}
  else if(r.outcome==="threw"){const e=row(r.error,`${label} error`);keys(e,["name","message","code"],[],"error");if(typeof e.name!=="string"||typeof e.message!=="string"||e.code!==null&&typeof e.code!=="string")fail(`${label} error invalid`);}
  else fail(`${label} outcome invalid`);return r;
}
function outcome(r:Row):Row {return r.outcome==="returned"?{outcome:r.outcome,value:r.value}:{outcome:r.outcome,error:r.error};}

/** Verifies a finite execution transcript. Authentication is the caller's existing
 * sealed-node membership check; neither a guest success flag nor this return value
 * supplies authority for other source, participants, time intervals or schedules. */
export function verifyTemporalControlObservation(observation:unknown, context:TemporalControlContext):VerifiedTemporalControlObservation {
  const {plan}=parseInvocationPlan(context.plan);if(plan.schemaVersion!==2)fail("requires InvocationPlan v2");
  validateTemporalControls(context.controls);
  const source=verifyTemporalSourceInstallation(context.installation,context.sources,{plan,controls:context.controls});
  const unsupportedSource=array((source.installation as unknown as Row).unsupportedConstructs,"unsupported source constructs");
  const controls=row(context.controls,"controls");
  const e=row(context.enforcement,"host enforcement");
  keys(e,["version","sessionId","planDigest","controlContractDigest","sourceInventoryDigest","runnerDigest","containerId","processIdentity","participants","interval","installationDigest","hostActions","hostActionsDigest"],[],"enforcement");
  if(e.version!==1||typeof e.sessionId!=="string"||!e.sessionId||e.sessionId.length>256)fail("host session invalid");
  for(const k of ["containerId","processIdentity","runnerDigest","controlContractDigest","sourceInventoryDigest"] as const)eq(e[k],context.expected[k],`host ${k}`);
  if(context.expected.sessionId!==undefined)eq(e.sessionId,context.expected.sessionId,"session");
  if(typeof context.expected.containerId!=="string"||!context.expected.containerId||context.expected.containerId.length>1024||typeof context.expected.processIdentity!=="string"||!context.expected.processIdentity||context.expected.processIdentity.length>1024||!/^sha256:[a-f0-9]{64}$/.test(context.expected.runnerDigest))fail("host incarnation or runner binding absent");
  eq(e.controlContractDigest,digest({installation:context.installation,controls:context.controls}),"control contract");
  eq(e.planDigest,digest(plan),"plan digest");eq(e.installationDigest,source.installationDigest,"installation digest");eq(e.sourceInventoryDigest,source.sourceInventoryDigest,"source inventory");
  const participants=deriveInvocationPlanParticipants(plan);
  eq(e.participants,participants,"participants");
  const interval=row(e.interval,"interval");keys(interval,["startMs","endMs"],[],"interval");
  let expectedEnd=plan.clock!.startMs;
  for(const s of plan.steps){if(s.op==="advance-time")expectedEnd+=s.milliseconds;if(s.op==="parallel")for(const a of s.schedule)if(a.op==="advance-time")expectedEnd+=a.milliseconds;}
  eq(interval,{startMs:plan.clock!.startMs,endMs:expectedEnd},"logical interval");
  const expectedActions=deriveInvocationPlanActions(plan),host=array(context.hostActions,"host actions",6601),summaries=array(e.hostActions,"host action digests",6601);
  if(host.length!==expectedActions.length||summaries.length!==host.length)fail("host action coverage incomplete");
  let nonce:unknown;
  host.forEach((raw,index)=>{const h=row(raw,"host action"),request=row(h.request,"host request"),summary=row(summaries[index],"host action digest");keys(h,["index","request","ack"],[],"host action");keys(request,["version","sessionId","nonce","index","action"],[],"host request");
    if(h.index!==index||request.index!==index||request.version!==1||request.sessionId!==e.sessionId||typeof request.nonce!=="string"||!request.nonce||request.nonce.length>256)fail("host request sequence/session invalid");
    nonce??=request.nonce;eq(request.nonce,nonce,"request nonce");eq(request.action,expectedActions[index],"host action");
    const ack=row(h.ack,"host acknowledgement");keys(ack,["version","sessionId","index","actionDigest","ok","result"],[],"host acknowledgement");if(ack.version!==1||ack.sessionId!==e.sessionId||ack.index!==index||ack.ok!==true)fail("host acknowledgement identity/status mismatch");eq(ack.actionDigest,digest(expectedActions[index]),"acknowledged action");
    keys(summary,["index","requestDigest","ackDigest"],[],"host action digest");eq(summary,{index,requestDigest:digest(h.request),ackDigest:digest(h.ack)},"host action digest");
  });
  eq(e.hostActionsDigest,digest(summaries),"host action list digest");
  eq(host.at(-1)!.ack.result,observation,"final host acknowledgement observation");
  const obs=row(observation,"observation");keys(obs,["outcome","value","mockCalls"],[],"observation");
  if(obs.outcome!=="returned")fail("execution failed");const v=row(obs.value,"value");
  keys(v,["schemaVersion","satisfied","steps","controlTrace","pendingTimers","pendingLanes","pendingGates","openReasons"],[],"observation value");
  if(v.schemaVersion!==2||typeof v.satisfied!=="boolean")fail("observation schema/status invalid");
  for(const k of ["pendingTimers","pendingLanes","pendingGates"])integer(v[k],k);
  const open=array(v.openReasons,"open reasons");if(open.some(reason=>typeof reason!=="string"||!reason||reason.length>1024))fail("open reason invalid");
  if(!v.satisfied||v.pendingTimers||v.pendingLanes||v.pendingGates)unproven("execution remains pending or unsatisfied");
  const rows=array(v.steps,"step rows",100),trace=array(v.controlTrace,"control trace"),calls=array(obs.mockCalls,"dependency calls");
  if(rows.length!==plan.steps.length)fail("step coverage incomplete");
  const rowById=new Map<string,Row>();
  rows.forEach((raw,index)=>{const r=result(raw,"step"),s=plan.steps[index]!;keys(r,["id","op","outcome","expectationMatched",r.outcome==="returned"?"value":"error"],s.op==="parallel"?["lanes"]:[],"step row");if(r.id!==s.id||r.op!==s.op||r.expectationMatched!==true||!matches(s.expect,r))fail("step expectation or identity differs");
    if(s.op==="parallel"){const lanes=array(r.lanes,"lane results",16);if(lanes.length!==s.lanes.length)fail("lane result coverage incomplete");lanes.forEach((lr,i)=>{const l=result(lr,"lane"),ls=s.lanes[i]!;keys(l,["id","outcome","expectationMatched",l.outcome==="returned"?"value":"error"],[],"lane row");if(l.id!==ls.id||l.expectationMatched!==true||!matches(ls.expect,l))fail("lane expectation or identity differs");});eq(r.value,lanes,"parallel result");}
    rowById.set(r.id,r);
  });
  let acknowledgedClock=plan.clock!.startMs;
  host.forEach((h,index)=>{const a=expectedActions[index]!,ack=h.ack.result;
    if(a.op==="start-step"){const step=plan.steps.find(s=>s.id===a.stepId)!;if(step.op==="advance-time")acknowledgedClock+=step.milliseconds;eq(ack,{started:a.stepId},"start acknowledgement");}
    else if(a.op==="finish-step")eq(ack,rowById.get(a.stepId),"settlement acknowledgement");
    else if(a.op==="release")eq(ack,{released:a.gate},"gate acknowledgement");
    else if(a.op==="abort")eq(ack,{aborted:a.lane},"abort acknowledgement");
    else if(a.op==="advance-time"){acknowledgedClock+=a.milliseconds;eq(ack,{logicalTime:acknowledgedClock},"clock acknowledgement");}
  });
  const ports=new Map(source.installation.ports.map(p=>[p.id,p]));
  const timers=new Map<string,{due:number;state:"pending"|"fired"|"cancelled";stepId:string;laneId?:string}>(),gates=new Map<string,Row>(),lanes=new Map<string,Row>();
  const sequences=new Set<number>();let priorSequence=-1,priorTime=plan.clock!.startMs,clock=priorTime,stepIndex=0,active:InvocationPlan["steps"][number]|null=null,actionIndex=0;
  let advancingFrom:number|null=null;
  const seq=(value:unknown)=>{const n=integer(value,"sequence");if(sequences.has(n))fail("duplicate event sequence");sequences.add(n);return n;};
  const drain=()=>{if(advancingFrom!==null&&[...timers.values()].some(t=>t.state==="pending"&&t.due<=clock))fail("due timer omitted from advance");advancingFrom=null;};
  const nextAction=(event:Row)=>{if(!active||active.op!=="parallel")fail("schedule action outside parallel step");const action=active.schedule[actionIndex++];if(!action||event.kind!==`action-${action.op}`)fail("schedule action reordered or missing");
    for(const [key,value]of Object.entries(action))if(key!=="op")eq(event[key],value,`action ${key}`);
    if(action.op==="abort"&&!Object.hasOwn(action,"reason")&&Object.hasOwn(event,"reason"))fail("undeclared abort reason");};
  for(const raw of trace){const t=row(raw,"trace event");const n=seq(t.sequence);if(n<=priorSequence)fail("trace sequence reordered");priorSequence=n;
    if(!Number.isSafeInteger(t.logicalTime)||t.logicalTime<priorTime||t.logicalTime<interval.startMs||t.logicalTime>interval.endMs||t.logicalTime>clock)fail("event outside monotonic logical interval");priorTime=t.logicalTime;
    if(t.kind==="control-refused")fail("control refused");
    const optional=t.laneId===undefined?[]:["laneId"];
    const check=(fields:string[])=>keys(t,["sequence","kind","logicalTime","stepId",...fields],optional,"trace event");
    if(t.kind==="step-start") {drain();check(["op"]);if(active||plan.steps[stepIndex]?.id!==t.stepId||plan.steps[stepIndex]?.op!==t.op||t.logicalTime!==clock)fail("step start mismatch");active=plan.steps[stepIndex]!;actionIndex=0;continue;}
    if(!active)fail("event has no active declared step");
    const originEvent=["timer-created","timer-fired","timer-cancelled","timer-cancel-noop","gate-wait","gate-released"].includes(t.kind);
    const ownerStep=originEvent?plan.steps.slice(0,stepIndex+1).find(s=>s.id===t.stepId):active;
    if(!ownerStep||!originEvent&&t.stepId!==active.id)fail("event source step is unavailable");
    const laneSpec=ownerStep.op==="parallel"?ownerStep.lanes.find(l=>l.id===t.laneId):ownerStep.op==="call-export"&&t.laneId===undefined?ownerStep:null;
    if(t.laneId!==undefined&&!laneSpec)fail("event participant is undeclared");
    switch(t.kind){
      case "step-settled": {drain();check(["op","outcome","expectationMatched"]);const r=rowById.get(active.id)!;if(t.op!==active.op||t.outcome!==r.outcome||t.expectationMatched!==true||t.logicalTime!==clock||active.op==="parallel"&&actionIndex!==active.schedule.length)fail("step settlement lacks exact actions/result");const expected=active.op==="parallel"?active.lanes:active.op==="call-export"?[active]:[];if(expected.some(l=>!lanes.get(l.id)?.settled))fail("step settled before lanes");active=null;stepIndex++;break;}
      case "lane-start": {check(["lane"]);if(!laneSpec||t.lane!==laneSpec.id||lanes.has(t.lane)||t.logicalTime!==clock)fail("lane start invalid");lanes.set(t.lane,{stepId:active.id,settled:false});break;}
      case "lane-settled": {check(["lane","outcome",t.outcome==="returned"?"value":"error"]);const l=lanes.get(t.lane);if(!laneSpec||t.lane!==laneSpec.id||!l||l.settled)fail("lane settlement invalid");const r=rowById.get(active.id)!;eq(outcome(result(t,"lane event")),outcome(active.op==="parallel"?r.lanes.find((x:Row)=>x.id===t.lane):r),"lane event result");l.settled=true;break;}
      case "action-advance-time": {drain();check(["milliseconds","from","to"]);if(active.op==="parallel")nextAction(t);else if(active.op!=="advance-time"||actionIndex++!==0||t.milliseconds!==active.milliseconds)fail("undeclared time advance");if(t.from!==clock||t.logicalTime!==clock||t.to!==clock+t.milliseconds)fail("advance interval mismatch");advancingFrom=clock;clock=t.to;break;}
      case "action-release": {drain();check(["gate"]);nextAction(t);if(!gates.has(t.gate)||t.logicalTime!==clock)fail("release without pending gate");gates.get(t.gate)!.released=true;break;}
      case "action-abort": {drain();keys(t,["sequence","kind","logicalTime","stepId","lane"],["reason"],"abort event");nextAction(t);if(t.logicalTime!==clock)fail("abort clock mismatch");break;}
      case "gate-wait": {check(["gate"]);if(typeof t.gate!=="string"||gates.has(t.gate))fail("gate registration invalid");gates.set(t.gate,{stepId:t.stepId,laneId:t.laneId,released:false,sequence:t.sequence});break;}
      case "gate-released": {check(["gate"]);const g=gates.get(t.gate);if(!g?.released||g.stepId!==t.stepId||g.laneId!==t.laneId)fail("gate release mismatched");gates.delete(t.gate);break;}
      case "timer-created": {check(["timerId","portId","anchorSha256","dueTime"]);const p=ports.get(t.portId);if(!p||p.kind!=="setTimeout"||p.anchorSha256!==t.anchorSha256||!Number.isSafeInteger(t.dueTime)||Math.abs(t.dueTime)>8_640_000_000_000_000||t.dueTime!==t.logicalTime+p.delayMs!||t.timerId!==`${e.sessionId}:${timers.size+1}`||timers.has(t.timerId))fail("timer source/delay/identity mismatch");timers.set(t.timerId,{due:t.dueTime,state:"pending",stepId:t.stepId,...(t.laneId===undefined?{}:{laneId:t.laneId})});break;}
      case "timer-fired": {check(["timerId"]);const timer=timers.get(t.timerId);if(!timer||timer.state!=="pending"||advancingFrom===null||timer.due!==t.logicalTime||timer.due>clock||timer.stepId!==t.stepId||timer.laneId!==t.laneId)fail("timer firing is unavailable, duplicate or outside advance");const next=[...timers.entries()].filter(([,value])=>value.state==="pending"&&value.due<=clock).sort((a,b)=>a[1].due-b[1].due||a[0].localeCompare(b[0]))[0];if(next?.[0]!==t.timerId)fail("timer firing order differs from installed scheduler");timer.state="fired";break;}
      case "timer-cancelled": case "timer-cancel-noop": {check(["timerId","portId","anchorSha256"]);const p=ports.get(t.portId),timer=timers.get(t.timerId);if(!p||p.kind!=="clearTimeout"||p.anchorSha256!==t.anchorSha256||!timer||t.kind==="timer-cancelled"&&timer.state!=="pending"||t.kind==="timer-cancel-noop"&&timer.state==="pending")fail("timer cancellation mismatch");if(t.kind==="timer-cancelled")timer.state="cancelled";break;}
      default: fail("unsupported trace event cannot establish controlled coverage");
    }
  }
  if(active||stepIndex!==plan.steps.length||clock!==expectedEnd||gates.size||[...timers.values()].some(t=>t.state==="pending"))fail("terminal trace incomplete");
  const controlPorts=array(controls.ports,"control ports",1024),attempts=new Map<string,number>();
  for(const raw of calls){const c=row(raw,"dependency call"),a=seq(c.callSequence),b=seq(c.completionSequence);if(b<=a||!rowById.has(c.stageId))fail("dependency event interval invalid");const port=controlPorts.find(p=>p.id===c.controlId),operation=port?.operations?.[c.operation];if(!operation||operation.replay)fail("dependency operation unavailable in finite domain");const key=`${c.controlId}\0${c.operation}`,attempt=(attempts.get(key)??0)+1;attempts.set(key,attempt);if(c.attempt!==attempt)fail("retry attempt sequence mismatch");let configured=operation.outcomes[attempt-1];if(!configured)fail("control outcomes exhausted");if(configured.kind==="defer"){if(c.deferredGate!==configured.gate)fail("deferred gate mismatch");configured=configured.outcome;}else if(c.deferredGate!==undefined)fail("unexpected deferred gate");
    if(!["return","throw"].includes(configured.kind)||c.outcome!==configured.kind||c.calibration!==null)fail("unsupported or mismatched dependency outcome");if(configured.kind==="return")eq(c.value,configured.value,"dependency value");else eq(c.error,configured.error,"dependency error");
  }
  const ordered=[...sequences].sort((a,b)=>a-b);if(ordered.some((n,i)=>n!==i))fail("shared trace/dependency sequence has missing events");
  if(unsupportedSource.length||open.length)unproven("source scheduling authority or observed controls remain open; complete transcript reconstructed");
  return {kind:"VerifiedFiniteTemporalObservation",version:1,sessionId:e.sessionId,containerId:e.containerId,processIdentity:e.processIdentity,controlTraceDigest:digest(trace),controlsDigest:digest(context.controls),runnerDigest:e.runnerDigest,planDigest:e.planDigest,sourceInventoryDigest:source.sourceInventoryDigest,installationDigest:source.installationDigest,observationDigest:digest(obs),enforcementDigest:digest(e),participants,interval:{startMs:interval.startMs,endMs:interval.endMs},stepCount:rows.length,actionCount:host.length,timerCount:timers.size,dependencyCallCount:calls.length,scope:"exact-source-controls-participants-and-interval"};
}

export type VerifyCommandTemporalControl = (command: import("../contracts.js").CommandEvidence) => VerifiedTemporalControlObservation;
/** The callback is a trusted host composition seam, like verifyHostAttempt. It
 * must reread and verify the retained node/adapter/output membership before
 * returning the derived summary; a public summary is not a substitute. */
export function verifyCommandTemporalObservation(command: import("../contracts.js").CommandEvidence, verify: VerifyCommandTemporalControl | undefined):VerifiedTemporalControlObservation {
  if(typeof verify!=="function")fail("authenticated retained temporal evidence verifier is required");
  const provenance=command.boundaryProvenance;
  if(!provenance||provenance.adapter!=="node-export"||provenance.adapterVersion!==5||provenance.exportName!=="$scenario")fail("command is not a source-bound scenario");
  const {plan}=parseInvocationPlan(JSON.parse(provenance.argumentsJson));
  const observation=row(JSON.parse(command.stdout),"command observation"),summary=verify(command);
  if(summary?.kind!=="VerifiedFiniteTemporalObservation"||summary.version!==1||summary.scope!=="exact-source-controls-participants-and-interval")fail("retained verifier did not establish finite observation");
  if(!command.executionIsolation||command.executionIsolation.processIdentity!==summary.processIdentity)fail("command process identity differs from retained execution");
  eq(summary.planDigest,digest(plan),"command plan");eq(summary.observationDigest,digest(observation),"command observation");eq(summary.controlTraceDigest,digest(row(observation.value,"command observation value").controlTrace),"command control trace");
  eq(summary.participants,deriveInvocationPlanParticipants(plan),"command participants");
  // Current installed domain has exactly one selected source file; imports are
  // explicit unsupported authority, not silently missing source inventory.
  eq(summary.sourceInventoryDigest,digest([{path:provenance.boundaryPath,sourceDigest:`sha256:${provenance.boundarySha256}`}]),"command selected source");
  return summary;
}
