import {canonicalJson} from '@thewrkr/worlds-core/core/kernel';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {verifyPlan} from '@thewrkr/worlds-core/core/workload';
const hash=/^sha256:[a-f0-9]{64}$/;
const id=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const freeze=v=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
function plain(value){let nodes=0;function check(v,depth=0){if(++nodes>100000||depth>32)throw Error('Migration JSON bound exceeded');if(v===null||['string','boolean'].includes(typeof v)||typeof v==='number'&&Number.isFinite(v))return;if(!v||typeof v!=='object'||Object.getOwnPropertySymbols(v).length)throw Error('Migration requires plain JSON');const array=Array.isArray(v);if(Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype))throw Error('Migration requires plain JSON');for(const [key,d]of Object.entries(Object.getOwnPropertyDescriptors(v))){if(array&&key==='length')continue;if(!d.enumerable||!Object.hasOwn(d,'value')||['__proto__','constructor','prototype'].includes(key))throw Error('Migration requires plain JSON');check(d.value,depth+1);}}check(value);const text=JSON.stringify(value);if(Buffer.byteLength(text)>4194304)throw Error('Migration JSON byte bound exceeded');return JSON.parse(text);}
function fields(v,allowed){if(!v||Array.isArray(v)||typeof v!=='object'||Object.keys(v).some(k=>!allowed.includes(k)))throw Error('Unsupported migration field');}
function args(v){if(!Array.isArray(v)||!v.length||v.length>128||v.some(s=>typeof s!=='string'||s.includes('\0')||Buffer.byteLength(s)>65536))throw Error('Invalid migration command');return v;}
const names=plan=>[...new Set(plan.components.flatMap(c=>(c.volumes??[]).map(v=>v.name)))].sort();
/** Compile an explicit, pinned pre-start transform and independent readback contract. */
export function compileCheckpointMigration(input,{sourcePlan,destinationPlan,checkpoint}){
 verifyPlan(sourcePlan);verifyPlan(destinationPlan);const value=plain(input);
 fields(value,['apiVersion','kind','sourcePlanDigest','destinationPlanDigest','checkpointDigest','volumes','steps']);
 if(value.apiVersion!=='worlds.dev/v1alpha1'||value.kind!=='CheckpointMigration')throw Error('Expected CheckpointMigration');
 if(value.sourcePlanDigest!==sourcePlan.digest||value.destinationPlanDigest!==destinationPlan.digest||value.checkpointDigest!==checkpoint.digest||!hash.test(value.checkpointDigest))throw Error('Migration input identity mismatch');
 if(checkpoint.planDigest!==sourcePlan.digest)throw Error('Migration requires exact checkpoint source plan');
 const sourceNames=names(sourcePlan);if(!sourceNames.length||canonicalJson(sourceNames)!==canonicalJson(names(destinationPlan)))throw Error('Migration added/removed volume domains require an explicit unsupported policy');
 if(!Array.isArray(value.volumes)||value.volumes.length!==sourceNames.length)throw Error('Every migration volume needs a disposition');
 const domains=new Map();for(const v of value.volumes){fields(v,['name','mode']);if(typeof v.name!=='string'||!id.test(v.name)||!['preserve','transform'].includes(v.mode)||domains.has(v.name))throw Error('Invalid migration volume disposition');domains.set(v.name,v.mode);}
 if(canonicalJson([...domains.keys()].sort())!==canonicalJson(sourceNames))throw Error('Migration volume domain mismatch');
 if(!Array.isArray(value.steps)||!value.steps.length||value.steps.length>16)throw Error('Bounded migration steps required');
 const ids=new Set(),written=new Set(),checked=new Set();let validating=false;
 for(const step of value.steps){
  fields(step,['id','role','image','entrypoint','command','user','resources','volumes','timeoutMs','expectedStdoutDigest']);
  if(typeof step.id!=='string'||!id.test(step.id)||ids.has(step.id)||destinationPlan.components.some(c=>c.id==='migration-'+step.id))throw Error('Invalid or conflicting migration step identity');ids.add(step.id);
  if(!['transform','validate'].includes(step.role)||validating&&step.role==='transform')throw Error('All transforms must precede independent validation');if(step.role==='validate')validating=true;
  if(typeof step.image!=='string'||!hash.test(step.image))throw Error('Migration requires local pinned image content identities');args(step.entrypoint);args(step.command);
  if(typeof step.user!=='string'||!/^\d{1,10}:\d{1,10}$/.test(step.user))throw Error('Migration requires explicit numeric user');
  fields(step.resources,['cpus','memoryMb','pids']);const r=step.resources;if(!Number.isFinite(r.cpus)||r.cpus<0.01||r.cpus>64||Math.abs(r.cpus*1000-Math.round(r.cpus*1000))>1e-7||!Number.isInteger(r.memoryMb)||r.memoryMb<16||r.memoryMb>65536||!Number.isInteger(r.pids)||r.pids<1||r.pids>4096)throw Error('Invalid migration resource bounds');
  if(!Number.isInteger(step.timeoutMs)||step.timeoutMs<10||step.timeoutMs>300000||!hash.test(step.expectedStdoutDigest))throw Error('Migration timeout and expected output digest required');
  if(!Array.isArray(step.volumes)||!step.volumes.length||step.volumes.length>sourceNames.length)throw Error('Migration step requires declared volumes');const mounted=new Set();
  for(const v of step.volumes){fields(v,['name','readOnly']);if(!domains.has(v.name)||mounted.has(v.name)||typeof v.readOnly!=='boolean')throw Error('Invalid migration mount');mounted.add(v.name);if(!v.readOnly){if(step.role==='validate'||domains.get(v.name)!=='transform')throw Error('Migration validators and preserved volumes must be read-only');written.add(v.name);}if(step.role==='validate')checked.add(v.name);}
 }
 for(const [name,mode]of domains){if(!checked.has(name)||mode==='transform'&&!written.has(name))throw Error('Migration volume lacks transformation or independent validation');}
 return freeze({...value,digest:digest(canonicalJson(value))});
}
