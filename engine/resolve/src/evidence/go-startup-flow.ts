import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {assuranceDigest} from '@thewrkr/worlds';
import {validateGoStartupFlow,type GoStartupCapability,type GoStartupExecution,type GoStartupRoot,type GoStartupValue,type GoStartupRepositoryContext,type GoStartupRepositoryManifest} from '@thewrkr/worlds/go-startup-flow';
import {walkGoCarrierFlowValues,type GoCarrierFlowValue,type GoCarrierSource} from '@thewrkr/worlds/go-carrier-flow';
import type {GoInitializationPackage} from './go-dependency-initialization.js';
import {goSourceFormalVerifier} from './go-source-formals.js';
export class GoStartupFlowAdmissionError extends Error {
 constructor(reason:string){super(`Go startup flow source/transfer admission failed: ${reason}`);this.name='GoStartupFlowAdmissionError';}
}
/** Binds a deterministic source/transfer refusal to one retained projection. */
export class RejectedGoStartupProjection extends Error {
 constructor(readonly projectionDigest:string,cause:GoStartupFlowAdmissionError){super('Retained Go startup flow lacks source/transfer authority.',{cause});this.name='RejectedGoStartupProjection';}
}
function fail(reason:string):never {throw new GoStartupFlowAdmissionError(reason)}
const hash=(bytes:Buffer)=>`sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const inside=(outer:{startOffset:number;endOffset:number},inner:{startOffset:number;endOffset:number})=>outer.startOffset<=inner.startOffset&&outer.endOffset>=inner.endOffset;
const values=(value:GoStartupValue)=>walkGoCarrierFlowValues(value as GoCarrierFlowValue) as Iterable<GoStartupValue>;
export interface GoStartupReadPoint {package:string;initializer:string;order:number;execution:string;owner:string;source:GoCarrierSource;slot:string;roots:(GoStartupRoot&{package:string})[];coverage:'complete'|'partial';unknowns:string[]}
export interface GoStartupView {repositoryManifests:GoStartupRepositoryManifest[];packages:{sourceKind:'dependency'|'repository';package:string;sourceDigest:string;scheduleDigest:string;roots:GoStartupRoot[];readPoints:GoStartupReadPoint[];unknowns:string[]}[];omittedPackages:string[];complete:false}
export interface AdmittedGoStartupFlow {readonly kind:'AdmittedGoStartupFlow';readonly capabilityDigest:string;readonly policyDigest:string;readonly cacheIdentity:string;readonly complete:false}
const admitted=new WeakMap<AdmittedGoStartupFlow,GoStartupView>();
/** Call only after the raw initialization artifact and all package manifests
 * have passed native acquisition/receipt membership. Expected digests must be
 * derived from that acquisition and the recognized embedded source policy.
 * Neither a public summary nor this capability's own fields supply authority. */
export function admitGoStartupFlow(input:{capability:unknown;packages:readonly GoInitializationPackage[];expectedPolicyDigest:string;expectedCapabilityDigest:string;repositoryContext?:GoStartupRepositoryContext;source?:(packageName:string,path:string)=>Buffer|undefined}):AdmittedGoStartupFlow {
 const capability=validateGoStartupFlow(input.capability,input.packages,input.repositoryContext);
 if(capability.policyDigest!==input.expectedPolicyDigest||assuranceDigest(capability)!==input.expectedCapabilityDigest)fail('acquisition policy or capability membership');
 const repositoryManifests=capability.repositoryManifests??[],repositoryNames=new Set(repositoryManifests.map(p=>p.package));
 const manifests=new Map<string,GoInitializationPackage|GoStartupRepositoryManifest>([...input.packages.map(p=>[p.package,p] as const),...repositoryManifests.map(p=>[p.package,p] as const)]),view:GoStartupView={repositoryManifests,packages:[],omittedPackages:[...capability.omittedPackages],complete:false};
 const items=new Map(capability.packages.map(item=>[item.package,item])),ordered:GoStartupCapability['packages']=[],done=new Set<string>();
 const order=(name:string)=>{if(done.has(name))return;done.add(name);const item=items.get(name)!;for(const prerequisite of item.flow.prerequisites??[])order(prerequisite.package);ordered.push(item);};for(const name of items.keys())order(name);
 const verifiedByPackage=new Map<string,Set<string>>(),publishedCallOrigins=new Map<string,Set<string>>();
 for(const item of ordered){
  const providers=new Set<string>();const collect=(name:string)=>{if(providers.has(name))return;providers.add(name);for(const prerequisite of items.get(name)!.flow.prerequisites??[])collect(prerequisite.package);};for(const prerequisite of item.flow.prerequisites??[])collect(prerequisite.package);
  const rootPackages=new Map<string,string>([...providers].flatMap(name=>items.get(name)!.flow.roots.map(root=>[root.id,name] as const)));for(const root of item.flow.roots)rootPackages.set(root.id,item.package);

  const manifest=manifests.get(item.package)!;
  const cache=new Map<string,{bytes:Buffer;starts:number[];formals:ReturnType<typeof goSourceFormalVerifier>}>();
  const file=(path:string,wantedDigest?:string)=>{const key=JSON.stringify([path,wantedDigest]),old=cache.get(key);if(old)return old;const sourcePackage=[item.package,...providers].find(name=>items.get(name)!.flow.sources.some(source=>source.path===path&&(wantedDigest===undefined||source.fileDigest===wantedDigest)));if(!sourcePackage)fail('missing prerequisite physical source');const owner=manifests.get(sourcePackage)!,capsule=items.get(sourcePackage)!.flow.sources.find(f=>f.path===path&&(wantedDigest===undefined||f.fileDigest===wantedDigest)),receipt=owner.receipt.files.find(f=>f.path===path),bytes=capsule?Buffer.from(capsule.contentBase64,'base64'):undefined,provided=input.source?.(sourcePackage,path);if(provided&&(!bytes||!provided.equals(bytes)))fail('source capsule differs from provided source');if(!receipt||!bytes||hash(bytes)!==receipt.digest)fail('selected physical file');const starts=[0];for(let i=0;i<bytes.length;i++)if(bytes[i]===10)starts.push(i+1);const result={bytes,starts,formals:goSourceFormalVerifier(bytes,path)};cache.set(key,result);return result};
  const range=(s:GoCarrierSource)=>{const f=file(s.path,s.fileDigest);if(hash(f.bytes)!==s.fileDigest||s.endOffset>f.bytes.length||s.startOffset<0||s.startOffset>=s.endOffset||f.starts[s.startLine-1]===undefined||f.starts[s.endLine-1]===undefined||f.starts[s.startLine-1]!+s.startColumn-1!==s.startOffset||f.starts[s.endLine-1]!+s.endColumn-1!==s.endOffset||Buffer.from(f.bytes.subarray(s.startOffset,s.endOffset).toString('utf8')).compare(f.bytes.subarray(s.startOffset,s.endOffset))!==0)fail('physical byte range');return f.bytes.subarray(s.startOffset,s.endOffset)};
  const localRoots=new Map(item.flow.roots.map(root=>[root.id,root])),roots=new Map([...providers].flatMap(name=>items.get(name)!.flow.roots.map(root=>[root.id,root] as const)).concat([...localRoots])),executions=new Map(item.flow.executions.map(e=>[e.id,e])),variables=new Map([...manifest.variables,...[...providers].flatMap(name=>manifests.get(name)!.variables)].map(v=>[v.id,v]));
  const parentTop=(e:GoStartupExecution)=>{const seen=new Set<string>();while(e.parent!==null){if(seen.has(e.id))fail('execution cycle');seen.add(e.id);e=executions.get(e.parent)!;}return e;};
  const reachable=(e:GoStartupExecution)=>{const out=new Set<number>(),todo=[e.flow.entry];while(todo.length){const id=todo.pop()!;if(out.has(id))continue;out.add(id);todo.push(...e.flow.blocks[id]!.edges.map(edge=>edge.to));}return out};
  const slotType=(e:GoStartupExecution,slot:string):string|undefined=>{const direct=e.slots.find(s=>s.id===slot);if(direct)return direct.type;const slash=slot.lastIndexOf('/');if(slash<0)return variables.get(slot)?.type;const base=slot.slice(0,slash),type=roots.get(base)?.type??variables.get(base)?.type;if(type?.startsWith('[]'))return type.slice(2);if(type?.startsWith('*'))return type.slice(1);if(type&&/^\[\d+\]/u.test(type))return type.slice(type.indexOf(']')+1);return undefined;};
  const introducedCalls=new Set<string>();for(const owner of item.flow.executions){const observed=[...owner.flow.uses.map(use=>use.value),...owner.flow.stores.map(store=>store.value),...owner.flow.returns.flatMap(row=>row.values)];for(const value of observed)for(const child of values(value))for(const origin of child.origins)if(origin.call){const call=origin.call.kind==='native-call'?origin.call.native.callSource:origin.call.transfer.callSource;if(call.path===owner.source.path&&call.fileDigest===owner.source.fileDigest&&inside(owner.source,call))introducedCalls.add(assuranceDigest(origin));}}
  // A package can inherit a call result only through the exact preceding
  // prefix state. The native contract binds that prefix to a prerequisite's
  // final state; expose only origins published after its physical validation.
  const inheritedCalls=item.flow.prefix?publishedCallOrigins.get(item.flow.prefix.package):undefined;
  const verifiedRoots=new Set<string>([...providers].flatMap(name=>[...(verifiedByPackage.get(name)??[])]));
  for(const e of item.flow.executions){
   if(hash(range(e.source))!==e.declarationDigest)fail('execution source digest');
   const f=file(e.source.path),decl=e.kind==='call'?f.formals.declaration(e.owner,e.source.startOffset,e.source.endOffset):undefined;
   if(e.kind==='call'&&!decl)fail('called declaration identity');
   if(e.kind==='call'){
    const call=range(e.callSource!).toString('utf8'),name=e.owner.slice(e.owner.indexOf('#')+1);
    if(e.callbackCalleeSource){
     const callee=range(e.callbackCalleeSource),parent=executions.get(e.parent!)!;
     if(!inside(e.callSource!,e.callbackCalleeSource)||e.callbackCalleeSource.startOffset!==e.callSource!.startOffset||!/^\s*\(/u.test(file(e.callSource!.path).bytes.subarray(e.callbackCalleeSource.endOffset,e.callSource!.endOffset).toString('utf8')))fail('callback occurrence');
     const observed=parent.flow.uses.filter(use=>same(use.source,e.callbackCalleeSource));
     if(!observed.length)fail('callback membership observation');
     const dispatch=observed[0]!.value.dispatch;
     if(!dispatch||dispatch.kind!=='function'||dispatch.nilPossible||dispatch.unknowns.length||!dispatch.alternatives.length||observed.some(use=>!same(use.value.dispatch,dispatch)))fail('callback membership incomplete');
     const alternatives=dispatch.alternatives.filter(target=>target.kind==='function');if(alternatives.length!==dispatch.alternatives.length)fail('callback non-function alternative');
     const children=item.flow.executions.filter(child=>child.parent===e.parent&&same(child.callSource,e.callSource)&&same(child.callbackCalleeSource,e.callbackCalleeSource));
     if(!same([...new Set(children.map(child=>child.owner))].sort(),[...new Set(alternatives.map(target=>target.target))].sort()))fail('callback alternatives missing execution');
     for(const target of alternatives){
      const child=children.find(row=>row.owner===target.target),targetName=target.target.slice(target.target.indexOf('#')+1);
      if(!child||target.kind!=='function'||target.receiver!==null||target.receiverPassing!=='none'||!target.declaration||target.signature==='unknown'||target.signature!==child.signature||target.declaration.path!==child.source.path||target.declaration.fileDigest!==child.source.fileDigest||!inside(child.source,target.declaration)||range(target.declaration).toString('utf8')!==targetName||range(target.construction).toString('utf8')!==targetName)fail('callback exact target declaration');
     }
     if(!callee.length)fail('callback empty callee');
    }else if(!new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\s*\\(`,'u').test(call))fail('helper call target');
    if(e.id!==`startup-execution:${createHash('sha256').update(`${e.parent}:${e.callSource!.startOffset}:${e.owner}`).digest('hex')}`)fail('call execution identity');
   }
   const finiteStores=new Map<number,{slot:string;lhs:{startOffset:number;endOffset:number}}>();
   for(const loop of e.boundedLoops??[]){
    range(loop.source);const proof=f.formals.finiteTableLoop(loop.source.startOffset,loop.source.endOffset),array=proof?manifest.variables.find(v=>v.name===proof.array):undefined,length=array?/^\[([0-9]+)\]/u.exec(array.type):undefined;
    if(!proof||!array||!length||proof.inductionOffset!==loop.induction.startOffset||range(loop.induction).toString('utf8')!==proof.inductionName||loop.initialValue!==proof.start||loop.iterationCount!==((proof.usesArrayLength?Number(length[1]):proof.bound!) -proof.start)||loop.initialValue+loop.iterationCount>Number(length[1]))fail('finite table loop source/bound');
    const extent=(id:number,want:{startOffset:number;endOffset:number})=>{const block=e.flow.blocks[id];if(!block||block.startOffset!==want.startOffset||block.endOffset!==want.endOffset)fail('finite loop block source')};
    extent(loop.init,proof.init);extent(loop.finalCondition,proof.condition);
    for(const iteration of loop.iterations){extent(iteration.condition,proof.condition);extent(iteration.store,proof.assignment);extent(iteration.post,proof.post);const stores=e.flow.stores.filter(s=>s.block===iteration.store);if(stores.length!==1||stores[0]!.location.slot!==`${array.id}/${iteration.value}`||stores[0]!.lhs.startOffset!==proof.lhs.startOffset||stores[0]!.lhs.endOffset!==proof.lhs.endOffset||stores[0]!.rhs.length!==1||stores[0]!.rhs[0]!.startOffset!==proof.rhs.startOffset||stores[0]!.rhs[0]!.endOffset!==proof.rhs.endOffset)fail('finite loop iteration store');finiteStores.set(iteration.store,{slot:stores[0]!.location.slot,lhs:proof.lhs});}
   }
   const slots=new Map(e.slots.map(s=>[s.id,s]));if(slots.size!==e.slots.length)fail('duplicate typed slot');
   for(const slot of e.slots){
    if(slot.parent===null?(slot.id!==slot.object.id||slot.steps.length!==0):!slots.has(slot.parent))fail('typed slot ancestry');if(slot.parent!==null){const parent=slots.get(slot.parent)!;if(!same(parent.object,slot.object)||!same(parent.declaration,slot.declaration)||slot.steps.length!==parent.steps.length+1||!same(slot.steps.slice(0,-1),parent.steps))fail('typed slot path');}
    if(slot.declaration){const d={...slot.declaration.source,path:slot.declaration.path,fileDigest:slot.declaration.fileDigest},name=range(d).toString('utf8');if(!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)||name==='_')fail('declaration token');if(slot.object.kind==='package'){const variable=variables.get(slot.object.id);if(!variable||variable.path!==d.path||variable.startOffset!==d.startOffset||variable.endOffset!==d.endOffset||!slot.steps.length&&variable.type!==slot.type)fail('package slot');}else{if(slot.object.owner!==e.owner||!inside(e.source,d))fail('local owner');if(slot.object.kind==='formal'){if(!decl)fail('formal outside called declaration');const obj=slot.object,ok=obj.formalKind==='result'?f.formals.result(e.owner,decl!.startLine,decl!.endLine,obj.index!,d.startOffset):f.formals(e.owner,decl!.startLine,decl!.endLine,obj.formalKind,obj.index,d.startOffset);if(!ok)fail('formal identity');}}}else if(!slot.unknowns.length)fail('unbound typed slot');
   }
   const entryCallOrigins=new Set<string>();for(const value of Object.values(e.entryState))for(const child of values(value))for(const origin of child.origins)if(origin.call)entryCallOrigins.add(assuranceDigest(origin));
   const allValues=[...Object.values(e.entryState),...Object.values(e.normalExitState),...e.flow.uses.map(u=>u.value),...e.flow.stores.flatMap(s=>[s.value,s.location.address]),...e.flow.returns.flatMap(r=>r.values)];
   for(const value of allValues)for(const child of values(value))for(const origin of child.origins){range(origin.declaration);if(!roots.has(origin.root)&&origin.kind!=='call-result'){const slot=slots.get(origin.root);if(!slot?.declaration||slot.object.kind!==origin.kind||slot.type!==origin.type||!same({...slot.declaration.source,path:slot.declaration.path,fileDigest:slot.declaration.fileDigest},origin.declaration))fail('unbound ordinary origin');}if(origin.call){const call=origin.call.kind==='native-call'?origin.call.native.callSource:origin.call.transfer.callSource;range(call);const key=assuranceDigest(origin);if(!inside(e.source,call)&&!introducedCalls.has(key)&&!(inheritedCalls?.has(key)&&entryCallOrigins.has(key)))fail('call origin owner');}}
   const reached=reachable(e);
   for(const block of e.flow.blocks)if(!inside(e.source,block))fail('CFG outside execution');
   for(const use of e.flow.uses){range(use.source);if(!inside(e.source,use.source)||!inside(e.flow.blocks[use.block]!,use.source)||!reached.has(use.block))fail('read outside reachable CFG');}
   for(const store of e.flow.stores){const lhsText=range(store.lhs).toString('utf8');if(/\/\d+$/u.test(store.location.slot)&&/\[[\p{L}_][\p{L}\p{N}_]*\]/u.test(lhsText)&&!finiteStores.has(store.block))fail('unwitnessed dynamic startup index');for(const rhs of store.rhs){range(rhs);if(!inside(e.flow.blocks[store.block]!,rhs))fail('store RHS outside CFG');}if(!reached.has(store.block))fail('unreachable store');const outside=!inside(e.source,store.lhs);if(outside&&!e.targets.some(id=>{const v=variables.get(id);return v&&v.path===store.lhs.path&&v.startOffset===store.lhs.startOffset&&v.endOffset===store.lhs.endOffset}))fail('store destination outside owner');if(store.location.update==='strong-owned-startup'&&(store.location.slot.endsWith('/*')||store.location.address.origins.length!==1||store.location.address.origins[0]!.kind!=='startup-allocation'))fail('unproven exact backing store');if(store.location.update==='strong-owned-startup'){
    const address=store.location.address.origins.filter(o=>o.role==='carrier').map(o=>assuranceDigest(o)).sort();
    const inputs=e.flow.uses.filter(u=>u.block===store.block&&inside(store.lhs,u.source)&&u.value.origins.some(o=>o.role==='carrier'));
    if(!inputs.some(u=>u.value.unknowns.length===0&&same(u.value.origins.filter(o=>o.role==='carrier').map(o=>assuranceDigest(o)).sort(),address)))fail('strong backing does not match evaluated LHS');
   }}
  }
  for(const root of localRoots.values()){
   range(root.source);
   if(root.kind==='zero'){verifiedRoots.add(root.id);continue;}
   const e=executions.get(root.invocation)!;
   if(root.kind==='store'){
    const store=e.flow.stores.find(s=>s.block===root.block&&same(s.lhs,root.source));if(!store)fail('missing defining store');const type=slotType(e,store!.location.slot);if(type&&type!==root.type)fail('store root type');if(!store!.value.origins.some(o=>o.root===root.id&&o.type===root.type))fail('store value witness');if(type&&e.flow.solverStatus==='fixed-point'&&!e.unknowns.length)verifiedRoots.add(root.id);
   }else{
    const text=range(root.source).toString('utf8');if(root.kind==='allocation'&&!/^\s*(?:\[|make\s*\(|new\s*\()/u.test(text))fail('allocation source');
    // Element origins must be inside a source-bound allocation in this same
    // invocation. This does not infer values from literals or execute source.
    const allocation=root.kind==='allocation'?root:[...roots.values()].find(r=>r.kind==='allocation'&&r.invocation===root.invocation&&inside(r.source,root.source));if(!allocation)fail('allocation element source');
    const argument=file(allocation.source.path,allocation.source.fileDigest).formals.newArgument(allocation.source.startOffset,allocation.source.endOffset);
    if(argument&&root.kind==='allocation-value'&&(root.source.startOffset!==argument.startOffset||root.source.endOffset!==argument.endOffset))fail('new value operand source');
    if(argument&&root.kind==='allocation-zero'&&(!file(allocation.source.path,allocation.source.fileDigest).formals.typeSpan(argument.startOffset,argument.endOffset)||e.flow.uses.some(use=>use.source.path===allocation.source.path&&inside(argument,use.source))||item.flow.executions.some(child=>child.parent===e.id&&child.callSource?.path===allocation.source.path&&inside(argument,child.callSource))))fail('new type operand was evaluated');
    if(e.flow.solverStatus==='fixed-point'&&!e.unknowns.length)verifiedRoots.add(root.id);
   }
  }
  for(const e of item.flow.executions){
   if(e.parent===null&&e.order===0)for(const [slot,value]of Object.entries(e.entryState))if(slot.startsWith(item.package+'#'))for(const child of values(value))for(const origin of child.origins){const root=roots.get(origin.root);if(!root||root.kind!=='zero'||!(slot===root.variable||slot.startsWith(`${root.variable}/`)))fail('forged initial zero state');}
   const children=item.flow.executions.filter(child=>child.parent===e.id);
   for(const [slot,value]of Object.entries(e.normalExitState)){
    const candidates=[...(e.entryState[slot]?[e.entryState[slot]!]:[]),...e.flow.stores.filter(s=>s.location.slot===slot).map(s=>s.value),...children.flatMap(child=>child.normalExitState[slot]?[child.normalExitState[slot]!]:[])];
    const allowed=new Set(candidates.flatMap(v=>[...values(v)].flatMap(child=>child.origins.map(o=>assuranceDigest(o)))));
    const allocation=[...roots.values()].find(r=>r.kind==='allocation'&&r.invocation===e.id&&slot.startsWith(`${r.id}/`));
    // new(value) initializes its sole cell from the once-evaluated source
    // operand. These are dependencies of that copied value, not a write to
    // the operand's original scalar cell; reference-bearing headers retain
    // their existing backing origins. No other allocation slot gets this join.
    const argument=allocation&&slot===`${allocation.id}/0`?file(allocation.source.path,allocation.source.fileDigest).formals.newArgument(allocation.source.startOffset,allocation.source.endOffset):undefined;
    if(argument){const inputs=[...e.flow.uses.filter(use=>use.source.path===allocation!.source.path&&use.source.fileDigest===allocation!.source.fileDigest&&inside(argument,use.source)).map(use=>use.value),...children.filter(child=>child.callSource&&child.callSource.path===allocation!.source.path&&child.callSource.fileDigest===allocation!.source.fileDigest&&inside(argument,child.callSource)).flatMap(child=>child.flow.returns.flatMap(row=>row.values))];for(const input of inputs)for(const child of values(input))for(const origin of child.origins)allowed.add(assuranceDigest(origin));}
    for(const child of values(value))for(const origin of child.origins){if(allowed.has(assuranceDigest(origin)))continue;const root=roots.get(origin.root);if(allocation&&root&&root.invocation===e.id&&inside(allocation.source,root.source)&&['allocation-value','allocation-zero'].includes(root.kind))continue;fail('output state has no entry/store/call correspondence');}
   }
  }
  // Every published output origin needs a real reachable source introduction.
  // An arbitrary normal-exit state is not an independent transfer certificate.
  for(const e of item.flow.executions){const reached=reachable(e);for(const value of Object.values(e.normalExitState))for(const child of values(value))for(const origin of child.origins){const root=roots.get(origin.root);if(!root||!localRoots.has(root.id))continue;const defining=executions.get(root.invocation);if(root.order>e.order||root.order===e.order&&defining&&parentTop(defining).id!==parentTop(e).id)fail('unexecuted output definition');if(root.kind==='store'&&defining===e&&!reached.has(root.block!))fail('unreachable output store');}}
  const readPoints:GoStartupReadPoint[]=[];
  for(const e of item.flow.executions)for(const use of e.flow.uses){
   const unknowns=new Set([...item.flow.unknowns,...e.unknowns,...e.flow.unknowns,...[...values(use.value)].flatMap(v=>v.unknowns)]),selected:GoStartupRoot[]=[];
   if(e.parent!==null||!same(use.value,e.entryState[use.slot]))unknowns.add('startup-point-transfer-not-admitted');
   for(const child of values(use.value))for(const origin of child.origins){const root=roots.get(origin.root);if(!root||!verifiedRoots.has(root.id))unknowns.add('startup-origin-transfer-unavailable');else if(localRoots.has(root.id)&&root.order>=e.order)unknowns.add('startup-same-order-origin-unavailable');else selected.push(root);}
   const complete=unknowns.size===0;
   readPoints.push({package:item.package,initializer:parentTop(e).id,order:e.order,execution:e.id,owner:e.owner,source:use.source,slot:use.slot,roots:complete?[...new Map(selected.map(root=>[root.id,{...root,package:rootPackages.get(root.id)!}])).values()]:[],coverage:complete?'complete':'partial',unknowns:[...unknowns].sort()});
  }
  // Multiple storage candidates at one evaluated source occurrence form one
  // may-read obligation. A known exact cell cannot hide an unknown wildcard.
  const groups=new Map<string,GoStartupReadPoint[]>();for(const point of readPoints){const key=JSON.stringify([point.execution,point.source.path,point.source.startOffset,point.source.endOffset]);groups.set(key,[...(groups.get(key)??[]),point]);}
  for(const group of groups.values()){const unknowns=[...new Set(group.flatMap(p=>p.unknowns))].sort();if(unknowns.length)for(const point of group){point.coverage='partial';point.roots=[];point.unknowns=unknowns;}}
  const published=new Set<string>();for(const value of Object.values(item.flow.finalState))for(const child of values(value))for(const origin of child.origins)if(origin.call){const key=assuranceDigest(origin);if(introducedCalls.has(key)||inheritedCalls?.has(key))published.add(key);}
  publishedCallOrigins.set(item.package,published);
  verifiedByPackage.set(item.package,new Set(item.flow.unknowns.length?[]:[...verifiedRoots].filter(id=>localRoots.has(id))));
  view.packages.push({sourceKind:repositoryNames.has(item.package)?'repository':'dependency',package:item.package,sourceDigest:item.sourceDigest,scheduleDigest:item.flow.scheduleDigest,roots:item.flow.roots,readPoints,unknowns:[...item.flow.unknowns]});
 }
 const handle:AdmittedGoStartupFlow=Object.freeze({kind:'AdmittedGoStartupFlow',capabilityDigest:input.expectedCapabilityDigest,policyDigest:input.expectedPolicyDigest,cacheIdentity:assuranceDigest([input.expectedCapabilityDigest,[...input.packages,...repositoryManifests].map(p=>[p.package,p.receipt.sourceDigest])]),complete:false});admitted.set(handle,structuredClone(view));return handle;
}
/** Only handles admitted in this process are accepted; callers receive a clone. */
export function getGoStartupFlowView(handle:AdmittedGoStartupFlow):GoStartupView {const value=admitted.get(handle);if(!value)fail('unadmitted handle');return structuredClone(value!);}
