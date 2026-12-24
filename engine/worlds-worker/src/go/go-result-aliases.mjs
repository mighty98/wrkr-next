import {goBindingActualInputs, goBindingFormalInputs, goVariadicInputSteps} from "../../../worlds-contracts/src/go-variadic-pack.mjs";
import {registryForGoEffects,dependencyEffectRef} from '@thewrkr/worlds-worker/go/go-repository-effects';
// Positive, source-backed return aliases. These relations describe a later
// caller store; a read-only producing invocation remains read-only.
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const json=value=>JSON.stringify(value);
const callRef=site=>({owner:site.owner,path:site.path,startOffset:site.startOffset,endOffset:site.endOffset,target:site.target});
const callKey=site=>json(callRef(site));
const formalEqual=(a,b)=>a.kind===b.kind&&(a.kind==='receiver'||a.index===b.index);
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort(compare).map(key=>[key,canonical(value[key])])):value;
const prefix=(path,head)=>head.length<=path.length&&head.every((step,index)=>json(canonical(step))===json(canonical(path[index])));
const crosses=(step,carrier)=>carrier.kind==='pointer'?step?.kind==='deref':step?.kind==='element'&&step.container===carrier.kind;
const mutableStep=step=>step.kind==='deref'||step.kind==='element'&&['slice','map'].includes(step.container);
const isReadonly=effect=>effect?.status==='verified'&&['none','input-read-only'].includes(effect.nonlocalState)&&effect.inputWrites?.writes.length===0;
const context=(bindings,effects)=>{
  const sites=[...(bindings?.sites??[])].sort((a,b)=>compare(callKey(a),callKey(b)));
  return {sites,byCall:new Map(sites.map(site=>[callKey(site),site])),registry:registryForGoEffects(effects?.kind==='GoCombinedEffectView'||effects?.version===3&&effects.policy==='go-input-effects-v3'?effects:undefined)};
};

export function hasGoResultLinks(site){
  return goBindingActualInputs(site).some(input=>(input.resultOrigins??[]).length>0)||
    (site.resultStorage??[]).some(result=>result.storage!=='value-only')&&
    ((site.resultUse?.writes.length??0)>0||(site.resultUse?.unknowns.length??0)>0||site.resultUse?.useCoverage==='partial');
}

/** Candidate ownership is conservative even when no supported alias path can
 * be proved. Empty partial summaries cannot make an escaping result fresh. */
export function resultWriterCandidates(bindings,effects){
  const {sites,byCall,registry}=context(bindings,effects),pending=[],seen=new Set(),values=new Map();
  const add=site=>{if(site&&!seen.has(callKey(site))){seen.add(callKey(site));pending.push(site);}};
  const addOrigin=(origin,owner)=>{const producer=byCall.get(callKey(origin));if(producer&&producer.owner===owner.owner&&producer.path===owner.path)add(producer);};
  for(const site of sites){
    if((site.resultStorage??[]).some(result=>result.storage!=='value-only')&&
      (site.resultUse?.useCoverage==='partial'||site.resultUse?.unknowns.length||site.resultUse?.writes.some(write=>write.steps.some(mutableStep)||write.unknowns.length)))add(site);
    if(!isReadonly(registry.target(site.target)?.record))for(const input of goBindingActualInputs(site))if(input.storage==='reference-bearing')
      for(const origin of input.resultOrigins??[])addOrigin(origin,site);
  }
  // Every loaded site is visited once. A missing origin remains covered by
  // the sealed owner/index omission frontier, never an invented call.
  for(let index=0;index<pending.length;index++)for(const input of goBindingActualInputs(pending[index])){
    if(input.storage==='value-only')continue;
    for(const variable of input.packageRoots){const value={owner:pending[index].owner,variable};values.set(json([value.owner,value.variable]),value);}
    for(const origin of input.resultOrigins??[])addOrigin(origin,pending[index]);
  }
  return [...values].sort(([a],[b])=>compare(a,b)).map(([,value])=>value);
}

/** Reconstruct exact alias-certificate chains under one request work limit.
 * Exhaustion omits positive claims; candidate ownership above is independent
 * of this budget and therefore cannot disappear with those claims. */
export function deriveGoResultCallWrites(bindings,effects){
  const {sites,byCall,registry}=context(bindings,effects),values=new Map();let work=0;
  const spend=()=>++work<=8192;
  function certificates(transfers){
    const found=new Map(),visiting=new Set();
    function visit(ref,aliasIndex,depth){
      if(depth>16||!spend())return false;
      const key=json(registry.qualified?[ref.authority,ref.domain,ref.function,aliasIndex]:[ref.function,aliasIndex]);if(found.has(key))return true;if(visiting.has(key))return false;
      const alias=registry.resolve(ref)?.resultAliases?.aliases[aliasIndex];
      if(!alias||found.size>=256)return false;
      visiting.add(key);
      if(alias.via&&!visit(ref.authority==='dependency-effects'?dependencyEffectRef(alias.via.function):alias.via,alias.via.aliasIndex,depth+1))return false;
      visiting.delete(key);found.set(key,{function:ref.function,aliasIndex,witness:alias.witness,...(registry.qualified?{domain:ref.domain,authority:ref.authority}:{})});return true;
    }
    for(const transfer of transfers)if(!visit(registry.qualified?transfer:dependencyEffectRef(transfer.function),transfer.aliasIndex,0))return undefined;
    return [...found].sort(([a],[b])=>compare(a,b)).map(([,value])=>value);
  }
  function resolve(site,resultIndex,path,reachable,transfers,visiting){
    if(!spend()||transfers.length>=16)return [];
    const key=json([callRef(site),resultIndex,path,reachable]);if(visiting.has(key))return [];
    const chosen=registry.target(site.target),effect=chosen?.record;if(!effect?.resultAliases)return [];
    const nextVisiting=new Set(visiting);nextVisiting.add(key);const found=[];
    for(let aliasIndex=0;aliasIndex<effect.resultAliases.aliases.length;aliasIndex++){
      if(!spend())break;
      const alias=effect.resultAliases.aliases[aliasIndex];if(alias.resultIndex!==resultIndex)continue;
      let translated;
      if(prefix(path,alias.resultSteps)){
        const rest=path.slice(alias.resultSteps.length);
        if(!crosses(rest[0],alias.carrier)&&!(reachable&&rest.length===0))continue;
        translated=[...alias.inputSteps,...rest];
      }else if(reachable&&prefix(alias.resultSteps,path)){
        // An unknown reference-bearing callee can reach this nested carrier.
        // This is possible call effect evidence, never a concrete store.
        translated=alias.inputSteps;
      }else continue;
      if(translated.length>8)continue;
      for(const input of goBindingFormalInputs(site,alias.root)){if(input.storage==='value-only')continue;const actualSteps=goVariadicInputSteps(site,input,translated,reachable);if(!actualSteps)continue;
      const chain=[...transfers,{call:callRef(site),resultIndex,function:site.target,aliasIndex,...(registry.qualified?{domain:chosen.ref.domain,authority:chosen.ref.authority}:{})}];
      for(const variable of input.packageRoots)found.push({variable,transfers:chain});
      for(const origin of input.resultOrigins??[]){
        const producer=byCall.get(callKey(origin));if(!producer||producer.owner!==site.owner||producer.path!==site.path)continue;
        const upstream=[...origin.steps,...actualSteps];if(upstream.length<=8)found.push(...resolve(producer,origin.resultIndex,upstream,reachable,chain,nextVisiting));
      }
      }
    }
    return found;
  }
  function emit(site,resultIndex,path,reachable,sink,location){
    for(const result of resolve(site,resultIndex,path,reachable,[],new Set())){
      const closure=certificates(result.transfers);if(!closure)continue;
      const value={owner:site.owner,variable:result.variable,path:site.path,line:location.line,column:location.column,startOffset:location.startOffset,endOffset:location.endOffset,
        producer:{call:callRef(site),resultIndex},sink,transfers:result.transfers,certificates:closure,certainty:'possible'};
      values.set(json([value.owner,value.path,value.startOffset,value.endOffset,value.variable,value.producer,value.sink,value.transfers]),value);
    }
  }
  for(const site of sites){
    for(let useIndex=0;useIndex<(site.resultUse?.writes.length??0);useIndex++){
      const write=site.resultUse.writes[useIndex];if(write.unknowns.length)continue;
      emit(site,write.resultIndex,write.steps,false,{kind:'store',useIndex},{line:write.witness.startLine,column:write.witness.startColumn,startOffset:write.witness.startOffset,endOffset:write.witness.endOffset});
    }
    const chosen=registry.target(site.target),effect=chosen?.record;if(isReadonly(effect))continue;
    for(const input of goBindingActualInputs(site)){
      if(input.storage!=='reference-bearing')continue;
      const sinks=(effect?.inputWrites?.writes??[]).flatMap((write,index)=>formalEqual(write.root,input.formal)?[{index,steps:write.steps}]:[]);
      // Partial effects never imply that all other reachable stores are absent.
      sinks.push({index:null,steps:[]});
      for(const origin of input.resultOrigins??[]){
        const producer=byCall.get(callKey(origin));if(!producer||producer.owner!==site.owner||producer.path!==site.path)continue;
        for(const sink of sinks){const actualSteps=goVariadicInputSteps(site,input,sink.steps,sink.index===null);if(!actualSteps)continue;const path=[...origin.steps,...actualSteps];if(path.length>8)continue;
          emit(producer,origin.resultIndex,path,sink.index===null,{kind:'call',call:callRef(site),formal:input.formal,effectWriteIndex:sink.index,...(registry.qualified?{effectDomain:chosen?.ref.domain??null,effectAuthority:chosen?.ref.authority??null}:{})},site);
        }
      }
    }
    if(work>8192)break;
  }
  return [...values].sort(([a],[b])=>compare(a,b)).map(([,value])=>value);
}
