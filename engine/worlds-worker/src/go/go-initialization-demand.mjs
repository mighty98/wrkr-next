import {createHash} from 'node:crypto';

const maximumUnits=4096;
const maximumBytes=2*1024*1024;
export const GO_INITIALIZATION_WORK_CEILING=8388608;
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));
const identifier=value=>typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=4096&&Buffer.from(value).toString('utf8')===value&&!/[\u0000-\u001f\u007f]/u.test(value);
const fail=()=>{throw new Error('Invalid source-bound Go initialization demand');};

/** A scheduling request, never proof authority. Current native acquisition must
 * check each body against its own selected source/build before returning facts.
 * Undefined preserves the existing discovery path without a new cache key. */
export function normalizeGoInitializationDemand(input) {
  if(input===undefined)return undefined;
  if(!exact(input,['revision','target','units','priorUnits','workAllowance','startupPackages']))fail();
  const {revision,target,units,priorUnits=[],workAllowance=GO_INITIALIZATION_WORK_CEILING}=input;
  let startupPackages;
  if(Object.hasOwn(input,'startupPackages')){
    if(!Array.isArray(input.startupPackages)||input.startupPackages.length<1||input.startupPackages.length>32)fail();
    if(input.startupPackages.some(value=>!identifier(value)||value.startsWith('/')||value.endsWith('/')||value.split('/').some(part=>!part||part==='.'||part==='..')||/[\\\s]/u.test(value)))fail();
    startupPackages=Object.freeze([...new Set(input.startupPackages)].sort(compare));
  }
  const startupFields=startupPackages===undefined?{}:{startupPackages};
  if(typeof revision!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision))fail();
  if(typeof target!=='string'||Buffer.byteLength(target)>4096||!/^\.\/?(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/u.test(target)||target.split('/').includes('..'))fail();
  if(!Number.isSafeInteger(workAllowance)||workAllowance<1||workAllowance>GO_INITIALIZATION_WORK_CEILING)fail();
  if(!Array.isArray(units)||!Array.isArray(priorUnits)||units.length+priorUnits.length>maximumUnits||(units.length===0&&startupPackages===undefined))fail();
  const bodies=new Map();
  let inputBytes=Buffer.byteLength(JSON.stringify({kind:'GoInitializationDemand',version:1,revision,target,workAllowance,units:[],priorUnits:[],...startupFields}));
  const normalize=items=>{
    const selected=new Map();
    for(const [index,item] of items.entries()){
      if(!exact(item,['package','initializer','bodyDigest'])||!identifier(item.package)||!identifier(item.initializer)||typeof item.bodyDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(item.bodyDigest))fail();
      const descriptor={package:item.package,initializer:item.initializer,bodyDigest:item.bodyDigest};
      inputBytes+=Buffer.byteLength(JSON.stringify(descriptor))+(index?1:0);
      if(inputBytes>maximumBytes)fail();
      const key=JSON.stringify([item.package,item.initializer]);
      if(bodies.has(key)&&bodies.get(key)!==item.bodyDigest)fail();
      bodies.set(key,item.bodyDigest);
      selected.set(key,Object.freeze(descriptor));
    }
    return Object.freeze([...selected.values()].sort((a,b)=>compare(a.package,b.package)||compare(a.initializer,b.initializer)));
  };
  // Preserve requested and retained-prior roles even when one descriptor has
  // both roles. They share body identity; neither role imports an old proof.
  const request=Object.freeze({kind:'GoInitializationDemand',version:1,revision,target,workAllowance,units:normalize(units),priorUnits:normalize(priorUnits),...startupFields});
  const json=JSON.stringify(request);
  if(Buffer.byteLength(json)>maximumBytes)fail();
  return Object.freeze({request,json,digest:'sha256:'+createHash('sha256').update(json).digest('hex')});
}

/** Bind acquisition intent to the image and native receipt. This deliberately
 * does not validate or confer proof authority on individual outcome records. */
export function assertGoInitializationDemandBinding(normalized,receipt,imageLabel) {
  if(normalized===undefined){
    if(imageLabel!==undefined||receipt?.kind==='requested-initializers-v1')fail();
    return;
  }
  const {revision,target,units,priorUnits,workAllowance,startupPackages}=normalized.request??{};
  const startupFields=startupPackages===undefined?{}:{startupPackages};
  const expected=normalizeGoInitializationDemand({revision,target,units,priorUnits,workAllowance,...startupFields});
  if(normalized.json!==expected.json||normalized.digest!==expected.digest||imageLabel!==expected.digest)fail();
  const keys=['kind','version','digest','revision','target','workAllowance','requestedUnitCount','priorUnitCount','unitCount',...(startupPackages===undefined?[]:['startupPackageCount','startupPackages','startupWork'])];
  if(!exact(receipt,keys)||Object.keys(receipt).length!==keys.length)fail();
  const unique=new Set([...expected.request.units,...expected.request.priorUnits].map(unit=>JSON.stringify([unit.package,unit.initializer])));
  if(startupPackages!==undefined&&(!Number.isSafeInteger(receipt.startupWork)||receipt.startupWork<0||receipt.startupWork>Math.min(65536,workAllowance)))fail();
  const wanted={kind:'requested-initializers-v1',version:1,digest:expected.digest,revision,target,workAllowance,
    requestedUnitCount:expected.request.units.length,priorUnitCount:expected.request.priorUnits.length,unitCount:unique.size,...(startupPackages===undefined?{}:{startupPackageCount:startupPackages.length,startupPackages,startupWork:receipt.startupWork})};
  for(const key of keys)if(key==='startupPackages'?JSON.stringify(receipt[key])!==JSON.stringify(wanted[key]):receipt[key]!==wanted[key])fail();
}
