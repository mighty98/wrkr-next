import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
const fail=()=>{throw Error('Invalid source-bound Go callable instantiation');};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const text=v=>typeof v==='string'&&v.length>0&&v.length<=4096&&!/[\0\r\n]/u.test(v);
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const relative=v=>text(v)&&!v.startsWith('/')&&!v.includes('\\')&&v.split('/').every(p=>p&&p!=='.'&&p!=='..');
const sortedUnique=xs=>xs.every((v,i)=>i===0||xs[i-1]<v);
/** Identity evidence only. This contract never supplies an effect/body proof. */
export function validateGoCallInstantiationIndex(value,authority){
 if(!exact(value,['kind','version','compiler','target','types','instances','memberships','omittedCalls'])||value.kind!=='GoCallInstantiationIndex'||value.version!==1||!text(value.compiler)||!text(value.target)||!integer(value.omittedCalls)||!Array.isArray(value.types)||value.types.length>16384||!Array.isArray(value.instances)||value.instances.length>4096||!Array.isArray(value.memberships)||value.memberships.length>8192||Buffer.byteLength(canonicalAssuranceJson(value))>4*1024*1024)fail();
 if(!authority||value.compiler!==authority.compiler||value.target!==authority.target||!hash(authority.buildDigest)||!hash(authority.sourceInventoryDigest)||!authority.sourceDigests||typeof authority.sourceDigests!=='object')fail();
 const inventory=Object.entries(authority.sourceDigests).sort(([a],[b])=>a<b?-1:a>b?1:0);
 if(assuranceDigest(inventory)!==authority.sourceInventoryDigest||inventory.some(([p,d])=>!relative(p)||!hash(d)))fail();
 const types=new Map(),instances=new Map();
 for(const entry of value.types){if(!exact(entry,['id','type'])||!hash(entry.id)||assuranceDigest(entry.type)!==entry.id||types.has(entry.id))fail();types.set(entry.id,entry.type);}
 const ref=id=>{if(!hash(id)||!types.has(id))fail();};const refs=ids=>{if(!Array.isArray(ids)||ids.length>512)fail();ids.forEach(ref);};
 for(const type of types.values()){
  if(!type||typeof type!=='object')fail();
  switch(type.kind){
   case 'basic':if(!exact(type,['kind','name'])||!text(type.name))fail();break;
   case 'named':if(!exact(type,['kind','package','name','declaration','arguments','captures'])||!text(type.package)||!text(type.name)||type.declaration!==null&&(!exact(type.declaration,['file','line','column'])||!relative(type.declaration.file)||!integer(type.declaration.line)||type.declaration.line===0||!integer(type.declaration.column)||type.declaration.column===0))fail();refs(type.arguments);refs(type.captures);if(!sortedUnique(type.captures))fail();break;
   case 'parameter':{const anchored=exact(type,['kind','package','owner','scope','index','constraint']);if(!text(type.package)||(anchored?(!text(type.owner)||!['function','receiver'].includes(type.scope)||!integer(type.index)||type.index>=512):(!exact(type,['kind','package','file','line','column','constraint'])||!relative(type.file)||!integer(type.line)||type.line===0||!integer(type.column)||type.column===0)))fail();ref(type.constraint);break;}
   case 'pointer':case 'slice':if(!exact(type,['kind','element']))fail();ref(type.element);break;
   case 'array':if(!exact(type,['kind','length','element'])||!integer(type.length))fail();ref(type.element);break;
   case 'map':if(!exact(type,['kind','key','element']))fail();ref(type.key);ref(type.element);break;
   case 'channel':if(!exact(type,['kind','direction','element'])||!['both','send','receive'].includes(type.direction))fail();ref(type.element);break;
   case 'tuple':if(!exact(type,['kind','elements']))fail();refs(type.elements);break;
   case 'signature':if(!exact(type,['kind','parameters','results','variadic'])||typeof type.variadic!=='boolean')fail();refs(type.parameters);refs(type.results);break;
   case 'struct':if(!exact(type,['kind','fields'])||!Array.isArray(type.fields)||type.fields.length>512)fail();for(const f of type.fields){if(!exact(f,['name','package','type','embedded','tag'])||!text(f.name)||typeof f.package!=='string'||typeof f.embedded!=='boolean'||typeof f.tag!=='string')fail();ref(f.type);}break;
   case 'interface':if(!exact(type,['kind','methods','embeddings'])||!Array.isArray(type.methods)||type.methods.length>512)fail();for(const m of type.methods){if(!exact(m,['name','package','type'])||!text(m.name)||typeof m.package!=='string')fail();ref(m.type);}refs(type.embeddings);if(!sortedUnique(type.embeddings)||!sortedUnique(type.methods.map(m=>canonicalAssuranceJson([m.package,m.name]))))fail();break;
   case 'union':if(!exact(type,['kind','terms'])||!Array.isArray(type.terms)||type.terms.length>512)fail();for(const t of type.terms){if(!exact(t,['tilde','type'])||typeof t.tilde!=='boolean')fail();ref(t.type);}if(!sortedUnique(type.terms.map(t=>canonicalAssuranceJson(t))))fail();break;
   default:fail();
  }
 }
 const children=t=>{switch(t.kind){case'named':return[...t.arguments,...t.captures];case'parameter':return[t.constraint];case'pointer':case'slice':case'array':case'channel':return[t.element];case'map':return[t.key,t.element];case'tuple':return t.elements;case'signature':return[...t.parameters,...t.results];case'struct':return t.fields.map(f=>f.type);case'interface':return[...t.methods.map(m=>m.type),...t.embeddings];case'union':return t.terms.map(t=>t.type);default:return[];}};
 const symbolic=new Map(),visiting=new Set();const visit=(id,depth=0)=>{if(depth>64||visiting.has(id))fail();if(symbolic.has(id))return symbolic.get(id);visiting.add(id);const t=types.get(id);const childFlags=children(t).map(child=>visit(child,depth+1));const result=t.kind==='parameter'||childFlags.some(Boolean);visiting.delete(id);symbolic.set(id,result);return result;};for(const id of types.keys())visit(id);
 for(const entry of value.instances){if(!exact(entry,['id','instance'])||!hash(entry.id)||assuranceDigest(entry.instance)!==entry.id||instances.has(entry.id))fail();const i=entry.instance;if(!exact(i,['origin','bindings','functionTypeArguments','receiverTypeArguments','signature','symbolic'])||!text(i.origin)||!exact(i.signature,['receiver','parameters','results','variadic'])||typeof i.signature.variadic!=='boolean'||typeof i.symbolic!=='boolean')fail();if(!Array.isArray(i.bindings)||i.bindings.length!==i.functionTypeArguments.length+i.receiverTypeArguments.length)fail();const parameters=new Set();i.bindings.forEach((binding,n)=>{if(!exact(binding,['parameter','argument']))fail();ref(binding.parameter);ref(binding.argument);if(types.get(binding.parameter).kind!=='parameter'||parameters.has(binding.parameter)||binding.argument!==[...i.functionTypeArguments,...i.receiverTypeArguments][n])fail();const parameter=types.get(binding.parameter);if(parameter.owner!==undefined&&(parameter.owner!==i.origin||parameter.scope!==(n<i.functionTypeArguments.length?'function':'receiver')||parameter.index!==(n<i.functionTypeArguments.length?n:n-i.functionTypeArguments.length)))fail();parameters.add(binding.parameter);});refs(i.functionTypeArguments);refs(i.receiverTypeArguments);refs(i.signature.parameters);refs(i.signature.results);if(i.signature.receiver!==null)ref(i.signature.receiver);const roots=[...i.functionTypeArguments,...i.receiverTypeArguments,...i.signature.parameters,...i.signature.results,...(i.signature.receiver===null?[]:[i.signature.receiver])];if(i.symbolic!==roots.some(id=>symbolic.get(id)))fail();instances.set(entry.id,i);}
 const seen=new Set();for(const m of value.memberships){if(!exact(m,['owner','path','fileDigest','startOffset','endOffset','designatorStartOffset','designatorEndOffset','instance','dispatchKind','selectionIndex','receiverIndirect'])||!text(m.owner)||!relative(m.path)||authority.sourceDigests[m.path]!==m.fileDigest||!integer(m.startOffset)||!integer(m.endOffset)||m.endOffset<=m.startOffset||!integer(m.designatorStartOffset)||!integer(m.designatorEndOffset)||m.designatorStartOffset<m.startOffset||m.designatorEndOffset>m.endOffset||m.designatorEndOffset<=m.designatorStartOffset||!instances.has(m.instance)||!['function','method-value','method-expression'].includes(m.dispatchKind)||!Array.isArray(m.selectionIndex)||m.selectionIndex.length>16||m.selectionIndex.some(n=>!integer(n))||typeof m.receiverIndirect!=='boolean')fail();const key=goCallInstantiationMembershipKey(m);if(seen.has(key))fail();seen.add(key);}
 return value;
}
export const goCallInstantiationMembershipKey=m=>canonicalAssuranceJson([m.owner,m.path,m.startOffset,m.endOffset]);
/** Declaration receipt and build identity are mandatory in every reuse key. */
export function goCallableInstanceKey(instance,authority,declaration){
 if(!exact(declaration,['domain','authority','function'])||!['repository','dependency'].includes(declaration.domain)||!hash(declaration.authority)||declaration.function!==instance.instance.origin||!hash(instance.id)||assuranceDigest(instance.instance)!==instance.id||!hash(authority.buildDigest)||!hash(authority.sourceInventoryDigest)||!text(authority.compiler)||!text(authority.target))fail();
 return assuranceDigest({kind:'GoCallableInstance',version:1,declaration,build:{compiler:authority.compiler,target:authority.target,sourceBuildDigest:authority.buildDigest,sourceInventoryDigest:authority.sourceInventoryDigest},instance:instance.id});
}
/** Bind an instance overlay to the exact independently admitted declaration
 * record, including its physical witnesses and analyzer policy authority. */
export function goCallableDeclarationAuthority(ref,record){
 if(!exact(ref,['domain','authority','function'])||!['repository','dependency'].includes(ref.domain)||!['repository-effects','dependency-effects'].includes(ref.authority)||ref.domain==='repository'&&ref.authority!=='repository-effects'||!text(ref.function)||!record||typeof record!=='object'||Array.isArray(record)||record.id!==ref.function)fail();
 return assuranceDigest({ref,record});
}
/** Runtime projections carry only their retained owners and physical sources.
 * Native full-source acquisition retains the complete index unchanged. */
export function projectGoCallInstantiationIndex(value,sourceDigests,owners,extraInstanceIds=[],extraTypeIds=[]){
 const selected=new Set(owners),memberships=value.memberships.filter(m=>selected.has(m.owner)&&sourceDigests[m.path]===m.fileDigest),ids=new Set([...memberships.map(m=>m.instance),...extraInstanceIds]);
 const instances=value.instances.filter(entry=>ids.has(entry.id)),types=new Map(value.types.map(entry=>[entry.id,entry])),wanted=new Set();
 const visit=id=>{if(wanted.has(id))return;const entry=types.get(id);if(!entry)fail();wanted.add(id);const t=entry.type;let children=[];switch(t.kind){case'named':children=[...t.arguments,...t.captures];break;case'parameter':children=[t.constraint];break;case'pointer':case'slice':case'array':case'channel':children=[t.element];break;case'map':children=[t.key,t.element];break;case'tuple':children=t.elements;break;case'signature':children=[...t.parameters,...t.results];break;case'struct':children=t.fields.map(f=>f.type);break;case'interface':children=[...t.methods.map(m=>m.type),...t.embeddings];break;case'union':children=t.terms.map(t=>t.type);break;}children.forEach(visit);};
 for(const {instance:i}of instances)[...i.bindings.flatMap(b=>[b.parameter,b.argument]),...i.functionTypeArguments,...i.receiverTypeArguments,...i.signature.parameters,...i.signature.results,...(i.signature.receiver===null?[]:[i.signature.receiver])].forEach(visit);
 extraTypeIds.forEach(visit);
 if(instances.length!==ids.size)fail();
 return {...value,types:value.types.filter(entry=>wanted.has(entry.id)),instances,memberships};
}

/** Applied only after descriptor validation; typed ordinary methods have no binders. */
export function goCallableRequiresInstantiation(instance){return instance.functionTypeArguments.length>0||instance.receiverTypeArguments.length>0;}

/** Explicit compiler classification; absence of this witness proves nothing. */
export function validateGoNativeInstanceContext(value,call,index){
 if(!exact(value,['callerNonGeneric','calleeNonGeneric','calleeInstanceId'])||value.callerNonGeneric!==true||typeof value.calleeNonGeneric!=='boolean'||(value.calleeNonGeneric?value.calleeInstanceId!==null:!hash(value.calleeInstanceId))||!index)fail();
 const origins=new Set(index.instances.filter(e=>goCallableRequiresInstantiation(e.instance)).map(e=>e.instance.origin));if(origins.has(call.owner))fail();
 const member=index.memberships.find(m=>goCallInstantiationMembershipKey(m)===goCallInstantiationMembershipKey(call));
 if(value.calleeNonGeneric){const selected=member&&index.instances.find(e=>e.id===member.instance);if(member&&(!selected||selected.instance.origin!==call.target||goCallableRequiresInstantiation(selected.instance))||origins.has(call.target))fail();}else{const entry=index.instances.find(e=>e.id===value.calleeInstanceId);if(!member||member.instance!==value.calleeInstanceId||!entry||entry.instance.origin!==call.target)fail();}
 return value;
}
