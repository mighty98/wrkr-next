// Shared wire validation only. Source bytes, typed object authority, call input
// substitution and graph meaning remain the responsibility of their owners.
const bad = () => { throw new Error('Invalid bounded Go carrier-flow wire.'); };
const str = (max=2048,min=1,pattern) => x => typeof x==='string' && x.length>=min && x.length<=max && Buffer.byteLength(x,'utf8')<=max && Buffer.from(x,'utf8').toString('utf8')===x && (!pattern||pattern.test(x));
const num = (max=Number.MAX_SAFE_INTEGER,min=0) => x => Number.isSafeInteger(x)&&x>=min&&x<=max;
const literal = value => x => x===value;
const choice = (...values) => x => values.includes(x);
const nullable = check => x => x===null||check(x);
const optional = check => Object.assign(x=>x===undefined||check(x),{optional:true});
const array = (check,max) => x => Array.isArray(x)&&x.length<=max&&x.every(check);
const object = shape => x => x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).every(k=>Object.hasOwn(shape,k))&&Object.entries(shape).every(([k,check])=>(Object.hasOwn(x,k)||check.optional)&&check(x[k]));
const union = (key, options) => x => x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.hasOwn(options,x[key])&&options[x[key]](x);
const text=str(),type=str(2048),integer=num(),digest=str(71,71,/^sha256:[a-f0-9]{64}$/u),reasons=array(text,256);
const path=x=>text(x)&&!x.startsWith('/')&&!/[\\\0\r\n]/u.test(x)&&x.split('/').every(p=>p&&p!=='.'&&p!=='..');
const rangeFields={startOffset:integer,endOffset:integer,startLine:num(Number.MAX_SAFE_INTEGER,1),endLine:num(Number.MAX_SAFE_INTEGER,1),startColumn:num(Number.MAX_SAFE_INTEGER,1),endColumn:num(Number.MAX_SAFE_INTEGER,1)};
const range=object(rangeFields),source=object({...rangeFields,path,fileDigest:digest});
const refFields={domain:choice('repository','dependency'),authority:choice('repository-effects','dependency-effects'),function:text};
const ref=object(refFields);
const step=union('kind',{
 deref:object({kind:literal('deref')}),
 field:object({kind:literal('field'),ownerType:type,name:text,package:optional(str(2048,0)),index:integer}),
 element:object({kind:literal('element'),container:choice('array','slice','map'),index:optional(integer)}),
});
const witness=union('kind',{'alias-index':object({kind:literal('alias-index'),index:num(255)}),'flow-return':object({kind:literal('flow-return'),block:num(255)}),'flow-returns':object({kind:literal('flow-returns'),blocks:array(num(255),256),bodyDigest:digest,signature:type})});
const nativeCall=object({function:nullable(text),signature:type,resultIndex:num(63),callSource:source,unknowns:reasons});
const qualified=object({...refFields,bodyDigest:digest,resultIndex:num(63),callSource:source,transferWitness:witness});
const call=union('kind',{'native-call':object({kind:literal('native-call'),native:nativeCall}),'qualified-transfer':object({kind:literal('qualified-transfer'),transfer:qualified})});
const origin=object({role:optional(choice('carrier','value-dependency')),kind:choice('package','formal','local','call-result'),root:text,type,declaration:source,call:nullable(call),steps:array(step,8),crossedReference:choice(true,false)});
const value=object({origins:array(origin,64),unknowns:reasons});
const aggregateStep=x=>step(x)&&(x.kind==='field'||x.kind==='element'&&x.container==='array'&&x.index!==undefined);
const stepKey=x=>[x.kind,x.ownerType??'',x.name??'',x.package??'',x.index??-1,x.container??''];
const pathKey=path=>JSON.stringify(path.map(stepKey));
const pathPrefix=(a,b)=>a.length<=b.length&&a.every((item,index)=>pathKey([item])===pathKey([b[index]]));
// A recursive value is bounded as one tree, not as 64 children per level.
const checkAggregateValue=(item,depth=0,budget={remaining:64},dispatchEnabled=false,originValidator=origin)=>{
 if(depth>8)return false;
 if(!object({origins:array(originValidator,64),unknowns:reasons,aggregate:optional(x=>x!==null&&typeof x==='object'&&!Array.isArray(x)),...(dispatchEnabled?{dispatch:optional(x=>x!==null&&typeof x==='object')}:{})})(item))return false;
 if(item.dispatch!==undefined){
  const child=x=>--budget.remaining>=0&&checkAggregateValue(x,depth+1,budget,true,originValidator);
  const alternative=union('kind',{
   function:object({kind:literal('function'),target:text,signature:type,declaration:nullable(source),construction:source,receiver:nullable(child),receiverPassing:choice('none','value','pointer','unavailable')}),
   concrete:object({kind:literal('concrete'),type,declaration:nullable(source),construction:source,payload:child}),
   formal:object({kind:literal('formal'),slot:text,type,construction:source}),
  });
  if(!object({kind:choice('function','interface','elements'),alternatives:array(alternative,16),nilPossible:choice(true,false),unknowns:reasons})(item.dispatch))return false;
 }
 if(item.aggregate===undefined)return true;
 const aggregate=item.aggregate;
 if(!object({type,overrides:array(x=>object({path:array(aggregateStep,8),value:x=>x!==null&&typeof x==='object'})(x),64)})(aggregate)||!aggregate.overrides.length)return false;
 let previous;
 const paths=[];
 for(const override of aggregate.overrides){
  if(!override.path.length||depth+override.path.length>8||--budget.remaining<0)return false;
  const key=pathKey(override.path);
  if(previous!==undefined&&Buffer.compare(Buffer.from(previous),Buffer.from(key))>=0||paths.some(path=>pathPrefix(path,override.path)||pathPrefix(override.path,path)))return false;
  previous=key;paths.push(override.path);
  if(!checkAggregateValue(override.value,depth+override.path.length,budget,dispatchEnabled,originValidator))return false;
 }
 return true;
};
const aggregateValue=item=>checkAggregateValue(item);
const dispatchValue=item=>checkAggregateValue(item,0,{remaining:64},true);
/** Same recursive shape/bounds for separately source-admitted origin domains.
 * An extension is never used by existing carrier1–7 unit admission. */
export function validateGoCarrierFlowValue(value,{additionalOrigin}={}){
 const check=item=>origin(item)||(typeof additionalOrigin==='function'&&item!==null&&typeof item==='object'&&origin({...item,kind:'package',call:null})&&item.call===null&&additionalOrigin(item)===true);
 if(!checkAggregateValue(value,0,{remaining:64},true,check))bad();
 return value;
}
export function* walkGoCarrierFlowValues(root){
 let remaining=64;
 function* visit(value,depth){if(depth>8||depth>0&&--remaining<0)bad();yield value;for(const override of value.aggregate?.overrides??[])yield* visit(override.value,depth+override.path.length);for(const alternative of value.dispatch?.alternatives??[]){if(alternative.receiver)yield* visit(alternative.receiver,depth+1);if(alternative.payload)yield* visit(alternative.payload,depth+1);}}
 yield* visit(root,0);
}
export function* walkGoCarrierFlowUnitValues(unit){
 const roots=[...unit.flow.uses.map(item=>item.value),...unit.flow.stores.flatMap(item=>[item.value,item.location.address]),...unit.flow.returns.flatMap(item=>item.values),...unit.callInputs.flatMap(item=>item.inputs.map(input=>input.value)),...(unit.receiverPoststate?.exits??[]).map(exit=>exit.value),...(unit.receiverDispatchPoststate?.exits??[]).map(exit=>exit.value),...unit.callInputs.flatMap(call=>call.receiverLocation?[call.receiverLocation.before]:[]),...unit.callInputs.flatMap(call=>[...(call.dispatch?[call.dispatch.value,...call.dispatch.alternatives.flatMap(item=>item.inputs.map(input=>input.value))]:[]),...(call.dispatchApplication?.calls??[]).flatMap(item=>[item.dispatch.value,...item.dispatch.alternatives.flatMap(target=>target.inputs.map(input=>input.value))])])];
 for(const root of roots)yield* walkGoCarrierFlowValues(root);
}
const point=object({block:num(255),phase:choice('before','after')});
const block=object({id:num(255),kind:choice('exit','condition','back-edge','range-next','range-bind','range-init','branch','return','statement','unsupported'),startOffset:integer,endOffset:integer,edges:array(object({to:num(255),kind:choice('normal','true','false','back','break','continue','unknown')}),2)});
const useFor=value=>object({phase:literal('before-transfer'),source,block:num(255),slot:text,startOffset:integer,endOffset:integer,value});
const storeFor=(value,startup=false)=>object({block:num(255),kind:choice('direct','shared','internal','unavailable'),operation:text,before:point,after:point,lhs:source,rhs:array(source,64),assignmentIndex:num(63),rhsIndex:num(63,-1),resultIndex:num(63),location:object({slot:str(2048,0),parent:str(2048,0),update:startup?choice('strong-local','weak','unavailable','strong-owned-startup'):choice('strong-local','weak','unavailable'),address:value,ordering:choice('direct-slot','stable','ordered-call','unavailable')}),value});
const work=object({limit:num(65536),construction:num(65536),transfer:num(65536),total:num(65536)});
const flowFor=(value,startup=false)=>object({kind:literal('GoCarrierFlow'),version:literal(1),scope:literal('typed-intraprocedural-may-provenance-v1'),owner:text,path,sourceDigest:digest,bodyDigest:digest,complete:literal(false),solverStatus:choice('unavailable','budget-incomplete','fixed-point'),entry:num(255,-1),blocks:array(startup?x=>block(x)||object({id:num(255),kind:literal('initializer-rhs'),startOffset:integer,endOffset:integer,edges:array(object({to:num(255),kind:literal('normal')}),1)})(x):block,256),uses:array(useFor(value),65536),returns:array(object({block:num(255),values:array(value,64)}),256),stores:array(storeFor(value,startup),65536),unknowns:reasons,work});
const objectId=union('kind',{
 package:object({kind:literal('package'),id:text}),local:object({kind:literal('local'),id:text,owner:text}),
 formal:object({kind:literal('formal'),id:text,owner:text,formalKind:choice('receiver','argument','result'),index:optional(num(63))}),
});
const slot=object({id:text,object:objectId,declaration:nullable(object({path,fileDigest:digest,source:range})),type,storage:choice('value-only','reference-bearing','unknown'),parent:nullable(text),steps:array(step,8),unknowns:reasons});
const receiverPoststate=object({kind:literal('receiver-region-poststate'),version:literal(1),receiverSlot:text,pointeeType:type,coverage:choice('complete','partial'),exits:array(object({block:num(255),phase:literal('after-transfer'),value:aggregateValue}),256),unknowns:reasons});
const receiverLocation=object({kind:literal('caller-local-receiver'),version:literal(1),source,identifier:source,slot:text,path:array(aggregateStep,8),pointeeType:type,adjustment:literal('implicit-address'),before:aggregateValue,coverage:choice('complete','partial'),unknowns:reasons});
const receiverTransfer=object({kind:literal('receiver-region-transfer'),version:literal(1),target:ref,declarationDigest:digest,bodyDigest:digest,signature:type,exits:array(num(255),256)});
const inputFormal=union('kind',{receiver:object({kind:literal('receiver')}),argument:object({kind:literal('argument'),index:num(63)})});
const dispatchInput=object({formal:inputFormal,value:dispatchValue});
const dispatchCall=object({value:dispatchValue,kind:choice('function','interface','callback'),coverage:choice('complete','partial'),nilPossible:choice(true,false),unknowns:reasons,alternatives:array(object({target:text,signature:type,declaration:nullable(source),construction:source,receiverPassing:choice('none','value','pointer','unavailable'),inputs:array(dispatchInput,64)}),16)});
const receiverPoststate7=object({kind:literal('receiver-region-poststate'),version:literal(1),receiverSlot:text,pointeeType:type,coverage:choice('complete','partial'),exits:array(object({block:num(255),phase:literal('after-transfer'),value:dispatchValue}),256),unknowns:reasons});
const receiverLocation7=object({kind:literal('caller-local-receiver'),version:literal(1),source,identifier:source,slot:text,path:array(aggregateStep,8),pointeeType:type,adjustment:literal('implicit-address'),before:dispatchValue,coverage:choice('complete','partial'),unknowns:reasons});

const receiverDispatchPoststate=object({kind:literal('receiver-dispatch-poststate'),version:literal(1),receiverSlot:text,pointeeType:type,coverage:choice('complete','partial'),exits:array(object({block:num(255),phase:literal('after-transfer'),value:dispatchValue}),256),unknowns:reasons});
const receiverDispatchTransfer=object({kind:literal('receiver-dispatch-transfer'),version:literal(1),target:ref,declarationDigest:digest,bodyDigest:digest,signature:type,exits:array(num(255),256)});
const dispatchApplication=object({target:ref,declarationDigest:digest,bodyDigest:digest,signature:type,calls:array(object({block:num(255),source,dispatch:dispatchCall}),256)});
const effectTransfer=object({kind:literal('source-bound-no-write-effect'),version:literal(1),target:ref,declarationDigest:digest,nonlocalState:choice('none','input-read-only')});
const callInputFor=version=>{const inputFields={formal:inputFormal,value:version>=7?dispatchValue:version>=5?aggregateValue:value};return object({block:num(255),phase:literal('before-transfer'),source,target:nullable(text),signature:type,receiverPassing:version>=6?choice('none','value','unavailable','implicit-address'):choice('none','value','unavailable'),...(version>=6?{receiverLocation:nullable(version>=7?receiverLocation7:receiverLocation),receiverTransfer:nullable(receiverTransfer)}:{}),...(version>=7?{dispatch:nullable(dispatchCall),receiverDispatchTransfer:nullable(receiverDispatchTransfer),dispatchApplication:nullable(dispatchApplication)}:{}),...(version>=8?{effectTransfer:nullable(effectTransfer)}:{}),inputs:array(object(version===1?inputFields:{...inputFields,originCoverage:choice('complete','partial'),coverageUnknowns:reasons}),64),unknowns:reasons});};
const unitFor=version=>object({...(version>=7?{receiverDispatchPoststate:nullable(receiverDispatchPoststate)}:{}),...(version>=6?{receiverPoststate:nullable(version>=7?receiverPoststate7:receiverPoststate)}:{}),...version>=3?{signature:type}:{},owner:text,ref:nullable(ref),path,fileDigest:digest,declaration:range,declarationDigest:digest,body:range,bodyDigest:digest,entryId:nullable(str(64,64,/^[a-f0-9]{64}$/u)),receiverType:nullable(type),parameterTypes:array(type,64),resultTypes:array(type,64),slots:array(slot,1024),callInputs:array(callInputFor(version),65536),flow:flowFor(version>=7?dispatchValue:version>=5?aggregateValue:value)});
const unit=unitFor(1),unit2=unitFor(2),unit3=unitFor(3),unit4=unitFor(4),unit5=unitFor(5),unit6=unitFor(6),unit7=unitFor(7),unit8=unitFor(8);
const limitFields={maxUnits:literal(256),maxSlots:literal(1024),maxStringBytes:literal(2048),maxBlocks:literal(256),maxOrigins:literal(64),maxSteps:literal(8),maxFunctionWork:literal(65536),maxArtifactWork:literal(65536),maxOmittedUnits:literal(256),maxBytes:choice(2097152,1048576)};
const limits=object(limitFields),limits5=object({...limitFields,maxAggregateDepth:literal(8),maxAggregateOverrides:literal(64)});
const limits7=object({...limitFields,maxAggregateDepth:literal(8),maxAggregateOverrides:literal(64),maxDispatchAlternatives:literal(16)});
const nativeFields={kind:literal('GoCarrierFlowProvenance'),version:choice(1,2,3,4,5,6,7,8),scope:literal('typed-resident-carrier-flow-v1'),policyDigest:digest,limits:x=>limits(x)||limits5(x)||limits7(x),requestedUnitCount:integer,analyzedUnitCount:integer,omittedUnitCount:integer,omittedUnits:array(object({owner:text,ref:nullable(ref),reason:text}),256),omittedUnitsTruncated:choice(true,false),work:object({preparation:num(65536),construction:num(65536),transfer:num(65536),total:num(65536),exhausted:choice(true,false)})};
const nativeHeader=object(nativeFields),native=object({...nativeFields,units:array(x=>unit(x)||unit2(x)||unit3(x)||unit4(x)||unit5(x)||unit6(x)||unit7(x)||unit8(x),256)});
const projectedSource=object({source:choice('compiler','dependency-effects','repository-effects'),native:nullable(nativeHeader),projectionOmittedUnits:integer,units:array(x=>unit(x)||unit2(x)||unit3(x)||unit4(x)||unit5(x)||unit6(x)||unit7(x)||unit8(x),256)});
const projection=object({kind:literal('GoCarrierFlowProjection'),version:choice(1,2,3,4,5,6,7,8),scope:literal('typed-resident-carrier-flow-v1'),complete:literal(false),policyDigest:digest,compilerFactsDigest:digest,dependencyInventoryDigest:digest,repositoryInventoryDigest:digest,sources:array(projectedSource,3)});
function headerChecks(item) {
 if(!(item.version>=7?limits7(item.limits):item.version>=5?limits5(item.limits):limits(item.limits)))bad();
 if(item.work.total!==item.work.preparation+item.work.construction+item.work.transfer||item.analyzedUnitCount>item.requestedUnitCount||item.requestedUnitCount-item.omittedUnitCount>item.analyzedUnitCount||item.omittedUnitCount>item.requestedUnitCount||item.omittedUnits.length>item.omittedUnitCount||item.omittedUnitsTruncated!==(item.omittedUnits.length<item.omittedUnitCount))bad();
}
function bounded(check,value,bytes) { if(!check(value)||Buffer.byteLength(JSON.stringify(value),'utf8')>bytes)bad();return value; }
export function validateGoCarrierFlowResult(value,{additionalOrigin,startup=false}={}){
 const checked=item=>{try{validateGoCarrierFlowValue(item,{additionalOrigin});return true}catch{return false}};
 bounded(flowFor(checked,startup),value,2097152);
 if(value.work.total!==value.work.construction+value.work.transfer||value.work.total>value.work.limit)bad();
 if(value.blocks.some((block,index)=>block.id!==index||block.startOffset>block.endOffset||block.edges.some(edge=>edge.to>=value.blocks.length)))bad();
 const ids=new Set(value.blocks.map(block=>block.id));
 if(value.entry!==-1&&!ids.has(value.entry))bad();
 for(const use of value.uses)if(!ids.has(use.block)||use.source.startOffset!==use.startOffset||use.source.endOffset!==use.endOffset)bad();
 for(const row of value.returns)if(!ids.has(row.block)||value.blocks[row.block].kind!=='return')bad();
 for(const store of value.stores)if(!ids.has(store.block)||store.before.block!==store.block||store.after.block!==store.block)bad();
 return value;
}
export function validateGoCarrierFlowUnit(value,capabilityVersion=1) {
 if(capabilityVersion!==1&&capabilityVersion!==2&&capabilityVersion!==3&&capabilityVersion!==4&&capabilityVersion!==5&&capabilityVersion!==6&&capabilityVersion!==7&&capabilityVersion!==8)bad();
 bounded(capabilityVersion===1?unit:capabilityVersion===2?unit2:capabilityVersion===3?unit3:capabilityVersion===4?unit4:capabilityVersion===5?unit5:capabilityVersion===6?unit6:capabilityVersion===7?unit7:unit8,value,2097152);
 if(capabilityVersion>=8){for(const call of value.callInputs){const transfer=call.effectTransfer;if(transfer&&(!call.target||transfer.target.function!==call.target||call.signature==='unknown'||call.receiverPassing==='unavailable'||call.unknowns.length||call.receiverTransfer||call.receiverDispatchTransfer||call.dispatchApplication))bad();}if(value.callInputs.some(call=>!call.effectTransfer)&&!value.flow.unknowns.includes('carrier-call-effects-unavailable'))bad();}
 for(const nested of walkGoCarrierFlowUnitValues(value))for(const origin of nested.origins){
  if(capabilityVersion>=4?!Object.hasOwn(origin,'role'):Object.hasOwn(origin,'role'))bad();
  if(origin.call?.kind==='qualified-transfer'&&origin.call.transfer.transferWitness.kind==='flow-returns'){const witness=origin.call.transfer.transferWitness;if(capabilityVersion<3||witness.signature==='unknown'||!witness.blocks.length||witness.blocks.some((block,index)=>index>0&&block<=witness.blocks[index-1]))bad();}
 }
 if(capabilityVersion>=7)for(const call of value.callInputs)for(const d of [call.dispatch,...(call.dispatchApplication?.calls??[]).map(item=>item.dispatch)]){if(!d)continue;
  if(d.coverage==='complete'?(d.nilPossible||d.unknowns.length||!d.alternatives.length||value.flow.solverStatus!=='fixed-point'||d.alternatives.some(item=>!item.declaration||item.signature==='unknown'||item.receiverPassing==='unavailable')):!d.unknowns.length)bad();
  if(new Set(d.alternatives.map(item=>JSON.stringify(item))).size!==d.alternatives.length)bad();
  if(d.coverage==='complete'){
   const membership=d.value.dispatch;if(!membership||membership.nilPossible||membership.unknowns.length||membership.alternatives.length!==d.alternatives.length)bad();
   if(d.kind!=='interface')for(const item of membership.alternatives){if(item.kind!=='function'||!d.alternatives.some(target=>target.target===item.target&&target.signature===item.signature&&JSON.stringify(target.declaration)===JSON.stringify(item.declaration)&&JSON.stringify(target.construction)===JSON.stringify(item.construction)&&target.receiverPassing===item.receiverPassing))bad();}
   else if(membership.kind!=='interface'||membership.alternatives.some(item=>item.kind!=='concrete'))bad();
  }

 }
 if(capabilityVersion>=7){
  const post=value.receiverDispatchPoststate;
  if(post&&(post.coverage==='complete'?(post.unknowns.length||!post.exits.length||value.flow.solverStatus!=='fixed-point'||post.exits.some(exit=>[...walkGoCarrierFlowValues(exit.value)].some(item=>item.dispatch?.unknowns.length))):!post.unknowns.length))bad();
  if(post?.exits.some((exit,index)=>index>0&&exit.block<=post.exits[index-1].block))bad();
  for(const call of value.callInputs){for(const transfer of [call.receiverDispatchTransfer,call.dispatchApplication])if(transfer&&(!call.receiverLocation||call.receiverLocation.coverage!=='complete'||call.receiverPassing!=='implicit-address'||call.unknowns.length||transfer.target.function!==call.target||transfer.signature!==call.signature||transfer.signature==='unknown'))bad();
   const transfer=call.receiverDispatchTransfer;if(transfer&&(!transfer.exits.length||transfer.exits.some((id,index)=>index>0&&id<=transfer.exits[index-1])))bad();
   if(call.dispatchApplication&&(!call.dispatchApplication.calls.length||new Set(call.dispatchApplication.calls.map(item=>JSON.stringify([item.block,item.source]))).size!==call.dispatchApplication.calls.length))bad();
  }
 }
 if(capabilityVersion>=6){
  const ordered=ids=>ids.length>0&&ids.every((id,index)=>index===0||id>ids[index-1]);
  const post=value.receiverPoststate;
  if(post&&(post.coverage==='complete'?post.unknowns.length||post.exits.some(exit=>[...walkGoCarrierFlowValues(exit.value)].some(item=>item.unknowns.length))||!ordered(post.exits.map(exit=>exit.block))||value.flow.solverStatus!=='fixed-point':!post.unknowns.length))bad();
  if(post&&post.exits.some((exit,index)=>index>0&&exit.block<=post.exits[index-1].block))bad();
  for(const call of value.callInputs){
   const location=call.receiverLocation,transfer=call.receiverTransfer;
   if(location&&(location.coverage==='complete'?location.unknowns.length:!location.unknowns.length))bad();
   if(call.receiverPassing==='implicit-address'&&(!location||location.coverage!=='complete')||location&&!['implicit-address','unavailable'].includes(call.receiverPassing))bad();
   if(transfer&&(call.receiverPassing!=='implicit-address'||!location||location.coverage!=='complete'||!ordered(transfer.exits)||!call.target||transfer.target.function!==call.target||transfer.signature!==call.signature))bad();
  }
 }
 if(capabilityVersion>=4&&value.flow.stores.some(store=>[...walkGoCarrierFlowValues(store.location.address)].some(item=>item.origins.some(origin=>origin.role!=='carrier'))))bad();
 if(capabilityVersion>=2)for(const call of value.callInputs)for(const input of call.inputs){
  if(input.originCoverage==='complete'?(input.coverageUnknowns.length||[...walkGoCarrierFlowValues(input.value)].some(item=>item.unknowns.length||item.dispatch?.unknowns.length)||call.unknowns.length||call.receiverPassing==='unavailable'||value.flow.solverStatus!=='fixed-point'||value.flow.unknowns.some(reason=>reason!=='carrier-call-effects-unavailable')):!input.coverageUnknowns.length)bad();
 }
 return value;
}
export function validateGoCarrierFlowNative(value) {
 bounded(native,value,2097152);headerChecks(value);for(const unit of value.units)validateGoCarrierFlowUnit(unit,value.version);
 if(value.units.length+value.omittedUnitCount!==value.requestedUnitCount||Buffer.byteLength(JSON.stringify(value),'utf8')>value.limits.maxBytes)bad();
 return value;
}
export function validateGoCarrierFlowProjection(value) {
 bounded(projection,value,2097152);if(value.sources.length!==3)bad();
 for(const [i,source]of value.sources.entries()) {
  if(source.source!==['compiler','dependency-effects','repository-effects'][i])bad();
  if(source.native===null){if(source.units.length||source.projectionOmittedUnits)bad();continue;}
  headerChecks(source.native);
  if(source.native.version>value.version)bad();
  for(const unit of source.units)validateGoCarrierFlowUnit(unit,source.native.version);
  if(source.native.policyDigest!==value.policyDigest||source.native.limits.maxBytes!==(i===0?2097152:1048576)||source.units.length+source.projectionOmittedUnits!==source.native.requestedUnitCount-source.native.omittedUnitCount)bad();
  if(source.units.some(unit=>i===0?unit.ref!==null:unit.ref===null||unit.ref.authority!==source.source))bad();
 }
 return value;
}

// Conservative candidate discovery only; it grants no absence or alias authority.
export function deriveGoCarrierWriterCandidates(units,variableIds){
  const accesses=new Map(),unresolvedOwners=new Set(),variables=new Set(variableIds);
  const add=(owner,variable,mode)=>{if(variables.has(variable))accesses.set(JSON.stringify([owner,variable,mode]),{owner,variable,mode});else unresolvedOwners.add(owner);};
  for(const unit of units){
    const slots=new Map(unit.slots.map(slot=>[slot.id,slot]));
    const roots=(value,mode)=>{
      for(const override of value.aggregate?.overrides??[])roots(override.value,mode);
      for(const alternative of value.dispatch?.alternatives??[]){if(alternative.receiver)roots(alternative.receiver,mode);if(alternative.payload)roots(alternative.payload,mode);}
      if(value.unknowns.length)unresolvedOwners.add(unit.owner);
      for(const origin of value.origins){
        const effectiveMode=origin.role==='value-dependency'?'read':mode;
        if(origin.kind==='package'){const slot=slots.get(origin.root);if(slot?.object.kind==='package')add(unit.owner,slot.object.id,effectiveMode);else unresolvedOwners.add(unit.owner);}
        else if(origin.kind==='call-result'&&effectiveMode!=='read')unresolvedOwners.add(unit.owner);
      }
    };
    if(unit.flow.unknowns.length||unit.flow.solverStatus!=='fixed-point')unresolvedOwners.add(unit.owner);
    for(const use of unit.flow.uses)roots(use.value,'read');
    for(const store of unit.flow.stores){
      const slot=slots.get(store.location.slot);
      if(slot?.object.kind==='package')add(unit.owner,slot.object.id,'reachable-write');
      if(store.kind==='shared'||store.kind==='unavailable')roots(store.location.address,'reachable-write');
      if(store.kind==='unavailable')unresolvedOwners.add(unit.owner);
    }
    // Calls may mutate passed storage even when they return no reference.
    for(const call of unit.callInputs){
      if(call.unknowns.length)unresolvedOwners.add(unit.owner);
      for(const input of call.inputs)roots(input.value,'reachable-write');
      for(const alternative of call.dispatch?.alternatives??[])for(const input of alternative.inputs)roots(input.value,'reachable-write');
    }
  }
  return {accesses:[...accesses].sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b))).map(([,value])=>value),unresolvedOwners:[...unresolvedOwners].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)))};
}
