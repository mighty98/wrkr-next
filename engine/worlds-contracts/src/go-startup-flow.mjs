import {createHash} from 'node:crypto';
import {validateGoCarrierFlowResult,validateGoCarrierFlowValue,walkGoCarrierFlowValues} from './go-carrier-flow.mjs';
const fail=()=>{throw Error('Invalid bounded source-bound Go startup flow');};
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const text=x=>typeof x==='string'&&x.length>0&&Buffer.byteLength(x)<=2048&&Buffer.from(x).toString()===x;
const number=(x,max=65536,min=0)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
const sha=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/u.test(x);
const ordered=x=>Array.isArray(x)&&x.every(text)&&x.every((v,i)=>i===0||Buffer.compare(Buffer.from(x[i-1]),Buffer.from(v))<0);
const reasons=x=>ordered(x)&&x.length<=256;
const source=x=>exact(x,['path','fileDigest','startOffset','endOffset','startLine','endLine','startColumn','endColumn'])&&text(x.path)&&!x.path.startsWith('/')&&!/[\\\0\r\n]/u.test(x.path)&&x.path.split('/').every(p=>p&&p!=='.'&&p!=='..')&&sha(x.fileDigest)&&number(x.startOffset,1073741824)&&number(x.endOffset,1073741824,x.startOffset+1)&&number(x.startLine,1073741824,1)&&number(x.endLine,1073741824,x.startLine)&&number(x.startColumn,1073741824,1)&&number(x.endColumn,1073741824,1);
const canonical=x=>Array.isArray(x)?`[${x.map(canonical).join(',')}]`:x&&typeof x==='object'?`{${Object.keys(x).sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))).map(k=>`${JSON.stringify(k)}:${canonical(x[k])}`).join(',')}}`:JSON.stringify(x);
const digest=x=>'sha256:'+createHash('sha256').update(typeof x==='string'?x:canonical(x)).digest('hex');
const same=(a,b)=>canonical(a)===canonical(b);
export const goStartupFlowLimits=Object.freeze({maxPackages:32,maxExecutions:256,maxRoots:4096,maxStateSlots:1024,maxValueChildren:64,maxDepth:8,maxWork:65536,maxBytes:1048576});
/** Compact selected import-order premise. This supplies no declaration, state,
 * effect or source-body authority. Expected identity must come from admitted D. */
export function validateGoStartupOrderInventory(value,{dependencyInventoryDigest,buildDigest}={}){
 if(!exact(value,['kind','version','dependencyInventoryDigest','buildDigest','packages','digest'])||value.kind!=='GoStartupOrderInventory'||value.version!==1||!sha(dependencyInventoryDigest)||!sha(buildDigest)||value.dependencyInventoryDigest!==dependencyInventoryDigest||value.buildDigest!==buildDigest||!Array.isArray(value.packages)||value.packages.length>16384||Buffer.byteLength(JSON.stringify(value))>1048576)fail();
 const {digest:declared,...body}=value;if(!sha(declared)||digest(body)!==declared)fail();let previous,edges=0;
 for(const row of value.packages){if(!exact(row,['package','sourceDigest','imports'])||!text(row.package)||!sha(row.sourceDigest)||!ordered(row.imports)||previous!==undefined&&Buffer.compare(Buffer.from(previous),Buffer.from(row.package))>=0)fail();previous=row.package;edges+=row.imports.length;if(edges>65536)fail();}
 return value;
}
export function createGoStartupOrderInventory(packages,{dependencyInventoryDigest,buildDigest}={}){
 if(!Array.isArray(packages)||packages.length>16384)fail();
 const body={kind:'GoStartupOrderInventory',version:1,dependencyInventoryDigest,buildDigest,packages:packages.map(row=>({package:row.importPath,sourceDigest:row.sourceDigest,imports:[...row.imports]})).sort((a,b)=>Buffer.compare(Buffer.from(a.package),Buffer.from(b.package)))};
 return validateGoStartupOrderInventory({...body,digest:digest(body)},{dependencyInventoryDigest,buildDigest});
}
// An atomically abandoned budget row carries no state and is not a completed
// prefix checkpoint. Keep its uncertainty; never use it as absence authority.
const budgetFrontier=flow=>Array.isArray(flow.unknowns)&&flow.unknowns.some(reason=>typeof reason==='string'&&reason.endsWith('-budget'))&&['sources','roots','executions'].every(key=>Array.isArray(flow[key])&&flow[key].length===0)&&flow.finalState!==null&&typeof flow.finalState==='object'&&!Array.isArray(flow.finalState)&&Object.keys(flow.finalState).length===0;
export function validateGoStartupFlow(value,packages,repositoryContext){
 if(!exact(value,['kind','version','complete','policyDigest','requestedPackages','packages','omittedPackages','work','limits',...(value?.version>=2?['repositoryManifests']:[])])||value.kind!=='GoInitializationStartupCapability'||![1,2,3].includes(value.version)||value.complete!==false||!sha(value.policyDigest)||!same(value.limits,goStartupFlowLimits)||!ordered(value.requestedPackages)||value.requestedPackages.length>32||!ordered(value.omittedPackages)||!number(value.work)||!Array.isArray(value.packages)||value.packages.length>32||Buffer.byteLength(JSON.stringify(value))>1048576)fail();
 const manifests=new Map(packages.map(p=>[p.package,p])),seen=new Set();let previous,total=0;
 if(value.version>=2){
  if(!Array.isArray(value.repositoryManifests)||value.repositoryManifests.length>32)fail();let prior;
  for(const manifest of value.repositoryManifests){
   if(manifests.has(manifest.package)||prior!==undefined&&Buffer.compare(Buffer.from(prior),Buffer.from(manifest.package))>=0||!value.packages.some(row=>row.package===manifest.package))fail();
   validateRepositoryManifest(manifest,repositoryContext);manifests.set(manifest.package,manifest);prior=manifest.package;
  }
 }
 for(const item of value.packages){if(!exact(item,['package','sourceDigest','flow'])||!text(item.package)||!sha(item.sourceDigest)||seen.has(item.package)||previous!==undefined&&Buffer.compare(Buffer.from(previous),Buffer.from(item.package))>=0||!value.requestedPackages.includes(item.package))fail();previous=item.package;seen.add(item.package);
  const manifest=manifests.get(item.package);if(!manifest||manifest.inventoryStatus!=='complete'||manifest.receipt.sourceDigest!==item.sourceDigest)fail();
  total+=item.flow.work;
 }
 const items=new Map(value.packages.map(item=>[item.package,item])),done=new Set(),active=new Set(),closures=new Map();
 // The immutable dependency inventory retains the selected import graph even
 // when initializer manifests are cropped. It supplies ordering only; every
 // retained initializer still requires its independent source/state manifest.
 let orderPackages=packages;
 if(repositoryContext?.dependencyPackages!==undefined){
  const rows=repositoryContext.dependencyPackages;
  if(!Array.isArray(rows)||rows.length>16384)fail();const declared=new Map();
  for(const row of rows){if(!text(row.importPath)||!sha(row.sourceDigest)||!ordered(row.imports)||declared.has(row.importPath))fail();declared.set(row.importPath,row);}
  for(const row of packages){const selected=declared.get(row.package);if(selected&&(selected.sourceDigest!==row.receipt.sourceDigest||!same(selected.imports,row.imports)))fail();}
  orderPackages=[...rows.map(row=>({package:row.importPath,imports:row.imports})),...packages.filter(row=>!declared.has(row.package))];
 }
 if(repositoryContext?.orderInventory!==undefined){
  const header=validateGoStartupOrderInventory(repositoryContext.orderInventory,repositoryContext),selected=new Map(header.packages.map(row=>[row.package,row]));
  for(const row of packages){const original=selected.get(row.package);if(!original||original.sourceDigest!==row.receipt.sourceDigest||!same(original.imports,row.imports))fail();}
  for(const row of repositoryContext.dependencyPackages??[]){const original=selected.get(row.importPath);if(!original||original.sourceDigest!==row.sourceDigest||!same(original.imports,row.imports))fail();}
  orderPackages=header.packages;
 }
 const schedule=value.version===3?startupPackageOrder(orderPackages,repositoryContext?.compilerPackages??[]):null;
 const visit=name=>{if(done.has(name))return;if(active.has(name))fail();active.add(name);const item=items.get(name),foreign=new Map();let prefix;
  if(value.version===3){const f=item.flow;if(!Array.isArray(f.prerequisites)||f.prerequisites.length>32||!Object.hasOwn(f,'prefix'))fail();let previous;for(const ref of f.prerequisites){if(!exact(ref,['package','sourceDigest','flowDigest'])||!text(ref.package)||ref.package===name||!sha(ref.sourceDigest)||!sha(ref.flowDigest)||previous!==undefined&&Buffer.compare(Buffer.from(previous),Buffer.from(ref.package))>=0)fail();previous=ref.package;const provider=items.get(ref.package);if(!provider||provider.sourceDigest!==ref.sourceDigest||digest(provider.flow)!==ref.flowDigest)fail();visit(ref.package);foreign.set(ref.package,provider);for(const [name,prior]of closures.get(ref.package))foreign.set(name,prior);}if(f.prefix!==null){if(!f.prerequisites.some(ref=>same(ref,f.prefix)))fail();prefix=items.get(f.prefix.package);} }
  if(value.version===3&&!budgetFrontier(item.flow)){if(schedule){const rank=schedule.get(name);if(rank===undefined)fail();const preceding=[...items.values()].filter(row=>!budgetFrontier(row.flow)&&schedule.get(row.package)<rank).sort((a,b)=>schedule.get(a.package)-schedule.get(b.package));const latest=preceding.at(-1);if((latest?.package??null)!==(prefix?.package??null)||[...foreign.keys()].some(p=>schedule.get(p)>=rank))fail();if(latest&&[...schedule].some(([p,r])=>r>schedule.get(latest.package)&&r<rank&&(!items.has(p)||budgetFrontier(items.get(p).flow)))&&!item.flow.unknowns.includes('startup-imported-prefix-unavailable'))fail();}else if(!item.flow.unknowns.includes('startup-imported-prefix-unavailable'))fail();}
  validatePackage(item.flow,manifests.get(name),value.policyDigest,value.version,foreign,prefix);closures.set(name,foreign);active.delete(name);done.add(name);
 };for(const name of items.keys())visit(name);
 if(total>value.work||value.omittedPackages.some(name=>!value.requestedPackages.includes(name)||seen.has(name))||value.requestedPackages.some(name=>!seen.has(name)&&!value.omittedPackages.includes(name)))fail();
 return value;
}
// Reconstruct the Go package initialization order from admitted import inventories.
// Missing graph nodes cannot establish a latest prefix and retain an explicit frontier.
function startupPackageOrder(dependencies,repository){
 const graph=new Map();let edges=0,complete=true;
 for(const row of [...dependencies,...repository]){if(!text(row.package)||!ordered(row.imports)||graph.has(row.package)&&!same(graph.get(row.package),row.imports))return null;graph.set(row.package,row.imports);if(row.inventoryStatus!==undefined&&row.inventoryStatus!=='complete')complete=false;edges+=row.imports.length;if(graph.size>16384||edges>65536)return null;}
 const waiting=new Map(),users=new Map(),ready=[];
 const less=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))<0;
 const push=value=>{ready.push(value);let i=ready.length-1;while(i){const p=(i-1)>>1;if(!less(ready[i],ready[p]))break;[ready[i],ready[p]]=[ready[p],ready[i]];i=p;}};
 const pop=()=>{const result=ready[0],last=ready.pop();if(ready.length){ready[0]=last;let i=0;while(true){let c=i*2+1;if(c>=ready.length)break;if(c+1<ready.length&&less(ready[c+1],ready[c]))c++;if(!less(ready[c],ready[i]))break;[ready[i],ready[c]]=[ready[c],ready[i]];i=c;}}return result;};
 for(const [name,imports]of graph){waiting.set(name,imports.length);if(!imports.length)push(name);for(const dep of imports){if(!graph.has(dep))complete=false;const list=users.get(dep)??[];list.push(name);users.set(dep,list);}}
 if(!complete)return null;const ranks=new Map();while(ready.length){const name=pop();ranks.set(name,ranks.size);for(const user of users.get(name)??[]){const n=waiting.get(user)-1;waiting.set(user,n);if(n===0)push(user);}}return ranks.size===graph.size?ranks:null;
}
function validateRepositoryManifest(m,context){
 if(!context||!exact(m,['kind','version','package','receipt','imports','fileOrder','inventoryStatus','variables','initializers','unknowns'])||m.kind!=='GoRepositoryStartupManifest'||m.version!==1||!text(m.package)||m.inventoryStatus!=='complete'||!ordered(m.imports)||!ordered(m.fileOrder)||!reasons(m.unknowns)||!Array.isArray(m.variables)||m.variables.length>16384||!Array.isArray(m.initializers)||m.initializers.length>16384)fail();
 const r=m.receipt;if(!exact(r,['importPath','directory','scope','sourceDigest','files'])||r.importPath!==m.package||!text(r.directory)||r.scope!=='compiler-selected-go-source-v1'||!sha(r.sourceDigest)||!Array.isArray(r.files)||r.files.length>8192)fail();
 const compiler=context.compilerPackages.filter(row=>row.package===m.package);if(compiler.length!==1||!same(compiler[0].imports,m.imports))fail();
 const prefix=m.package+'#',suffix=':package-init',paths=[];
 for(const id of compiler[0].zeroInitializers){if(!id.startsWith(prefix)||!id.endsWith(suffix))fail();paths.push(id.slice(prefix.length,-suffix.length));}
 paths.sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));if(!ordered(paths)||!same(paths,m.fileOrder)||!same(paths,r.files.map(file=>file.path)))fail();
 for(const file of r.files){if(!exact(file,['path','digest','kind'])||file.kind!=='go'||!text(file.path)||file.path.startsWith('/')||/[\\\0\r\n]/u.test(file.path)||file.path.split('/').some(p=>!p||p==='.'||p==='..')||!sha(file.digest)||context.sourceDigests[file.path]!==file.digest||file.path.slice(0,file.path.lastIndexOf('/')<0?0:file.path.lastIndexOf('/'))!==(r.directory==='.'?'':r.directory))fail();}
 if(digest(r.files.map(file=>`go\0${file.path}\0${file.digest}\n`).join(''))!==r.sourceDigest)fail();
 const existing=context.repositoryPackages.filter(row=>row.importPath===m.package);if(existing.length>1||existing.length===1&&!same(existing[0],r))fail();
 const files=new Map(r.files.map(file=>[file.path,file.digest])),variables=new Set();let previous;
 const extent=row=>text(row.path)&&files.get(row.path)===row.fileDigest&&number(row.startOffset,1073741824)&&number(row.endOffset,1073741824,row.startOffset+1)&&number(row.startLine,1073741824,1)&&number(row.endLine,1073741824,row.startLine);
 for(const v of m.variables){if(!exact(v,['id','name','type','path','fileDigest','startOffset','endOffset','startLine','endLine'])||!text(v.name)||!text(v.type)||v.id!==m.package+'#var:'+v.name||variables.has(v.id)||previous!==undefined&&Buffer.compare(Buffer.from(previous),Buffer.from(v.id))>=0||!extent(v))fail();variables.add(v.id);previous=v.id;}
 const compilerVariables=new Map(compiler[0].variableInitializers.map(row=>[row.owner,row.variables]));const compilerFunctions=new Set(compiler[0].functionInitializers);if(compilerVariables.size!==compiler[0].variableInitializers.length||compilerFunctions.size!==compiler[0].functionInitializers.length)fail();
 const ids=new Set();for(const [order,e] of m.initializers.entries()){if(!exact(e,['id','kind','order','path','fileDigest','bodyDigest','startOffset','endOffset','startLine','endLine','targets'])||!['variable','function'].includes(e.kind)||e.order!==order||!extent(e)||!sha(e.bodyDigest)||e.id!==`${m.package}#${e.path}:${e.kind}-init@${e.startOffset}`||ids.has(e.id)||!Array.isArray(e.targets)||new Set(e.targets).size!==e.targets.length||!e.targets.every(id=>variables.has(id))||e.kind==='function'&&e.targets.length)fail();if(e.kind==='variable'){const expected=compilerVariables.get(e.id);if(!expected||!same([...expected].sort(),[...e.targets].sort()))fail();compilerVariables.delete(e.id);}else{const owner=`${m.package}#init@${e.path}:${e.startOffset}`;if(!compilerFunctions.delete(owner))fail();}ids.add(e.id);}
 if(compilerVariables.size||compilerFunctions.size)fail();
}
function validatePackage(flow,manifest,policy,version,foreign=new Map(),prefix){
 if(!exact(flow,['sources','kind','version','scope','complete','policyDigest','scheduleDigest','roots','executions','finalState','work','unknowns',...(version===3?['prerequisites','prefix']:[])])||flow.kind!=='GoInitializationStartupFlow'||flow.version!==1||flow.scope!=='ordered-typed-startup-may-provenance-v1'||flow.complete!==false||flow.policyDigest!==policy||!number(flow.work)||!reasons(flow.unknowns)||!Array.isArray(flow.roots)||flow.roots.length>4096||!Array.isArray(flow.executions)||flow.executions.length>256)fail();
 if(!Array.isArray(flow.sources)||flow.sources.length>8192)fail();let priorSource;const files=new Map(manifest.receipt.files.map(file=>[file.path,file]));for(const row of flow.sources){if(!exact(row,['path','fileDigest','contentBase64'])||!text(row.path)||!sha(row.fileDigest)||typeof row.contentBase64!=='string'||row.contentBase64.length>1048576||priorSource!==undefined&&Buffer.compare(Buffer.from(priorSource),Buffer.from(row.path))>=0)fail();priorSource=row.path;const file=files.get(row.path),bytes=Buffer.from(row.contentBase64,'base64');if(!file||file.kind!=='go'||file.digest!==row.fileDigest||bytes.toString('base64')!==row.contentBase64||digest(bytes.toString('utf8'))!==row.fileDigest||!Buffer.from(bytes.toString('utf8')).equals(bytes))fail();}
 const schedule=manifest.initializers.map(({id,order,kind,path,fileDigest,bodyDigest,targets})=>({id,order,kind,path,fileDigest,bodyDigest,targets}));if(flow.scheduleDigest!==digest(schedule))fail();
 const roots=new Map(),executions=new Map(),variables=new Map(manifest.variables.map(x=>[x.id,x]));
 for(const row of flow.roots){if(!exact(row,['id','kind','owner','order','invocation','source','type','variable','block'])||!text(row.id)||roots.has(row.id)||!['zero','store','allocation','allocation-value','allocation-zero'].includes(row.kind)||!text(row.owner)||!number(row.order,manifest.initializers.length-1,-1)||!text(row.invocation)||!source(row.source)||!text(row.type)||row.type==='unknown'||row.variable!==null&&!variables.has(row.variable)||row.block!==null&&!number(row.block,255))fail();if(row.id!==`${manifest.package}#startup:${row.kind}:${row.invocation}:${row.source.path}:${row.source.startOffset}:${row.block??-1}`)fail();roots.set(row.id,row)}
 const foreignRoots=new Map([...foreign.values()].flatMap(item=>item.flow.roots.map(root=>[root.id,root])));
 const additionalOrigin=origin=>{const root=roots.get(origin.root)??foreignRoots.get(origin.root);return !!root&&origin.kind===`startup-${root.kind}`&&origin.type===root.type&&same(origin.declaration,root.source)&&origin.call===null&&origin.role===(root.kind==='allocation'?'carrier':'value-dependency')};
 const checkValue=(v,order)=>{validateGoCarrierFlowValue(v,{additionalOrigin});for(const nested of walkGoCarrierFlowValues(v))for(const origin of nested.origins){if(!Object.hasOwn(origin,'role'))fail();const root=roots.get(origin.root);if(root&&root.order>order)fail()}};
 const state=(x,order)=>{if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length>1024)fail();for(const [key,v]of Object.entries(x)){if(!text(key))fail();checkValue(v,order)}};
 for(const e of flow.executions){
  if(!exact(e,['id','owner','order','kind','source','declarationDigest','signature','parent','callSource','targets','entryState','normalExitState','normalExits','flow','slots','unknowns',...(version>=2&&Object.hasOwn(e,'callbackCalleeSource')?['callbackCalleeSource']:[]),...(version>=2&&Object.hasOwn(e,'boundedLoops')?['boundedLoops']:[])])||!text(e.id)||executions.has(e.id)||!text(e.owner)||!number(e.order,manifest.initializers.length-1)||!['variable','function','call'].includes(e.kind)||!source(e.source)||!sha(e.declarationDigest)||!text(e.signature)||e.signature==='unknown'||e.parent!==null&&!text(e.parent)||e.callSource!==null&&!source(e.callSource)||!Array.isArray(e.targets)||e.targets.length>64||!e.targets.every(x=>variables.has(x))||!Array.isArray(e.slots)||e.slots.length>1024||!reasons(e.unknowns))fail();
  if(Object.hasOwn(e,'callbackCalleeSource')&&(e.kind!=='call'||!source(e.callbackCalleeSource)||!e.callSource||e.callbackCalleeSource.path!==e.callSource.path||e.callbackCalleeSource.fileDigest!==e.callSource.fileDigest||e.callbackCalleeSource.startOffset!==e.callSource.startOffset||e.callbackCalleeSource.endOffset>=e.callSource.endOffset))fail();
  validateGoCarrierFlowResult(e.flow,{additionalOrigin,startup:true});if(e.flow.owner!==e.owner||e.flow.path!==e.source.path||e.flow.sourceDigest!==e.source.fileDigest||e.flow.bodyDigest!==e.declarationDigest)fail();
  const ids=new Set(e.flow.blocks.map(b=>b.id));if(!Array.isArray(e.normalExits)||e.normalExits.some((id,index)=>!ids.has(id)||!['exit','return'].includes(e.flow.blocks[id].kind)||index>0&&id<=e.normalExits[index-1]))fail();
  if(Object.hasOwn(e,'boundedLoops')){
   if(!Array.isArray(e.boundedLoops)||e.boundedLoops.length>32)fail();const claimed=new Set();
   for(const loop of e.boundedLoops){if(!exact(loop,['source','induction','initialValue','iterationCount','init','finalCondition','iterations'])||!source(loop.source)||!source(loop.induction)||loop.source.path!==e.source.path||loop.source.fileDigest!==e.source.fileDigest||loop.source.startOffset<e.source.startOffset||loop.source.endOffset>e.source.endOffset||!number(loop.initialValue,2147483647)||!number(loop.iterationCount,32)||!Array.isArray(loop.iterations)||loop.iterations.length!==loop.iterationCount)fail();const take=id=>{if(!ids.has(id)||claimed.has(id))fail();claimed.add(id);return e.flow.blocks[id]};const init=take(loop.init),final=take(loop.finalCondition);if(init.kind!=='statement'||final.kind!=='condition'||final.edges.length!==1||final.edges[0].kind!=='false'||init.edges.length!==1||init.edges[0].kind!=='normal'||init.edges[0].to!==(loop.iterations[0]?.condition??loop.finalCondition))fail();for(const [index,it]of loop.iterations.entries()){if(!exact(it,['value','condition','store','post'])||it.value!==loop.initialValue+index)fail();const condition=take(it.condition),store=take(it.store),post=take(it.post),edge=(block,to,kind)=>block.edges.length===1&&block.edges[0].to===to&&block.edges[0].kind===kind;if(condition.kind!=='condition'||store.kind!=='statement'||post.kind!=='statement'||!edge(condition,it.store,'true')||!edge(store,it.post,'normal')||!edge(post,loop.iterations[index+1]?.condition??loop.finalCondition,'normal'))fail();}}
  }
  state(e.entryState,e.order);state(e.normalExitState,e.order);for(const use of e.flow.uses)checkValue(use.value,e.order);for(const returned of e.flow.returns)for(const value of returned.values)checkValue(value,e.order);for(const store of e.flow.stores){checkValue(store.value,e.order);checkValue(store.location.address,e.order);if(store.location.update==='strong-owned-startup'&&(store.kind!=='shared'||store.location.ordering!=='stable'||store.location.address.unknowns.length||store.location.address.origins.length!==1||store.location.address.origins[0].kind!=='startup-allocation'))fail()}
  if(e.kind!=='call'){const i=manifest.initializers[e.order];if(e.id!==i.id||e.owner!==i.id||e.kind!==i.kind||e.parent!==null||e.callSource!==null||e.source.path!==i.path||e.source.fileDigest!==i.fileDigest||e.source.startOffset!==i.startOffset||e.source.endOffset!==i.endOffset||e.declarationDigest!==i.bodyDigest||!same(e.targets,i.targets))fail()}else if(e.parent===null||e.callSource===null||e.targets.length)fail();
  executions.set(e.id,e);
 }
 for(const e of flow.executions)if(e.parent!==null){const parent=executions.get(e.parent);if(!parent||parent.order!==e.order||e.callSource.path!==parent.source.path||e.callSource.fileDigest!==parent.source.fileDigest||e.callSource.startOffset<parent.source.startOffset||e.callSource.endOffset>parent.source.endOffset)fail();const visited=new Set([e.id]);for(let p=parent;p;p=p.parent===null?undefined:executions.get(p.parent)){if(visited.has(p.id)||visited.size>16)fail();visited.add(p.id)}}
 for(const root of roots.values()){
  if(root.kind==='zero'){const variable=variables.get(root.variable);if(!variable||root.order!==-1||root.owner!==variable.id||root.invocation!=='package-zero'||root.block!==null||root.source.path!==variable.path||root.source.fileDigest!==variable.fileDigest||root.source.startOffset!==variable.startOffset||root.source.endOffset!==variable.endOffset||root.type!==variable.type)fail();continue}
  const e=executions.get(root.invocation);if(!e||root.order!==e.order||root.owner!==e.owner||root.source.path!==e.source.path||root.source.fileDigest!==e.source.fileDigest)fail();
  if(root.kind==='store'){if(root.block===null||!e.flow.stores.some(store=>store.block===root.block&&same(store.lhs,root.source)))fail()}else if(root.block!==null||root.source.startOffset<e.source.startOffset||root.source.endOffset>e.source.endOffset)fail();
 }
 // Startup origins are point-specific. A source-verified definition in the
 // same package is not by itself an available reaching value.
 const blockFor=(e,range)=>{const matches=e.flow.blocks.filter(b=>b.kind!=='exit'&&b.startOffset<=range.startOffset&&b.endOffset>=range.endOffset);return matches.length===1?matches[0].id:null};
 const reaches=(e,from,to,nonempty=false)=>{const seen=new Set(),todo=nonempty?[...e.flow.blocks[from].edges.map(x=>x.to)]:[from];while(todo.length){const n=todo.pop();if(n===to)return true;if(seen.has(n))continue;seen.add(n);todo.push(...e.flow.blocks[n].edges.map(x=>x.to))}return false};
 const occurrence=(root,target)=>{let owner=executions.get(root.invocation);if(!owner)return null;if(owner.id===target.id)return {block:root.block??blockFor(owner,root.source),source:root.source};const seen=new Set();while(owner&&owner.parent!==null){if(seen.has(owner.id))fail();seen.add(owner.id);if(owner.parent===target.id)return {block:blockFor(target,owner.callSource),source:owner.callSource};owner=executions.get(owner.parent)}return null};
 const available=(root,e,block,point,entry=false)=>{
  if(root.order<e.order)return true;if(root.order>e.order)return false;
  if(entry){if(e.parent===null)return false;const parent=executions.get(e.parent),b=blockFor(parent,e.callSource);return b!==null&&available(root,parent,b,e.callSource,false)}
  const origin=occurrence(root,e);
  if(origin&&origin.block!==null){if(origin.block!==block)return reaches(e,origin.block,block);return (root.kind!=='store'||root.invocation!==e.id)&&origin.source.endOffset<=point.startOffset||reaches(e,block,block,true)}
  // An ancestor or prior sibling must already occur in the authenticated entry
  // state. Never admit an arbitrary same-order invocation merely by order.
  return Object.values(e.entryState).some(v=>[...walkGoCarrierFlowValues(v)].some(child=>child.origins.some(o=>o.root===root.id)));
 };
 for(const e of flow.executions){
  const reached=new Set(),pending=[e.flow.entry];while(pending.length){const b=pending.pop();if(reached.has(b))continue;reached.add(b);pending.push(...e.flow.blocks[b].edges.map(x=>x.to))}
  const expected=[...reached].filter(id=>['exit','return'].includes(e.flow.blocks[id].kind)).sort((a,b)=>a-b);if(e.flow.solverStatus==='fixed-point'&&!same(expected,e.normalExits))fail();
  for(const v of Object.values(e.entryState))for(const child of walkGoCarrierFlowValues(v))for(const origin of child.origins){const root=roots.get(origin.root);if(root&&!available(root,e,e.flow.entry,e.source,true))fail()}
  for(const store of e.flow.stores)for(const child of walkGoCarrierFlowValues(store.location.address))for(const origin of child.origins){const root=roots.get(origin.root);if(root&&!available(root,e,store.block,store.lhs))fail()}
  for(const use of e.flow.uses)for(const child of walkGoCarrierFlowValues(use.value))for(const origin of child.origins){const root=roots.get(origin.root);if(root&&!available(root,e,use.block,use.source))fail()}
 }
 // A budget frontier has no observed entry snapshot to compare with a
 // predecessor. Requiring inherited slots here would turn an honest unknown
 // into an invalid artifact.
 if(version===3&&!budgetFrontier(flow)){
  const first=flow.executions.find(e=>e.parent===null&&e.order===0),entry=first?.entryState??flow.finalState,previous=prefix?.flow.finalState??{};
  const local=key=>key.startsWith(manifest.package+'#');
  const prefixCompatible=(value,prior,key)=>{if(key==='unknowns'){return Array.isArray(value)&&Array.isArray(prior)&&prior.every(reason=>value.includes(reason))&&value.every(reason=>prior.includes(reason)||reason==='startup-imported-prefix-unavailable');}if(value===null||prior===null||typeof value!=='object'||typeof prior!=='object')return same(value,prior);if(Array.isArray(value)!==Array.isArray(prior)||!same(Object.keys(value).sort(),Object.keys(prior).sort()))return false;return Object.keys(prior).every(name=>prefixCompatible(value[name],prior[name],name));};
  // The collector could not place this package in the startup order and
  // started it from an empty imported state, declaring that unknown. Like a
  // budget frontier, that honest gap inherits nothing to compare.
  const unplaced=Array.isArray(flow.unknowns)&&flow.unknowns.includes('startup-imported-prefix-unavailable')&&Object.keys(entry).every(local);
  if(!unplaced){
  for(const [key,value]of Object.entries(entry))if(!local(key)){if(!Object.hasOwn(previous,key)||!prefixCompatible(value,previous[key]))fail();}
  for(const key of Object.keys(previous))if(!local(key)&&!Object.hasOwn(entry,key))fail();
  }
 }
 const top=flow.executions.filter(e=>e.parent===null).sort((a,b)=>a.order-b.order);if(top.some((e,index)=>e.order!==index)||top.length!==manifest.initializers.length&&!flow.unknowns.length)fail();
 for(let i=1;i<top.length;i++)if(!same(top[i-1].normalExitState,top[i].entryState))fail();
 state(flow.finalState,manifest.initializers.length-1);if(top.length&&!same(flow.finalState,top.at(-1).normalExitState))fail();
}
