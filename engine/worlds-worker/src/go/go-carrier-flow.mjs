import {validateGoCarrierFlowNative,validateGoCarrierFlowProjection,deriveGoCarrierWriterCandidates,walkGoCarrierFlowValues,walkGoCarrierFlowUnitValues} from '@thewrkr/worlds-contracts/go-carrier-flow';
import {createGoEffectRegistry,goEffectRefKey} from '@thewrkr/worlds-worker/go/go-repository-effects';

const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const fail=()=>{throw Error('Go carrier flow lacks matching selected source authority');};
const unitKey=unit=>JSON.stringify([unit.ref?.domain??'repository',unit.ref?.authority??'compiler',unit.owner]);
const flowValues=unit=>[
  ...unit.flow.uses.map(use=>use.value),
  ...unit.flow.stores.flatMap(store=>[store.value,store.location.address]),
  ...unit.flow.returns.flatMap(result=>result.values),
  ...unit.callInputs.flatMap(call=>call.inputs.map(input=>input.value)),
];

/** Only join already-acquired typed facts. No new parser, alias inference or
 * function-name-only authority is introduced by the delivery layer. */
export function readGoCarrierFlow(facts,{capability,policyDigest,dependency,repository}){
  const values=[facts.carrierFlow,dependency.effects?.carrierFlow,repository?.carrierFlow];
  if(capability===undefined){if(values.some(value=>value!==undefined))fail();return undefined;}
  if(!['1','2','3','4','5','6','7','8'].includes(capability)||facts.version!==4||!facts.sourceCoordinates||!repository)fail();
  const registry=createGoEffectRegistry(dependency.effects,repository),symbols=new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
  const sources=values.map((value,index)=>{
    if(value===undefined)return {source:['compiler','dependency-effects','repository-effects'][index],native:null,units:[]};
    validateGoCarrierFlowNative(value);
    if(value.version!==Number(capability)||value.policyDigest!==policyDigest||value.limits.maxBytes!==(index===0?2097152:1048576))fail();
    const seen=new Set();
    for(const unit of value.units){
      const key=unitKey(unit);if(seen.has(key))fail();seen.add(key);
      if(unit.flow.owner!==unit.owner||unit.flow.path!==unit.path||unit.flow.sourceDigest!==unit.fileDigest||unit.flow.bodyDigest!==unit.bodyDigest)fail();
      if(index===0){
        const symbol=symbols.get(unit.owner);
        if(unit.ref!==null||!symbol||symbol.path!==unit.path||symbol.entryId!==unit.entryId||symbol.startLine!==unit.body.startLine||symbol.endLine!==unit.body.endLine||facts.sourceDigests[unit.path]!==unit.fileDigest)fail();
      }else{
        if(!unit.ref||unit.ref.function!==unit.owner||unit.ref.authority!==['compiler','dependency-effects','repository-effects'][index])fail();
        const record=registry.resolve(unit.ref);
        if(!record||record.path!==unit.path||record.fileDigest!==unit.fileDigest||record.bodyDigest!==unit.declarationDigest||record.startOffset!==unit.declaration.startOffset||record.endOffset!==unit.declaration.endOffset||record.parameterCount!==unit.parameterTypes.length||record.resultCount!==unit.resultTypes.length||record.receiver!==(unit.receiverType!==null))fail();
      }
    }
    const {units,...native}=value;return {source:['compiler','dependency-effects','repository-effects'][index],native,units};
  });
  return {version:Number(capability),policyDigest,sources};
}

/** Extra may-writer candidates enter owner selection before any read-only
 * shard pruning. They never justify removing an existing candidate or edge.
 * Unresolved storage is retained as a search obligation, not an invented write. */
export function goCarrierWriterCandidates(native,facts){
  const units=native?.sources[0]?.units??[],result=deriveGoCarrierWriterCandidates(units,(facts.directState?.variables??[]).map(variable=>variable.id));
  if(native){const present=new Set(units.map(unit=>unit.owner)),unresolved=new Set(result.unresolvedOwners);for(const unit of units)for(const call of unit.callInputs)for(const alternative of call.dispatch?.alternatives??[])unresolved.add(alternative.target);result.missingOwners=(facts.symbols??[]).filter(symbol=>symbol.entryId&&!present.has(symbol.id)&&!unresolved.has(symbol.id)).map(symbol=>symbol.id).sort(compare);result.unresolvedOwners=[...unresolved].sort(compare);result.policyDigest=native.policyDigest;result.capabilityVersion=native.version;}
  return result;
}

/** Whole units and all flow-return dependencies are admitted atomically.
 * Existing effect/evaluation records remain byte-for-byte intact; this
 * optional capability cannot consume their allocation or increase the cap. */
export function projectGoCarrierFlow(native,baseline){
  const result=projectCarrierFlow(native,baseline);
  if(!native||![8,9].includes(baseline.version))return result;
  const previous=result.carrierFlow?.sources??[];
  if(previous.length&&previous.every(source=>source.projectionOmittedUnits===0))return result;
  // Audit rows name work that remains omitted; they are not its authority.
  // Reuse only the existing explicit truncation contracts, retaining counts
  // and all positive records. Retry only if this admits additional whole units.
  const compact=structuredClone(baseline),repository=compact.repositoryEffects;
  let changed=false;
  if(repository)for(const [field,flag]of [['omittedRoots','nativeOmissionAuditTruncated'],['projectionOmittedRoots','projectionOmittedRootsTruncated']]){
    if(repository[field]?.length){repository[field]=[];repository[flag]=true;changed=true;}
  }
  const callees=compact.initializationInventory?.inventory.calleeEffects;
  if(callees?.omittedRoots.length){callees.omittedRoots=[];callees.omittedRootsTruncated=true;changed=true;}
  if(!changed)return result;
  if(compact.initializationInventory?.version===2){const {initializationInventory,...outside}=compact;initializationInventory.allocation.baselineBytes=bytes(outside);}
  const candidate=projectCarrierFlow(native,compact),next=candidate.carrierFlow?.sources;
  if(!next||next.reduce((sum,source)=>sum+source.units.length,0)<=previous.reduce((sum,source)=>sum+source.units.length,0))return result;
  for(const source of previous){
    const admitted=new Map(next.find(item=>item.source===source.source)?.units.map(unit=>[unitKey(unit),JSON.stringify(unit)]));
    if(source.units.some(unit=>admitted.get(unitKey(unit))!==JSON.stringify(unit)))return result;
  }
  return candidate;
}

/** Index already-verified native units against an admitted baseline. Both inline
 * and object delivery use the same atomic return-flow closure; neither adds
 * parsing, source authority or effect inference. */
export function createGoCarrierFlowSelection(native,baseline){
  const registry=createGoEffectRegistry(baseline.dependencyInventory.effects,baseline.repositoryEffects),symbols=new Set(baseline.symbols.map(symbol=>symbol.id));
  const available=new Map(),qualified=new Map();
  for(const [index,source]of native.sources.entries())for(const unit of source.units){
    if(unit.ref){const effect=registry.resolve(unit.ref);if(!effect||effect.bodyDigest!==unit.declarationDigest)continue;qualified.set(goEffectRefKey(unit.ref),unit);}
    else if(!symbols.has(unit.owner))continue;
    available.set(unitKey(unit),{index,unit});
  }
  const closure=(root,selected=new Set())=>{
    const pending=[root],seen=new Set(),result=[];
    while(pending.length){
      const unit=pending.pop(),key=unitKey(unit);if(seen.has(key)||selected.has(key))continue;seen.add(key);
      const found=available.get(key);if(!found)return undefined;result.push(found);
      for(const call of unit.callInputs){
        for(const dispatch of [call.dispatch,...(call.dispatchApplication?.calls??[]).map(item=>item.dispatch)])if(dispatch?.coverage==='complete')for(const alternative of dispatch.alternatives){const declaration=alternative.declaration,target=[...available.values()].find(item=>item.unit.owner===alternative.target&&declaration&&item.unit.path===declaration.path&&item.unit.fileDigest===declaration.fileDigest&&item.unit.declaration.startOffset<=declaration.startOffset&&item.unit.declaration.endOffset>=declaration.endOffset&&item.unit.signature===alternative.signature);if(!target)return undefined;pending.push(target.unit);}
        for(const transfer of [call.receiverDispatchTransfer,call.dispatchApplication])if(transfer){
          const target=qualified.get(goEffectRefKey(transfer.target)),effect=registry.resolve(transfer.target);
          if(!target||!effect||effect.bodyDigest!==transfer.declarationDigest||target.declarationDigest!==transfer.declarationDigest||target.bodyDigest!==transfer.bodyDigest||target.signature!==transfer.signature)return undefined;
          if(transfer===call.receiverDispatchTransfer&&(target.receiverDispatchPoststate?.coverage!=='complete'||JSON.stringify(target.receiverDispatchPoststate.exits.map(exit=>exit.block))!==JSON.stringify(transfer.exits)))return undefined;
          if(transfer===call.dispatchApplication&&(target.callInputs.length!==transfer.calls.length||transfer.calls.some(item=>!target.callInputs.some(call=>call.block===item.block&&JSON.stringify(call.source)===JSON.stringify(item.source)))))return undefined;
          pending.push(target);
        }
        const transfer=call.receiverTransfer;if(!transfer)continue;
        const target=qualified.get(goEffectRefKey(transfer.target)),effect=registry.resolve(transfer.target);
        if(!target||!effect||effect.bodyDigest!==transfer.declarationDigest||target.declarationDigest!==transfer.declarationDigest||target.bodyDigest!==transfer.bodyDigest||target.signature!==transfer.signature||target.receiverPoststate?.coverage!=='complete'||JSON.stringify(target.receiverPoststate.exits.map(exit=>exit.block))!==JSON.stringify(transfer.exits))return undefined;
        pending.push(target);
      }
      for(const value of walkGoCarrierFlowUnitValues(unit))for(const origin of value.origins){
        if(origin.call?.kind!=='qualified-transfer')continue;
        const transfer=origin.call.transfer,effect=registry.resolve(transfer);
        if(!effect||effect.bodyDigest!==transfer.bodyDigest||transfer.resultIndex>=effect.resultCount)return undefined;
        if(transfer.transferWitness.kind==='alias-index'){
          if(effect.resultAliases.aliases[transfer.transferWitness.index]?.resultIndex!==transfer.resultIndex)return undefined;
        }else{
          const target=qualified.get(goEffectRefKey(transfer));
          if(!target||target.declarationDigest!==transfer.bodyDigest)return undefined;
          const witness=transfer.transferWitness;
          const blocks=witness.kind==='flow-returns'?witness.blocks:[witness.block];
          if(witness.kind==='flow-returns'&&(native.version<3||target.bodyDigest!==witness.bodyDigest||target.signature!==witness.signature))return undefined;
          if(blocks.some(block=>!target.flow.returns.some(ret=>ret.block===block&&ret.values[transfer.resultIndex])))return undefined;
          pending.push(target);
        }
      }
    }
    return result;
  };
  return {available,closure,keyFor:unitKey};
}

function projectCarrierFlow(native,baseline){
  if(!native||![8,9].includes(baseline.version))return baseline;
  const {available,closure}=createGoCarrierFlowSelection(native,baseline);
  const selected=new Set(),sources=native.sources.map(source=>({source:source.source,native:source.native,projectionOmittedUnits:source.units.length,units:[]}));
  const make=()=>({kind:'GoCarrierFlowProjection',version:native.version,scope:'typed-resident-carrier-flow-v1',complete:false,policyDigest:native.policyDigest,
    compilerFactsDigest:baseline.inventoryDigest,dependencyInventoryDigest:baseline.dependencyInventory.inventoryDigest,repositoryInventoryDigest:baseline.repositoryEffects.inventoryDigest,sources});
  const base=structuredClone(baseline);
  // The initialization allocator commits the exact bytes outside its own
  // envelope. Adding a sibling capability updates that accounting only.
  const {initializationInventory:initial,...rest}=base;
  const restBytes=bytes({...rest,version:10}),initialBytes=initial?bytes(initial):0,baselineDigits=initial?.version===2?String(initial.allocation.baselineBytes).length:0;
  const headerBytes=bytes(make()),initialOmissionDigits=sources.map(source=>String(source.projectionOmittedUnits).length),unitBytes=[0,0,0],sizes=new WeakMap();
  const size=unit=>{let result=sizes.get(unit);if(result===undefined){result=bytes(unit);sizes.set(unit,result);}return result;};
  const wrapperBytes=()=>headerBytes+sources.reduce((total,source,index)=>total+unitBytes[index]+Math.max(0,source.units.length-1)+String(source.projectionOmittedUnits).length-initialOmissionDigits[index],0);
  const projectedBytes=()=>{const n=restBytes+Buffer.byteLength(',"carrierFlow":')+wrapperBytes();return n+(initial?Buffer.byteLength(',"initializationInventory":')+initialBytes+(initial.version===2?String(n).length-baselineDigits:0):0);};
  if(wrapperBytes()>2097152||projectedBytes()>8388608)return baseline;

  for(const {unit}of [...available.values()].sort((a,b)=>a.index-b.index||compare(unitKey(a.unit),unitKey(b.unit)))){
    const needed=closure(unit,selected);if(!needed?.length)continue;
    for(const item of needed){sources[item.index].units.push(item.unit);sources[item.index].projectionOmittedUnits--;unitBytes[item.index]+=size(item.unit);}
    if(wrapperBytes()>2097152||projectedBytes()>8388608){for(const item of [...needed].reverse()){sources[item.index].units.pop();sources[item.index].projectionOmittedUnits++;unitBytes[item.index]-=size(item.unit);}continue;}
    for(const item of needed)selected.add(unitKey(item.unit));
  }
  for(const source of sources)source.units.sort((a,b)=>compare(unitKey(a),unitKey(b)));
  const overlay=validateGoCarrierFlowProjection(make()),estimated=projectedBytes(),result={...base,version:10,carrierFlow:overlay};
  if(result.initializationInventory?.version===2){const {initializationInventory,...outside}=result;initializationInventory.allocation.baselineBytes=bytes(outside);}
  if(bytes(result)!==estimated||bytes(result)>8388608)fail();
  return result;
}
