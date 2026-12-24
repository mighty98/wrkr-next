import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { z } from "zod";
import { validateGoCarrierFlowProjection, validateGoCarrierFlowUnit, walkGoCarrierFlowValues, walkGoCarrierFlowUnitValues, type GoDispatchCall, type GoDispatchTarget, type GoCarrierCallInput, type GoCarrierReference, type GoCarrierStep, type GoCarrierRange, type GoCarrierSource, type GoCarrierFlowUnit, type GoCarrierFlowValue, type GoCarrierFlowOrigin, type GoCarrierFlowProjection } from "@thewrkr/worlds/go-carrier-flow";
import { goEffectReferenceSchema, goEffectReferenceKey, type GoEffectView } from "./go-repository-effects.js";
export type { GoCarrierFlowUnit, GoCarrierFlowValue, GoCarrierFlowOrigin, GoCarrierFlowProjection } from "@thewrkr/worlds/go-carrier-flow";
export const goCarrierFlowProjectionSchema = z.unknown().transform((value,ctx):GoCarrierFlowProjection=>{try{return validateGoCarrierFlowProjection(value);}catch{ctx.addIssue({code:"custom",message:"Invalid bounded Go carrier-flow projection."});return z.NEVER;}});
const fail = (): never => { throw new Error("Go carrier flow differs from its source-bound authority or bounded control/carrier contract."); };
const contains = (outer: { startOffset: number; endOffset: number }, inner: { startOffset: number; endOffset: number }) => outer.startOffset <= inner.startOffset && outer.endOffset >= inner.endOffset;
const validRange = (item: GoCarrierRange) => item.endOffset > item.startOffset && item.endLine >= item.startLine && (item.endLine !== item.startLine || item.endColumn > item.startColumn && item.endColumn - item.startColumn === item.endOffset - item.startOffset);
const same = isDeepStrictEqual;
const refValid = (ref: z.infer<typeof goEffectReferenceSchema>) => ref.domain === "dependency" || ref.authority === "repository-effects";
export const goCarrierFlowUnitKey = (unit: Pick<GoCarrierFlowUnit, "owner" | "ref">) => JSON.stringify([unit.ref?.domain ?? "repository", unit.ref?.authority ?? "compiler", unit.owner]);

function carrierValues(unit:GoCarrierFlowUnit):GoCarrierFlowValue[] {return [...walkGoCarrierFlowUnitValues(unit)];}
const carrierPathPrefix=(a:readonly GoCarrierStep[],b:readonly GoCarrierStep[])=>a.length<=b.length&&a.every((step,index)=>same(step,b[index]));
/** Project an exact region before composing its aliases. Aggregate bases are
 * defaults for untouched regions; they are not aliases of replaced children. */
function projectCarrierValue(value:GoCarrierFlowValue,projection:GoCarrierFlowOrigin,slots:GoCarrierFlowUnit['slots']):GoCarrierFlowValue {
 const steps=projection.steps;
 const aggregate=value.aggregate;
 if(aggregate&&steps.length){
  const replacement=aggregate.overrides.find(item=>carrierPathPrefix(item.path,steps));
  if(replacement){const result=projectCarrierValue(replacement.value,{...projection,steps:steps.slice(replacement.path.length)},slots);return {...result,unknowns:[...new Set([...value.unknowns,...result.unknowns])]};}
 }
 const origins:GoCarrierFlowOrigin[]=[],unknowns=[...value.unknowns];
 for(const origin of value.origins){
  if(origin.role==='value-dependency'||projection.role==='value-dependency'){origins.push({...origin,role:'value-dependency'});continue;}
  if(origin.steps.length+steps.length>8){unknowns.push('carrier-composed-path-budget');continue;}
  origins.push({...origin,steps:[...origin.steps,...steps],crossedReference:origin.crossedReference||projection.crossedReference});
 }
 if(!aggregate)return {origins,unknowns};
 if(projection.role==='value-dependency')return {origins:[...origins,...aggregate.overrides.flatMap(item=>[...walkGoCarrierFlowValues(item.value)].flatMap(child=>child.origins.map(origin=>({...origin,role:'value-dependency' as const}))))],unknowns:[...new Set([...unknowns,...aggregate.overrides.flatMap(item=>[...walkGoCarrierFlowValues(item.value)].flatMap(child=>child.unknowns))])]};
 const children=aggregate.overrides.filter(item=>carrierPathPrefix(steps,item.path));
 if(!children.length)return {origins,unknowns};
 if(!steps.length)return {origins,unknowns,aggregate};
 const candidates=slots.filter(slot=>slot.type===aggregate.type).flatMap(parent=>slots.filter(child=>child.object.id===parent.object.id&&same(child.steps,[...parent.steps,...steps])));
 const types=new Set(candidates.map(item=>item.type));
 if(types.size!==1){
  // Preserve all dependencies if the projected aggregate's typed extent is not
  // retained. Do not fall back to a complete whole-base alias.
  return {origins:[...origins,...children.flatMap(item=>[...walkGoCarrierFlowValues(item.value)].flatMap(child=>child.origins.map(origin=>({...origin,role:'value-dependency' as const}))))],unknowns:[...new Set([...unknowns,'carrier-aggregate-projection-type-unavailable'])]};
 }
 return {origins,unknowns,aggregate:{type:[...types][0]!,overrides:children.map(item=>({path:item.path.slice(steps.length),value:item.value}))}};
}
function carrierReachable(unit:GoCarrierFlowUnit):Set<number> {
 const reached=new Set<number>(),pending=unit.flow.entry>=0?[unit.flow.entry]:[];
 while(pending.length){const id=pending.pop()!;if(reached.has(id))continue;const block=unit.flow.blocks[id];if(!block)fail();reached.add(id);pending.push(...block!.edges.map(edge=>edge.to));}
 return reached;
}
function carrierReturnBlocks(unit:GoCarrierFlowUnit):number[] {
 if(unit.flow.solverStatus!=='fixed-point'||unit.flow.unknowns.some(reason=>reason!=='carrier-call-effects-unavailable'))fail();
 const reached=carrierReachable(unit),returns:number[]=[];
 for(const id of reached){const block=unit.flow.blocks[id]!;if(block.kind==='exit'||block.kind==='unsupported'||block.edges.some(edge=>edge.kind==='unknown'))fail();if(block.kind==='return')returns.push(id);}
 returns.sort((a,b)=>a-b);if(!returns.length)fail();return returns;
}
function sameCarrierOwner(left:GoCarrierFlowUnit,right:GoCarrierFlowUnit):boolean {
 return Boolean(left.signature&&left.signature!=='unknown'&&right.signature&&right.signature!=='unknown'&&left.owner===right.owner&&left.path===right.path&&left.fileDigest===right.fileDigest&&left.declarationDigest===right.declarationDigest&&left.bodyDigest===right.bodyDigest&&same(left.declaration,right.declaration)&&same(left.body,right.body)&&(!left.entryId||!right.entryId||left.entryId===right.entryId)&&left.signature===right.signature&&left.receiverType===right.receiverType&&same(left.parameterTypes,right.parameterTypes)&&same(left.resultTypes,right.resultTypes));
}

const canonicalRows=(values:unknown[])=>values.map(value=>JSON.stringify(value)).sort();
function normalizedDispatch(value:GoCarrierFlowValue):unknown {const d=value.dispatch;return d?{kind:d.kind,nilPossible:d.nilPossible,unknowns:[...new Set(d.unknowns)].sort(),alternatives:canonicalRows(d.alternatives)}:null;}
function normalizedCarrier(value:GoCarrierFlowValue):unknown {return {origins:canonicalRows(value.origins),unknowns:[...new Set(value.unknowns)].sort(),aggregate:value.aggregate??null,dispatch:normalizedDispatch(value)};}
function contextFormal(slot:GoCarrierFlowUnit['slots'][number],target:GoCarrierFlowUnit,call:GoCarrierCallInput):{value:GoCarrierFlowValue;steps:GoCarrierStep[]}{
 const formal=slot.object;if(formal.kind!=='formal')return fail();
 if(formal.formalKind==='receiver'){if(!call.receiverLocation||slot.steps[0]?.kind!=='deref')fail();return {value:call.receiverLocation!.before,steps:slot.steps.slice(1)};}
 if(formal.formalKind!=='argument')fail();const actual=call.inputs.find(input=>input.formal.kind==='argument'&&input.formal.index===formal.index);if(!actual)fail();return {value:actual!.value,steps:slot.steps};
}
function dispatchProjection(value:GoCarrierFlowValue,steps:GoCarrierStep[]):GoCarrierFlowValue {
 if(!steps.length)return value;const patch=value.aggregate?.overrides.find(patch=>carrierPathPrefix(patch.path,steps));if(!patch)fail();return dispatchProjection(patch!.value,steps.slice(patch!.path.length));
}
function contextDispatchValue(template:GoCarrierFlowValue,target:GoCarrierFlowUnit,call:GoCarrierCallInput):GoCarrierFlowValue {
 const d=template.dispatch;if(!d)fail();const alternatives:NonNullable<GoCarrierFlowValue['dispatch']>['alternatives']=[],unknowns=[...d!.unknowns];let nilPossible=d!.nilPossible;
 for(const item of d!.alternatives){if(item.kind!=='formal'){alternatives.push(item);continue;}const slot=target.slots.find(slot=>slot.id===item.slot);if(!slot)fail();const actual=contextFormal(slot!,target,call),part=dispatchProjection(actual.value,actual.steps).dispatch;if(!part)fail();alternatives.push(...part!.alternatives);unknowns.push(...part!.unknowns);nilPossible||=part!.nilPossible;}
 const unique=new Map(alternatives.map(item=>[JSON.stringify(item),item]));return {origins:[],unknowns:[],dispatch:{kind:d!.kind,alternatives:[...unique.values()],unknowns:[...new Set(unknowns)].sort(),nilPossible}};
}
function contextCarrierValue(template:GoCarrierFlowValue,target:GoCarrierFlowUnit,call:GoCarrierCallInput,slots:GoCarrierFlowUnit['slots']):GoCarrierFlowValue {
 if(template.aggregate||template.dispatch)return {origins:[],unknowns:['dispatch-context-input-unavailable']};const origins:GoCarrierFlowOrigin[]=[],unknowns=[...template.unknowns];
 for(const origin of template.origins){const slot=target.slots.find(slot=>slot.id===origin.root);if(!slot||slot.object.kind!=='formal')return {origins:[],unknowns:['dispatch-context-input-unavailable']};const actual=contextFormal({...slot,steps:origin.steps},target,call);const part=projectCarrierValue(actual.value,{...origin,steps:actual.steps},slots);origins.push(...part.origins);unknowns.push(...part.unknowns);}
 return {origins:[...new Map(origins.map(origin=>[JSON.stringify(origin),origin])).values()],unknowns:[...new Set(unknowns)]};
}

/** Native acquisition binds typed selection/carrier premises. This verifier
 * checks their exact existing receipt joins, not new type or purity inference. */
export function verifyGoCarrierFlowUnit(unit: GoCarrierFlowUnit, context: {
  capabilityVersion?: 1|2|3|4|5|6|7|8;
  sourceDigests: Record<string, string>;
  symbol: (id: string) => { path: string; startLine: number; endLine: number; entryId?: string | undefined } | undefined;
  effect: (ref: z.infer<typeof goEffectReferenceSchema>) => GoEffectView | undefined;
  flowUnit: (ref: z.infer<typeof goEffectReferenceSchema>) => GoCarrierFlowUnit | undefined;
}): void {
  validateGoCarrierFlowUnit(unit,context.capabilityVersion??1);

  const flow = unit.flow;
  if (!validRange(unit.declaration) || !validRange(unit.body) || !contains(unit.declaration, unit.body) || flow.owner !== unit.owner || flow.path !== unit.path || flow.sourceDigest !== unit.fileDigest || flow.bodyDigest !== unit.bodyDigest) fail();
  if (unit.ref) {
    const effect = context.effect(unit.ref)?.effect;
    if (!refValid(unit.ref) || unit.ref.function !== unit.owner || !effect || effect.path !== unit.path || effect.fileDigest !== unit.fileDigest || effect.bodyDigest !== unit.declarationDigest || effect.startOffset !== unit.declaration.startOffset || effect.endOffset !== unit.declaration.endOffset || effect.receiver !== (unit.receiverType !== null) || effect.parameterCount !== unit.parameterTypes.length || effect.resultCount !== unit.resultTypes.length) fail();
  } else {
    const symbol = context.symbol(unit.owner);
    if (!symbol || symbol.path !== unit.path || context.sourceDigests[unit.path] !== unit.fileDigest || symbol.startLine !== unit.body.startLine || symbol.endLine !== unit.body.endLine || !unit.entryId || symbol.entryId !== unit.entryId) fail();
  }
  if (unit.ref?.domain === "repository" && context.sourceDigests[unit.path] !== unit.fileDigest) fail();
  if (unit.entryId && createHash("sha256").update(`${unit.path}:${unit.body.startOffset}`).digest("hex") !== unit.entryId) fail();
  if (flow.work.total !== flow.work.construction + flow.work.transfer || flow.work.total > flow.work.limit || flow.entry >= flow.blocks.length || flow.solverStatus === "fixed-point" && flow.entry < 0 || flow.solverStatus !== "fixed-point" && !flow.unknowns.length) fail();
  const slots = new Map(unit.slots.map(item => [item.id, item]));
  if (slots.size !== unit.slots.length) fail();
  for (const item of unit.slots) {
    if (item.object.kind !== "package" && item.object.owner !== unit.owner || !item.declaration && !item.unknowns.length || item.declaration && !validRange(item.declaration.source) || item.parent === item.id || item.parent !== null && !slots.has(item.parent)) fail();
    if (item.parent===null) {if(item.id!==item.object.id||item.steps.length)fail();}
    else {const parent=slots.get(item.parent)!;if(!same(parent.object,item.object)||!same(parent.declaration,item.declaration)||item.steps.length!==parent.steps.length+1||!same(item.steps.slice(0,-1),parent.steps))fail();}
    if (item.object.kind === "formal") {
      const obj = item.object, expected = obj.formalKind === "receiver" ? unit.receiverType : (obj.formalKind === "argument" ? unit.parameterTypes : unit.resultTypes)[obj.index ?? -1];
      if (obj.formalKind === "receiver" ? obj.index !== undefined : obj.index === undefined) fail();
      if (!item.steps.length && expected !== item.type) fail();
    }
    const seen = new Set<string>(); let parent: string | null = item.id;
    while (parent !== null) { if (seen.has(parent) || seen.size > 8) fail(); seen.add(parent); parent = slots.get(parent)?.parent ?? null; }
  }
  const localSource = (item: GoCarrierSource) => { if (!validRange(item) || item.path !== unit.path || item.fileDigest !== unit.fileDigest || !contains(unit.declaration, item)) fail(); };
  const calls = new Map<string,GoCarrierFlowUnit["callInputs"][number]>(), callsBySource=new Map<string,GoCarrierFlowUnit["callInputs"]>();
  for (const call of unit.callInputs) {
    localSource(call.source);
    const key=JSON.stringify([call.block,call.source.startOffset,call.source.endOffset]);
    if(calls.has(key)||call.block>=flow.blocks.length||!contains(flow.blocks[call.block]!,call.source)||!call.target&&!call.unknowns.length||call.receiverPassing==='unavailable'&&!call.unknowns.length)fail();
    const formals=new Set(call.inputs.map(input=>JSON.stringify(input.formal)));
    if(formals.size!==call.inputs.length||call.receiverPassing==='none'&&call.inputs.some(input=>input.formal.kind==='receiver'))fail();
    calls.set(key,call);const sourceKey=JSON.stringify([call.source.startOffset,call.source.endOffset]);callsBySource.set(sourceKey,[...(callsBySource.get(sourceKey)??[]),call]);
  }
  if((context.capabilityVersion??1)>=8)for(const call of unit.callInputs){
    const transfer=call.effectTransfer;
    if(!transfer)continue;
    const effect=context.effect(transfer.target)?.effect;
    if(!unit.ref||!refValid(transfer.target)||transfer.target.function!==call.target||!effect
      ||effect.id!==call.target||effect.status!=='verified'||effect.nonlocalState!==transfer.nonlocalState
      ||!['none','input-read-only'].includes(effect.nonlocalState)||effect.bodyDigest!==transfer.declarationDigest
      ||effect.reasons.length||effect.inputWrites.writes.length
      ||call.unknowns.length||call.receiverPassing==='unavailable'||call.receiverTransfer
      ||call.receiverDispatchTransfer||call.dispatchApplication)fail();
  }
  const checkValue = (item: GoCarrierFlowValue) => {
    for(const alternative of item.dispatch?.alternatives??[]){
      localSource(alternative.construction);
      if(alternative.kind==='formal'){const slot=slots.get(alternative.slot);if(!slot||slot.object.kind!=='formal'||slot.type!==alternative.type)fail();}
      else {if(alternative.declaration&&!validRange(alternative.declaration))fail();if(alternative.kind==='function'){if(alternative.receiverPassing==='none'&&alternative.receiver!==null||alternative.receiverPassing!=='none'&&alternative.receiver===null)fail();if(alternative.receiver)checkValue(alternative.receiver);}else checkValue(alternative.payload);}
    }
    if(item.aggregate)for(const origin of item.origins){
      if(origin.role==='value-dependency')continue;
      const root=slots.get(origin.root);
      if(origin.kind==='call-result'){
        // A qualified return may itself be copied and patched. Its declared
        // result type binds the base extent; alias meaning is checked below.
        const transfer=origin.call?.kind==='qualified-transfer'?origin.call.transfer:undefined;
        const target=transfer&&context.flowUnit(transfer);
        if(target&&transfer&&target.resultTypes[transfer.resultIndex]===origin.type){
          if(!origin.steps.length){if(origin.type!==item.aggregate.type)fail();}
          else if(!unit.slots.some(parent=>parent.type===origin.type&&unit.slots.some(child=>child.object.id===parent.object.id&&same(child.steps,[...parent.steps,...origin.steps])&&child.type===item.aggregate!.type)))fail();
        }else if(!item.unknowns.length)fail();
        continue;
      }
      const projected=root&&unit.slots.find(slot=>slot.object.id===root.object.id&&same(slot.steps,[...root.steps,...origin.steps]));
      if(!root||root.type!==origin.type||!projected||projected.type!==item.aggregate.type)fail();
    }
    if(item.aggregate)for(const override of item.aggregate.overrides){
      const parents=unit.slots.filter(slot=>slot.type===item.aggregate!.type&&slot.unknowns.length===0);
      const targets=parents.flatMap(parent=>unit.slots.filter(child=>child.object.id===parent.object.id&&same(child.steps,[...parent.steps,...override.path])&&child.unknowns.length===0));
      if(!targets.length||new Set(targets.map(slot=>slot.type)).size!==1)fail();
      if(override.value.aggregate&&override.value.aggregate.type!==targets[0]!.type)fail();
      // Source-bound typed slot chains are the authority for named array bounds
      // and field indices; never reconstruct them from an origin's text.
      checkValue(override.value);
    }
    const keys = new Set<string>();
    for (const origin of item.origins) {
      const key = JSON.stringify(origin); if (keys.has(key) || !validRange(origin.declaration)) fail(); keys.add(key);
      if (origin.kind !== "call-result") {
        const bound = slots.get(origin.root);
        if (origin.call !== null || !bound?.declaration || bound.object.kind !== origin.kind || bound.declaration.path !== origin.declaration.path || bound.declaration.fileDigest !== origin.declaration.fileDigest || !same(bound.declaration.source, (({path:_path,fileDigest:_digest,...r})=>r)(origin.declaration))) fail();
      } else {
        if (!origin.call) fail();
        const call = origin.call!;
        const callSource=call.kind==='native-call'?call.native.callSource:call.transfer.callSource;
        const recorded=callsBySource.get(JSON.stringify([callSource.startOffset,callSource.endOffset]))??[];
        if(!recorded.length)fail();
        if (call.kind === "native-call") {
          localSource(call.native.callSource);
          if (!recorded.some(input=>input.target===call.native.function&&input.signature===call.native.signature))fail();
          if (!call.native.function && !call.native.unknowns.length || !item.unknowns.includes("carrier-call-transfer-unavailable") || !same(origin.declaration, call.native.callSource)) fail();
        } else {
          const transfer = call.transfer, effect = context.effect(transfer)?.effect;
          localSource(transfer.callSource);
          if (!unit.ref || !refValid(transfer) || !effect || effect.bodyDigest !== transfer.bodyDigest || effect.resultCount === null || transfer.resultIndex >= effect.resultCount || !same(origin.declaration, transfer.callSource)) fail();
          if (transfer.transferWitness.kind === "alias-index") {
            const alias = effect!.resultAliases.aliases[transfer.transferWitness.index];
            if (!alias || alias.resultSteps.length || alias.via || !item.unknowns.includes("carrier-call-alias-alternatives-unavailable") || alias.resultIndex !== transfer.resultIndex || !recorded.some(input=>input.target===transfer.function&&input.inputs.some(actual=>same(actual.formal,alias.root)))) fail();
          } else if(transfer.transferWitness.kind==='flow-return') {
            const target = context.flowUnit(transfer);
            if (!target || target.declarationDigest !== transfer.bodyDigest || !target.flow.returns.some(result => result.block === (transfer.transferWitness.kind === "flow-return" ? transfer.transferWitness.block : -1) && result.values[transfer.resultIndex] !== undefined)) fail();
          } else {
            const witness=transfer.transferWitness,target=context.flowUnit(transfer);
            if((context.capabilityVersion??1)<3||witness.signature==='unknown'||!target?.signature||target.signature==='unknown'||target.declarationDigest!==transfer.bodyDigest||target.bodyDigest!==witness.bodyDigest||target.signature!==witness.signature||effect!.status!=='verified'||!['none','input-read-only'].includes(effect!.nonlocalState)||effect!.reasons.length||effect!.inputWrites.writes.length)fail();
            if(!same(carrierReturnBlocks(target!),witness.blocks)||!recorded.some(call=>call.target===transfer.function&&call.signature===witness.signature))fail();
            for(const block of witness.blocks){const result=target!.flow.returns.find(result=>result.block===block)?.values[transfer.resultIndex];if(!result||result.unknowns.length)fail();}
          }
        }
      }
    }
  };
  const checkDispatch=(dispatch:GoDispatchCall)=>{checkValue(dispatch.value);for(const alternative of dispatch.alternatives){
    localSource(alternative.construction);if(alternative.declaration&&!validRange(alternative.declaration))fail();const formals=new Set(alternative.inputs.map(input=>JSON.stringify(input.formal)));if(formals.size!==alternative.inputs.length||alternative.receiverPassing==='none'&&alternative.inputs.some(input=>input.formal.kind==='receiver')||alternative.receiverPassing!=='none'&&!alternative.inputs.some(input=>input.formal.kind==='receiver'))fail();for(const input of alternative.inputs)checkValue(input.value);
  }};
  if((context.capabilityVersion??1)>=7)for(const call of unit.callInputs){if(call.dispatch){checkDispatch(call.dispatch);const d=call.dispatch;
    for(const alternative of d.alternatives){if(!same(alternative.inputs.filter(input=>input.formal.kind==='argument'),call.inputs.filter(input=>input.formal.kind==='argument').map(input=>({formal:input.formal,value:input.value}))))fail();
      const membership=d.value.dispatch;
      if(d.kind!=='interface'){const original=membership?.alternatives.find(item=>item.kind==='function'&&item.target===alternative.target&&same(item.construction,alternative.construction));if(!original||original.kind!=='function'||!same(original.receiver,alternative.inputs.find(input=>input.formal.kind==='receiver')?.value??null))fail();}
      else if(!contains(call.source,alternative.construction)||!membership?.alternatives.some(item=>item.kind==='concrete'&&same(item.payload,alternative.inputs.find(input=>input.formal.kind==='receiver')?.value)))fail();
    }
  }for(const applied of call.dispatchApplication?.calls??[])checkDispatch(applied.dispatch);}
  if((context.capabilityVersion??1)>=6){
    const normalExits=(target:GoCarrierFlowUnit)=>[...carrierReachable(target)].filter(id=>['return','exit'].includes(target.flow.blocks[id]!.kind)).sort((a,b)=>a-b);
    for(const post of [unit.receiverPoststate,unit.receiverDispatchPoststate])if(post){
      const receiver=slots.get(post.receiverSlot);
      if(receiver?.object.kind!=='formal'||receiver.object.formalKind!=='receiver'||receiver.parent!==null||unit.receiverType!==`*${post.pointeeType}`||receiver.type!==unit.receiverType)fail();
      const exits=normalExits(unit);
      if(post.coverage==='complete'&&(!exits.length||!same(post.exits.map(exit=>exit.block),exits)))fail();
      for(const exit of post.exits){if(!exits.includes(exit.block))fail();checkValue(exit.value);if(exit.value.aggregate&&exit.value.aggregate.type!==post.pointeeType)fail();}
    }
    for(const call of unit.callInputs){
      const location=call.receiverLocation,transfer=call.receiverTransfer;
      if(location){
        localSource(location.source);localSource(location.identifier);
        if(!contains(call.source,location.source)||!contains(location.source,location.identifier))fail();
        const root=slots.get(location.slot),projected=root&&unit.slots.find(slot=>slot.object.id===root.object.id&&same(slot.steps,[...root.steps,...location.path]));
        if(root?.object.kind!=='local'||root.parent!==null||!projected||projected.type!==location.pointeeType||!call.inputs.some(input=>input.formal.kind==='receiver'))fail();
        if(location.coverage==='complete'&&(root!.unknowns.length||projected!.unknowns.length))fail();
        checkValue(location.before);
      }
      if(transfer){
        const target=context.flowUnit(transfer.target),effect=context.effect(transfer.target)?.effect;
        if(!unit.ref||!refValid(transfer.target)||!target||!effect||target.declarationDigest!==transfer.declarationDigest||effect.bodyDigest!==transfer.declarationDigest||target.bodyDigest!==transfer.bodyDigest||target.signature!==transfer.signature||target.receiverType!==`*${location!.pointeeType}`||target.receiverPoststate?.coverage!=='complete'||target.receiverPoststate.pointeeType!==location!.pointeeType)fail();
        if(!same(transfer.exits,target!.receiverPoststate!.exits.map(exit=>exit.block))||!same(transfer.exits,normalExits(target!)))fail();
      }
    }
  }
  if((context.capabilityVersion??1)>=7){
    const post=unit.receiverDispatchPoststate;
    if(post&&(!unit.receiverPoststate||!same(post.exits,unit.receiverPoststate.exits)||post.receiverSlot!==unit.receiverPoststate.receiverSlot||post.pointeeType!==unit.receiverPoststate.pointeeType))fail();
    for(const call of unit.callInputs){
      for(const transfer of [call.receiverDispatchTransfer,call.dispatchApplication])if(transfer){const target=context.flowUnit(transfer.target),effect=context.effect(transfer.target)?.effect,location=call.receiverLocation;
       if(!unit.ref||!refValid(transfer.target)||!target||!effect||!location||location.coverage!=='complete'||target.declarationDigest!==transfer.declarationDigest||effect.bodyDigest!==transfer.declarationDigest||target.bodyDigest!==transfer.bodyDigest||target.signature!==transfer.signature||target.signature==='unknown'||target.receiverType!==`*${location.pointeeType}`)fail();
       if(transfer===call.receiverDispatchTransfer){const post=target!.receiverDispatchPoststate;if(!post||post.coverage!=='complete'||post.pointeeType!==location!.pointeeType||!same(call.receiverDispatchTransfer!.exits,post.exits.map(exit=>exit.block)))fail();}
      }
      if(call.dispatchApplication){const application=call.dispatchApplication,target=context.flowUnit(application.target)!;
        if(target.flow.solverStatus!=='fixed-point'||target.flow.unknowns.some(reason=>reason!=='carrier-call-effects-unavailable')||target.callInputs.length!==application.calls.length||target.flow.stores.some(store=>!['direct','internal'].includes(store.kind)))fail();
        for(const applied of application.calls){const inner=target.callInputs.find(item=>item.block===applied.block&&same(item.source,applied.source));if(!inner?.dispatch||inner.target!==null)fail();
          for(const input of inner!.inputs)for(const value of walkGoCarrierFlowValues(input.value))for(const origin of value.origins){const slot=target.slots.find(slot=>slot.id===origin.root);if(slot?.object.kind==='formal'&&slot.object.formalKind==='receiver')fail();}
          const expected=contextDispatchValue(inner!.dispatch!.value,target,call);
          if(!same(normalizedDispatch(expected),normalizedDispatch(applied.dispatch.value)))fail();
          const candidates=expected.dispatch?.alternatives??[];
          if(applied.dispatch.coverage==='complete'&&(expected.dispatch?.unknowns.length||expected.dispatch?.nilPossible||candidates.some(item=>item.kind!=='function'||item.receiver!==null)||candidates.length!==applied.dispatch.alternatives.length))fail();
          for(const alternative of applied.dispatch.alternatives){const item=candidates.find(item=>item.kind==='function'&&item.target===alternative.target&&same(item.construction,alternative.construction));if(!item||item.kind!=='function'||item.signature!==alternative.signature||!same(item.declaration,alternative.declaration)||alternative.receiverPassing!=='none'||alternative.inputs.length!==inner!.inputs.length)fail();
            for(const input of alternative.inputs){const original=inner!.inputs.find(item=>same(item.formal,input.formal));if(!original)fail();const expected=contextCarrierValue(original!.value,target,call,unit.slots);if(!same(normalizedCarrier(expected),normalizedCarrier(input.value)))fail();}
          }
        }
      }
    }
  }
  for(const call of unit.callInputs)for(const input of call.inputs)checkValue(input.value);
  for (const [id, item] of flow.blocks.entries()) {
    if (item.id !== id || item.endOffset <= item.startOffset || !contains(unit.body, item) || item.edges.some(edge => edge.to >= flow.blocks.length)) fail();
    if ((item.kind === "return" || item.kind === "exit") && item.edges.length || item.kind === "unsupported" && !flow.unknowns.length) fail();
  }
  const internalSlot=(id:string,where:GoCarrierSource)=>{const m=/^\$range:(\d+)$/u.exec(id),block=m&&flow.blocks[Number(m[1])];return Boolean(block&&block.kind==='range-next'&&contains(block,where));};
  const seenUses = new Set<string>();
  for (const item of flow.uses) {
    localSource(item.source); const key = JSON.stringify([item.block,item.slot,item.startOffset,item.endOffset]);
    if (seenUses.has(key) || item.block >= flow.blocks.length || !slots.has(item.slot) && !internalSlot(item.slot,item.source) || item.startOffset !== item.source.startOffset || item.endOffset !== item.source.endOffset) fail();
    seenUses.add(key); checkValue(item.value);
  }
  const seenReturns = new Set<number>();
  for (const item of flow.returns) {
    if (seenReturns.has(item.block) || flow.blocks[item.block]?.kind !== "return" || item.values.length !== unit.resultTypes.length) fail();
    seenReturns.add(item.block); item.values.forEach(checkValue);
  }
  for (const item of flow.stores) {
    localSource(item.lhs); item.rhs.forEach(localSource); checkValue(item.value); checkValue(item.location.address);
    if (item.block >= flow.blocks.length || item.before.block !== item.block || item.after.block !== item.block || item.before.phase !== "before" || item.after.phase !== "after" || item.rhsIndex >= item.rhs.length || item.rhsIndex < 0 && item.rhs.length || item.location.parent && !slots.has(item.location.parent)) fail();
    if(item.kind==='internal'&&!slots.has(item.location.slot)&&!internalSlot(item.location.slot,item.lhs))fail();
    if(item.location.update==='strong-local'&&slots.get(item.location.slot)?.object.kind==='package')fail();
    if (item.kind === "direct" && (!slots.has(item.location.slot) || item.location.ordering !== "direct-slot") || item.kind === "shared" && item.location.update === "strong-local" || item.kind === "unavailable" && !item.location.address.unknowns.length) fail();
    if (item.location.ordering === "unavailable" && !item.location.address.unknowns.length) fail();
  }
}

export function verifyGoCarrierFlowProjection(value: GoCarrierFlowProjection, context: Parameters<typeof verifyGoCarrierFlowUnit>[1] & { inventoryDigest:string; dependencyInventoryDigest:string; repositoryInventoryDigest:string }): void {
  validateGoCarrierFlowProjection(value);
  if(value.compilerFactsDigest!==context.inventoryDigest||value.dependencyInventoryDigest!==context.dependencyInventoryDigest||value.repositoryInventoryDigest!==context.repositoryInventoryDigest)fail();
  const all = value.sources.flatMap(source=>source.units), units = new Map(all.map(unit=>[goCarrierFlowUnitKey(unit),unit]));
  if(units.size!==all.length)fail();
  const flowUnit=(ref:z.infer<typeof goEffectReferenceSchema>)=>units.get(goCarrierFlowUnitKey({owner:ref.function,ref}));
  for(const source of value.sources){
    const omitted=new Set(source.native?.omittedUnits.map(item=>goCarrierFlowUnitKey(item))??[]);
    if(omitted.size!==source.native?.omittedUnits.length&&source.native)fail();
    let retainedWork=0;
    for(const unit of source.units){if(omitted.has(goCarrierFlowUnitKey(unit)))fail();verifyGoCarrierFlowUnit(unit,{...context,flowUnit,capabilityVersion:source.native?.version??1});retainedWork+=unit.flow.work.total;}
    if(retainedWork>(source.native?.work.total??0))fail();
  }
  for(const unit of all)for(const call of unit.callInputs)for(const dispatch of [call.dispatch,...(call.dispatchApplication?.calls??[]).map(item=>item.dispatch)])if(dispatch?.coverage==='complete')for(const alternative of dispatch.alternatives){
    const declaration=alternative.declaration;
    if(!declaration||!all.some(target=>target.owner===alternative.target&&target.fileDigest===declaration.fileDigest&&target.path===declaration.path&&contains(target.declaration,declaration)&&target.signature===alternative.signature&&target.signature!=='unknown'))fail();
    if(dispatch.kind==='interface'&&!dispatch.value.dispatch?.alternatives.some(item=>item.kind==='concrete'&&same(item.payload,alternative.inputs.find(input=>input.formal.kind==='receiver')?.value)&&all.some(target=>target.owner===alternative.target&&target.receiverType===item.type&&target.path===declaration!.path&&target.fileDigest===declaration!.fileDigest)))fail();
  }
  const visiting=new Set<string>(),depths=new Map<string,number>();
  const depth=(unit:GoCarrierFlowUnit):number=>{const key=goCarrierFlowUnitKey(unit),known=depths.get(key);if(known!==undefined)return known;if(visiting.has(key))fail();visiting.add(key);let result=0;for(const call of unit.callInputs)for(const transfer of [call.receiverTransfer,call.receiverDispatchTransfer,call.dispatchApplication]){if(!transfer)continue;const child=flowUnit(transfer.target);if(!child)fail();result=Math.max(result,1+depth(child!));if(result>16)fail();}for(const value of carrierValues(unit))for(const origin of value.origins){if(origin.call?.kind!=='qualified-transfer'||origin.call.transfer.transferWitness.kind!=='flow-returns')continue;const child=flowUnit(origin.call.transfer);if(!child)fail();result=Math.max(result,1+depth(child!));if(result>16)fail();}visiting.delete(key);depths.set(key,result);return result;};
  for(const unit of all)depth(unit);
}

interface SourceBytes {content:Buffer;starts:number[];bytes:number}
export function verifyGoCarrierFlowSources(value: GoCarrierFlowProjection, context: {
  source:(path:string)=>SourceBytes|undefined;
  sourceDigest:(path:string)=>string|undefined;
  ownerExtent:(unit:GoCarrierFlowUnit)=>{startOffset:number;endOffset:number;bodyOffset:number}|undefined;
  formal:(unit:GoCarrierFlowUnit,kind:'receiver'|'argument'|'result',index:number|undefined,offset:number)=>boolean;
}):void {
  const checkRange=(path:string,range:GoCarrierRange)=>{
    const bytes=context.source(path);if(!bytes||!validRange(range))fail();
    for(const [offset,line,column]of [[range.startOffset,range.startLine,range.startColumn],[range.endOffset,range.endLine,range.endColumn]] as const){
      if(offset>bytes!.bytes||bytes!.starts[line-1]===undefined||bytes!.starts[line-1]!+column-1!==offset||bytes!.starts[line]!==undefined&&offset>=bytes!.starts[line]!||offset<bytes!.bytes&&(bytes!.content[offset]!&0xc0)===0x80)fail();
    }
    return bytes!.content.subarray(range.startOffset,range.endOffset);
  };
  for(const unit of value.sources.flatMap(source=>source.units)){
    // External file bytes remain under their admitted native source receipts.
    // A path collision with a repository file does not change that authority.
    if(unit.ref?.domain==='dependency')continue;
    if(context.sourceDigest(unit.path)!==unit.fileDigest)fail();
    const declaration=checkRange(unit.path,unit.declaration),body=checkRange(unit.path,unit.body),extent=context.ownerExtent(unit);
    if(!extent||extent.startOffset!==unit.declaration.startOffset||extent.endOffset!==unit.declaration.endOffset||extent.bodyOffset!==unit.body.startOffset||body[0]!==123||body.at(-1)!==125||`sha256:${createHash('sha256').update(declaration).digest('hex')}`!==unit.declarationDigest||`sha256:${createHash('sha256').update(body).digest('hex')}`!==unit.bodyDigest)fail();
    for(const slot of unit.slots){
      const d=slot.declaration;if(!d)continue;
      if(slot.object.kind!=='package'&&(d.path!==unit.path||d.fileDigest!==unit.fileDigest))fail();
      if(context.sourceDigest(d.path)!==d.fileDigest)continue;
      const token=checkRange(d.path,d.source).toString('utf8');
      if(!/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(token)||token==='_')fail();
      if(slot.object.kind==='package'){if(!slot.object.id.endsWith(`#var:${token}`))fail();}
      else{
        if(slot.object.id.slice(slot.object.id.indexOf('#'))!==`#object:${d.path}:${d.source.startOffset}`)fail();
        if(slot.object.kind==='formal') {if(!context.formal(unit,slot.object.formalKind,slot.object.index,d.source.startOffset))fail();}
        else if(!contains(unit.body,d.source))fail();
      }
    }
    const source=(range:GoCarrierSource)=>{if(range.path!==unit.path||range.fileDigest!==unit.fileDigest)fail();checkRange(unit.path,range);};
    const dispatchDeclaration=(item:GoCarrierSource|null,name:string)=>{if(!item)return;if(context.sourceDigest(item.path)!==item.fileDigest)fail();const token=checkRange(item.path,item).toString('utf8');if(!/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(token)||!name.endsWith(token))fail();};
    const value=(root:GoCarrierFlowValue)=>{for(const item of walkGoCarrierFlowValues(root)){for(const origin of item.origins)if(origin.call){source(origin.call.kind==='native-call'?origin.call.native.callSource:origin.call.transfer.callSource);}for(const alternative of item.dispatch?.alternatives??[]){source(alternative.construction);if(alternative.kind!=='formal')dispatchDeclaration(alternative.declaration,alternative.kind==='function'?alternative.target:alternative.type);}}};
    for(const root of carrierValues(unit))value(root);
    for(const call of unit.callInputs){source(call.source);for(const alternative of [call.dispatch,...(call.dispatchApplication?.calls??[]).map(item=>item.dispatch)].flatMap(item=>item?.alternatives??[])){source(alternative.construction);dispatchDeclaration(alternative.declaration,alternative.target);for(const input of alternative.inputs)value(input.value);}for(const input of call.inputs)value(input.value);if(call.receiverLocation){const location=call.receiverLocation;source(location.source);source(location.identifier);const slot=unit.slots.find(slot=>slot.id===location.slot);if(!slot?.declaration||checkRange(location.identifier.path,location.identifier).toString('utf8')!==checkRange(slot.declaration.path,slot.declaration.source).toString('utf8'))fail();value(location.before);}}
    for(const exit of unit.receiverPoststate?.exits??[])value(exit.value);
    for(const use of unit.flow.uses){source(use.source);value(use.value);}
    for(const store of unit.flow.stores){source(store.lhs);store.rhs.forEach(source);value(store.value);value(store.location.address);}
    for(const result of unit.flow.returns)result.values.forEach(value);
  }
}

export const goCarrierFlowInputKey=(site:{owner:string;path:string;target:string;startOffset:number;endOffset:number},actualIndex:number)=>JSON.stringify([site.owner,site.path,site.target,site.startOffset,site.endOffset,actualIndex]);
export const goCarrierFlowStoreKey=(owner:string,path:string,startOffset:number,endOffset:number)=>JSON.stringify([owner,path,startOffset,endOffset]);
/** Each possible origin is retained. Coverage means only that this exact
 * carrier-input/store point has source-bound package origins; it is never
 * absence authority for evaluation, callees, unselected owners or control. */
export interface GoCarrierDispatchSite {
 owner:string;path:string;source:GoCarrierSource;complete:boolean;targets:string[];
 alternatives:{target:string;signature:string;construction:GoCarrierSource;declaration:GoCarrierSource|null;receiverPassing:GoDispatchTarget['receiverPassing'];inputs:GoDispatchTarget['inputs'];declarations:{owner:string;ref:GoCarrierReference|null;path:string;fileDigest:string;declaration:GoCarrierRange;declarationDigest:string;bodyDigest:string;signature:string}[]}[];
 application?:{target:GoCarrierReference;declarationDigest:string;bodyDigest:string;signature:string;innerSource:GoCarrierSource;innerBlock:number};
}

export function materializeGoCarrierFlow(value:GoCarrierFlowProjection,context:{
 node:(key:string,label:string,path:string)=>string;
 edge:(kind:'references'|'reads'|'writes'|'may-alias',from:string,to:string,path:string)=>void;
 unknown:(node:string,path:string,reason:string)=>void;
 owner:(unit:GoCarrierFlowUnit)=>string;
 packageState:(id:string,declaration:GoCarrierSource,path:string)=>string|undefined;
 effect:(ref:z.infer<typeof goEffectReferenceSchema>,target:string,path:string)=>void;
 getEffect:(ref:z.infer<typeof goEffectReferenceSchema>)=>GoEffectView|undefined;
 sites:readonly {owner:string;path:string;target:string;startOffset:number;endOffset:number;inputs:readonly {actualIndex:number;storage:string;formal:{kind:'receiver'}|{kind:'argument';index:number}}[]}[];
}):{inputOrigins:Map<string,{packages:string[];complete:boolean}>;coveredStores:Set<string>;dispatchSites:Map<string,GoCarrierDispatchSite>} {
 let compositionWork=0;
 const inputOrigins=new Map<string,{packages:string[];complete:boolean}>(),coveredStores=new Set<string>(),dispatchSites=new Map<string,GoCarrierDispatchSite>();
 const capabilityVersions=new Map(value.sources.flatMap(source=>source.units.map(unit=>[unit,source.native?.version??1] as const)));
 const units=value.sources.flatMap(source=>source.units),byOwner=new Map<string,GoCarrierFlowUnit>();
 // Prefer compiler point observations for local caller joins. Qualified units
 // retain their independent invocation/source provenance and are not merged.
 for(const unit of units)if(!byOwner.has(unit.owner)||unit.ref===null)byOwner.set(unit.owner,unit);
 const sites=new Map(context.sites.map(site=>[JSON.stringify([site.owner,site.path,site.target,site.startOffset,site.endOffset]),site]));
 const frontier=(node:string,path:string,reason:string)=>context.unknown(node,path,`Go carrier provenance: ${reason}. Evaluation, call effects and control obligations remain independent.`);
 for(const unit of units){
  const prefix=goCarrierFlowUnitKey(unit),path=unit.path,owner=context.owner(unit),slots=new Map(unit.slots.map(slot=>[slot.id,slot]));
  const callsBySource=new Map<string,GoCarrierFlowUnit['callInputs']>();
  for(const call of unit.callInputs){const key=JSON.stringify([call.source.startOffset,call.source.endOffset]);callsBySource.set(key,[...(callsBySource.get(key)??[]),call]);}
  const pointNodes=new Map<number,string>();
  const reachable=new Set<number>(),pending=unit.flow.entry>=0?[unit.flow.entry]:[];
  while(pending.length){const id=pending.pop()!;if(reachable.has(id))continue;reachable.add(id);pending.push(...unit.flow.blocks[id]!.edges.map(edge=>edge.to));}
  const make=(key:string,label:string,sourcePath=path)=>context.node(`${prefix}:${key}`,label,sourcePath);
  for(const block of unit.flow.blocks){if(!reachable.has(block.id))continue;const node=make(`block:${block.id}`,`Go carrier ${unit.owner} ${block.kind} at bytes ${block.startOffset}:${block.endOffset}`);pointNodes.set(block.id,node);context.edge('references',node,owner,path);}
  for(const block of unit.flow.blocks){const from=pointNodes.get(block.id);if(!from)continue;for(const edge of block.edges){const to=pointNodes.get(edge.to);if(to)context.edge('references',from,to,path);}}
  if(unit.ref)context.effect(unit.ref,owner,path);
  for(const reason of unit.flow.unknowns)frontier(owner,path,reason);
  if(unit.flow.solverStatus!=='fixed-point')frontier(owner,path,`owner solution is ${unit.flow.solverStatus}`);
  type Frame={unit:GoCarrierFlowUnit;caller?:Frame;actuals?:Map<string,GoCarrierFlowUnit['callInputs'][number]['inputs'][number]>};
  const formalKey=(formal:{kind:string;index?:number})=>`${formal.kind}:${formal.index??''}`;
  const rootFrame:Frame={unit};
  function materialize(item:GoCarrierFlowValue,key:string,target:string,sharedAddress=false,requirePackage=false,depth=0,frame:Frame=rootFrame):{packages:string[];complete:boolean}{
   if(item.dispatch){
    for(const reason of item.dispatch.unknowns)frontier(target,path,reason);
    for(const [i,alternative]of item.dispatch.alternatives.entries()){if(alternative.kind==='function'&&alternative.receiver)materialize(alternative.receiver,`${key}:capture:${i}`,target,false,false,depth+1,frame);else if(alternative.kind==='concrete')materialize(alternative.payload,`${key}:payload:${i}`,target,false,false,depth+1,frame);}
   }
   if(item.aggregate){
    // Reading a copied aggregate depends on its base and replacements. A whole
    // aggregate cannot authorize alias closure without an exact selected region.
    const base={origins:item.origins.map(origin=>({...origin,role:'value-dependency' as const})),unknowns:item.unknowns};
    const dependencies=materialize(base,`${key}:aggregate-base`,target,false,false,depth+1,frame);
    const packages=new Set(dependencies.packages);
    for(const [index,override]of item.aggregate.overrides.entries()){
     const child=materialize(override.value,`${key}:aggregate-region:${index}`,target,false,false,depth+1,frame);
     for(const id of child.packages)packages.add(id);
    }
    if(sharedAddress||requirePackage)frontier(target,frame.unit.path,'aggregate alias requires an exact typed region projection');
    return {packages:[...packages].sort(),complete:false};
   }
   const activePath=frame.unit.path,activeSlots=new Map(frame.unit.slots.map(slot=>[slot.id,slot]));
   const activeCalls=frame.unit===unit?callsBySource:new Map<string,GoCarrierFlowUnit['callInputs']>();
   if(frame.unit!==unit)for(const call of frame.unit.callInputs){const sourceKey=JSON.stringify([call.source.startOffset,call.source.endOffset]);activeCalls.set(sourceKey,[...(activeCalls.get(sourceKey)??[]),call]);}
   const project=(value:GoCarrierFlowValue,projection:GoCarrierFlowOrigin)=>projectCarrierValue(value,projection,frame.unit.slots);
   const packages=new Set<string>();if(depth>((capabilityVersions.get(unit)??1)>=3?16:15)||++compositionWork>8192){frontier(target,path,'bounded carrier composition frontier');return {packages:[],complete:false};}let complete=item.unknowns.length===0&&item.origins.length>0;
   for(const reason of item.unknowns)frontier(target,path,reason);
   for(const [index,origin]of item.origins.entries()){
    const dependencyOnly=origin.role==='value-dependency';
    const node=make(`${key}:origin:${index}`,`Go possible ${origin.kind} carrier ${origin.root} ${JSON.stringify(origin.steps)}`,activePath);
    context.edge('references',node,target,path);
    if(origin.kind==='package'){
     const object=activeSlots.get(origin.root)?.object;const packageId=object?.kind==='package'?object.id:undefined;const state=packageId?context.packageState(packageId,origin.declaration,activePath):undefined;
     if(!state){complete=false;frontier(node,path,`package origin ${origin.root} lacks retained state authority`);}
     else{if(!dependencyOnly)packages.add(packageId!);context.edge('references',state,node,path);if(dependencyOnly)context.edge('reads',state,node,path);
      // A copied scalar/header by itself is not a write to its original
      // aggregate. Only the typed crossed-reference address authorizes this
      // possible backing-store relation, with the path kept in a distinct node.
      if(!dependencyOnly&&sharedAddress&&origin.crossedReference){context.edge('may-alias',node,state,path);context.edge('may-alias',state,node,path);}
      if(!dependencyOnly&&sharedAddress&&!origin.crossedReference)complete=false;
     }
    }else if(origin.kind==='call-result'){
     let composed=false,resolvedComplete=false;
     if(origin.call?.kind==='qualified-transfer'){
      const transfer=origin.call.transfer;context.effect(transfer,node,activePath);
      const effect=context.getEffect(transfer)?.effect;
      const matchingCalls=(activeCalls.get(JSON.stringify([transfer.callSource.startOffset,transfer.callSource.endOffset]))??[]).filter(call=>call.target===transfer.function&&call.signature===(transfer.transferWitness.kind==='flow-returns'?transfer.transferWitness.signature:call.signature));
      if(effect&&transfer.transferWitness.kind==='flow-returns'){
       const targetUnit=units.find(candidate=>candidate.ref&&goCarrierFlowUnitKey(candidate)===goCarrierFlowUnitKey({owner:transfer.function,ref:transfer}));
       if(targetUnit){
        resolvedComplete=matchingCalls.length>0;
        for(const call of matchingCalls){
         const transferNode=make(`${key}:origin:${index}:returns:${call.block}`,`Go qualified complete return alternatives ${transfer.resultIndex} from ${transfer.function}`,targetUnit.path);
         context.edge('references',transferNode,node,activePath);context.edge('references',context.owner(targetUnit),transferNode,targetUnit.path);
         for(const reason of call.unknowns)frontier(transferNode,activePath,reason);
         if(call.unknowns.length||call.receiverPassing==='unavailable')resolvedComplete=false;
         const childFrame:Frame={unit:targetUnit,caller:frame,actuals:new Map(call.inputs.map(input=>[formalKey(input.formal),input]))};
         for(const block of transfer.transferWitness.blocks){
          const returned=targetUnit.flow.returns.find(result=>result.block===block)?.values[transfer.resultIndex];
          if(!returned){resolvedComplete=false;frontier(transferNode,targetUnit.path,'retained return alternative unavailable');continue;}
          const mapped=materialize(project(returned,origin),`${key}:origin:${index}:returns:${call.block}:${block}`,transferNode,sharedAddress&&!dependencyOnly,requirePackage&&!dependencyOnly,depth+1,childFrame);
          for(const id of mapped.packages)packages.add(id);resolvedComplete=resolvedComplete&&mapped.complete;
         }
         composed=true;
        }
       }
      }else if(effect&&transfer.transferWitness.kind==='alias-index'){
       const alias=effect.resultAliases.aliases[transfer.transferWitness.index];
       if(alias&&!alias.resultSteps.length&&!alias.via){
        for(const call of matchingCalls){
         const input=call.inputs.find(input=>same(input.formal,alias.root));if(!input)continue;
         const transferNode=make(`${key}:origin:${index}:transfer:${call.block}`,`Go qualified result ${transfer.resultIndex} alias ${JSON.stringify(alias.inputSteps)} from ${transfer.function}`);
         context.edge('references',transferNode,node,path);
         const mapped=materialize({origins:[...walkGoCarrierFlowValues(input.value)].flatMap(value=>value.origins).map(inputOrigin=>({...inputOrigin,...dependencyOnly?{role:'value-dependency' as const}:{},crossedReference:true})),unknowns:input.value.unknowns},`${key}:origin:${index}:input:${call.block}`,transferNode,!dependencyOnly,requirePackage&&!dependencyOnly,depth+1,frame);
         for(const id of mapped.packages)packages.add(id);composed=true;
        }
       }
      }
     }
     if(!resolvedComplete)complete=false;
     if(!dependencyOnly&&!composed&&(requirePackage||sharedAddress))frontier(node,path,'call-result carrier requires exact admitted formal/actual transfer composition');

    }else{
     const slot=activeSlots.get(origin.root),object=slot?.object;
     const input=object?.kind==='formal'&&object.formalKind!=='result'?frame.actuals?.get(formalKey({kind:object.formalKind,...object.index===undefined?{}:{index:object.index}})):undefined;
     if(input&&frame.caller){
      for(const reason of input.coverageUnknowns??[])frontier(node,frame.caller.unit.path,reason);
      const mapped=materialize(project(input.value,origin),`${key}:origin:${index}:actual`,node,sharedAddress&&!dependencyOnly,requirePackage&&!dependencyOnly,depth,frame.caller);
      for(const id of mapped.packages)packages.add(id);
      complete=complete&&mapped.complete&&input.originCoverage==='complete'&&input.coverageUnknowns?.length===0;
     }else{
      complete=false;
      if(slot){const declared=make(frame.unit===unit?`slot:${origin.root}`:`slot:${frame.unit.owner}:${origin.root}`,`Go ${slot.object.kind} carrier slot ${origin.root}`,activePath);context.edge('references',declared,node,activePath);}
      if(!dependencyOnly&&(requirePackage||sharedAddress))frontier(node,activePath,`${origin.kind} carrier ${origin.root} has no complete invocation-specific package substitution`);
     }
    }
   }
   return {packages:[...packages].sort(),complete};
  }
  for(const [index,use]of unit.flow.uses.entries()){
   const point=pointNodes.get(use.block);if(!point)continue;
   const node=make(`use:${index}`,`Go carrier use ${use.slot} at bytes ${use.source.startOffset}:${use.source.endOffset}`);
   context.edge('references',node,point,path);materialize(use.value,`use:${index}`,node);
  }
  for(const [index,store]of unit.flow.stores.entries()){
   const point=pointNodes.get(store.block);if(!point)continue;
   const node=make(`store:${index}`,`Go ${store.kind} carrier store at bytes ${store.lhs.startOffset}:${store.lhs.endOffset}`);
   context.edge('references',node,point,path);
   materialize(store.value,`store:${index}:value`,node);
   const address=materialize(store.location.address,`store:${index}:address`,node,store.kind==='shared');
   const bound=slots.get(store.location.slot);
   if(store.kind==='direct'&&bound?.object.kind==='package'&&bound.declaration){
    const declaration={...bound.declaration.source,path:bound.declaration.path,fileDigest:bound.declaration.fileDigest},state=context.packageState(bound.object.id,declaration,path);
    if(state)context.edge('writes',owner,state,path);
   }else if(store.kind==='shared'){
    context.edge('writes',owner,node,path);
    for(const origin of store.location.address.origins)if(origin.role!=='value-dependency'&&origin.kind==='package'&&origin.crossedReference){const object=slots.get(origin.root)?.object;const packageId=object?.kind==='package'?object.id:undefined;const state=packageId?context.packageState(packageId,origin.declaration,path):undefined;if(state)context.edge('writes',owner,state,path);}
   }
   if(store.kind==='shared'&&address.complete&&store.location.ordering!=='unavailable'&&unit.flow.solverStatus==='fixed-point'&&!unit.flow.unknowns.length&&!store.value.unknowns.length)coveredStores.add(goCarrierFlowStoreKey(unit.owner,path,store.lhs.startOffset,store.lhs.endOffset));
  }
  for(const result of unit.flow.returns){const point=pointNodes.get(result.block);if(!point)continue;for(const [index,item]of result.values.entries())materialize(item,`return:${result.block}:${index}`,point);}
  for(const exit of unit.receiverPoststate?.exits??[]){
   const point=pointNodes.get(exit.block);if(!point)continue;
   const node=make(`receiver-poststate:${exit.block}`,`Go receiver normal-exit region ${unit.owner} block ${exit.block}`);
   context.edge('references',node,point,path);materialize(exit.value,`receiver-poststate:${exit.block}`,node);
   for(const reason of unit.receiverPoststate!.unknowns)frontier(node,path,reason);
  }
  for(const [index,call]of unit.callInputs.entries()){
   const point=pointNodes.get(call.block);if(!point)continue;
   const node=make(`call:${index}`,`Go carrier call inputs at bytes ${call.source.startOffset}:${call.source.endOffset}`);context.edge('references',node,point,path);
   for(const reason of call.unknowns)frontier(node,path,reason);
   const dispatchRows=[...(call.dispatch?[{dispatch:call.dispatch,application:undefined as GoCarrierDispatchSite['application']}]:[]),...(call.dispatchApplication?.calls??[]).map(item=>({dispatch:item.dispatch,application:{target:call.dispatchApplication!.target,declarationDigest:call.dispatchApplication!.declarationDigest,bodyDigest:call.dispatchApplication!.bodyDigest,signature:call.dispatchApplication!.signature,innerSource:item.source,innerBlock:item.block}}))];
   for(const [dispatchIndex,row]of dispatchRows.entries()){
    const {dispatch,application}=row,key=JSON.stringify([unit.owner,path,call.source.startOffset,call.source.endOffset,...(application?[application.target,application.innerSource.startOffset,application.innerSource.endOffset]:[])]);
    const targets:string[]=[],alternatives:GoCarrierDispatchSite['alternatives']=[];
    for(const [i,alternative]of dispatch.alternatives.entries()){
      targets.push(alternative.target);const targetNode=make(`dispatch:${index}:${dispatchIndex}:${i}`,`Go possible dispatch ${alternative.target}`);context.edge('references',targetNode,node,path);
      const declarations=units.filter(candidate=>candidate.owner===alternative.target&&alternative.declaration&&candidate.path===alternative.declaration.path&&candidate.fileDigest===alternative.declaration.fileDigest&&contains(candidate.declaration,alternative.declaration)&&candidate.signature===alternative.signature);
      alternatives.push({...alternative,declarations:declarations.map(declared=>({owner:declared.owner,ref:declared.ref,path:declared.path,fileDigest:declared.fileDigest,declaration:declared.declaration,declarationDigest:declared.declarationDigest,bodyDigest:declared.bodyDigest,signature:declared.signature!}))});
      for(const declared of declarations)context.edge('references',context.owner(declared),targetNode,declared.path);
      const effects=declarations.filter(candidate=>candidate.ref&&context.getEffect(candidate.ref));if(!effects.length)frontier(targetNode,path,'dispatch target effects are not retained');for(const target of effects)context.effect(target.ref!,targetNode,path);
      for(const [j,input]of alternative.inputs.entries())materialize(input.value,`dispatch:${index}:${dispatchIndex}:${i}:input:${j}`,targetNode,false,false);
    }
    for(const reason of dispatch.unknowns)frontier(node,path,reason);
    if(application){const declaration=units.find(candidate=>candidate.ref&&goCarrierFlowUnitKey(candidate)===goCarrierFlowUnitKey({owner:application.target.function,ref:application.target}));if(declaration)context.edge('references',context.owner(declaration),node,declaration.path);context.effect(application.target,node,path);}
    const prior=dispatchSites.get(key),complete=dispatch.coverage==='complete';if(!prior)dispatchSites.set(key,{owner:unit.owner,path,source:call.source,complete,targets:[...new Set(targets)].sort(),alternatives,...(application?{application}:{})});else{prior.complete=prior.complete&&complete;prior.targets=[...new Set([...prior.targets,...targets])].sort();for(const alternative of alternatives)if(!prior.alternatives.some(item=>same(item,alternative)))prior.alternatives.push(alternative);}
   }
   if(call.receiverLocation){
    materialize(call.receiverLocation.before,`call:${index}:receiver-before`,node);
    for(const reason of call.receiverLocation.unknowns)frontier(node,path,reason);
   }
   // A no-write transfer changes the carrier state only because this exact
   // effect authority was verified. Keep that authority in the graph cone.
   if(call.effectTransfer)context.effect(call.effectTransfer.target,node,path);
   if(call.receiverDispatchTransfer){const transfer=call.receiverDispatchTransfer,targetUnit=units.find(candidate=>candidate.ref&&goCarrierFlowUnitKey(candidate)===goCarrierFlowUnitKey({owner:transfer.target.function,ref:transfer.target}));context.effect(transfer.target,node,path);if(targetUnit)context.edge('references',context.owner(targetUnit),node,targetUnit.path);else frontier(node,path,'receiver dispatch target is not retained');}
   if(call.receiverTransfer){
    const transfer=call.receiverTransfer,targetUnit=units.find(candidate=>candidate.ref&&goCarrierFlowUnitKey(candidate)===goCarrierFlowUnitKey({owner:transfer.target.function,ref:transfer.target}));
    context.effect(transfer.target,node,path);
    if(targetUnit)context.edge('references',context.owner(targetUnit),node,targetUnit.path);
    else frontier(node,path,'receiver transfer target is not retained');
   }
   const site=call.target&&sites.get(JSON.stringify([unit.owner,path,call.target,call.source.startOffset,call.source.endOffset]));
   for(const [ordinal,input]of call.inputs.entries()){
    for(const reason of input.coverageUnknowns??[])frontier(node,path,reason);
    const binding=site&&site.inputs.find(binding=>same(binding.formal,input.formal));
    const mapped=materialize(input.value,`call:${index}:input:${ordinal}`,node,false,Boolean(binding&&binding.storage!=='value-only'));
    const primary=byOwner.get(unit.owner);
    const equivalent=primary&&primary!==unit&&unit.ref?.domain==='repository'&&unit.ref.authority==='repository-effects'&&(capabilityVersions.get(unit)??1)>=3&&capabilityVersions.get(unit)===capabilityVersions.get(primary)&&sameCarrierOwner(primary,unit)&&primary.flow.unknowns.every(reason=>reason==='carrier-call-effects-unavailable')&&primary.callInputs.some(other=>other.block===call.block&&same(other.source,call.source)&&other.target===call.target&&other.signature===call.signature&&other.receiverPassing===call.receiverPassing&&same(other.effectTransfer,call.effectTransfer)&&same(other.unknowns,call.unknowns)&&same(other.inputs.map(input=>input.formal),call.inputs.map(input=>input.formal)));
    if(binding&&site&&(primary===unit||equivalent)){
     const key=goCarrierFlowInputKey(site,binding.actualIndex),previous=inputOrigins.get(key);
     const complete=mapped.complete&&unit.flow.solverStatus==='fixed-point'&&((capabilityVersions.get(unit)??1)>=2?input.originCoverage==='complete'&&input.coverageUnknowns?.length===0:!unit.flow.unknowns.length)&&!call.unknowns.length&&call.receiverPassing!=='unavailable';
     // These candidates describe the same source-bound owner and call input.
     // A complete solution supersedes partial fallback origins; accumulating
     // those fallbacks would reintroduce state that an exact transfer replaced.
     // Keep all observations above as dependencies, and union equally complete
     // candidates so this choice does not depend on authority iteration order.
     if(!previous||complete&&!previous.complete)inputOrigins.set(key,{packages:mapped.packages,complete});
     else if(complete===previous.complete)inputOrigins.set(key,{packages:[...new Set([...previous.packages,...mapped.packages])].sort(),complete});
    }
   }
  }
 }
 return {inputOrigins,coveredStores,dispatchSites};
}
