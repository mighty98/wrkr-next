import {assertGoCoordinateParity} from '@thewrkr/worlds-worker/go/go-source-coordinates';
// Project only selected dependency functions and their source-bound callees.
// A function summary can discharge hidden state access, never control effects
// or the dependency's influence on outputs. Resolve owns that interpretation.
const compare=(left,right)=>Buffer.compare(Buffer.from(left),Buffer.from(right));
const sorted=values=>[...new Set(values)].sort(compare);
const maxProjectionBytes=1024*1024;

export function projectGoDependencyEffects(inventory,unresolvedCalls,compilerFactsDigest,admittedFunctionIds){
  const native=inventory.effects;
  if(!native)return undefined;
  assertGoCoordinateParity(native);
  if(native.kind!=='GoDependencyEffects'||!(native.version===1&&native.policy==='go-value-effects-v1'||native.version===2&&native.policy==='go-input-effects-v2'||native.version===3&&native.policy==='go-input-effects-v3')||native.compilerFactsDigest!==compilerFactsDigest)throw new Error('Go dependency effects differ from the compiler inventory.');
  const packages=new Map(inventory.packages.map(item=>[item.importPath,item]));
  const nativeFunctions=new Map(native.functions.map(item=>[item.id,item]));
  if(nativeFunctions.size!==native.functions.length)throw new Error('Go dependency effects contain duplicate function identities.');
  // A v2 caller projection fixes admission before selecting possible writers.
  // Never introduce a later purity certificate merely because pruning freed
  // space, or lose a certificate used to select the writer cone.
  const functions=admittedFunctionIds===undefined?nativeFunctions:new Map([...nativeFunctions].filter(([id])=>admittedFunctionIds.has(id)));
  const roots=sorted(unresolvedCalls.flatMap(site=>site.kind==='direct'&&site.target&&packages.has(site.target.split('#',1)[0])?[site.target]:[]));
  const selected=new Set();
  const make=ids=>{
    const records=sorted(ids).map(id=>functions.get(id));
    return {kind:native.kind,version:native.version,...(native.sourceCoordinates?{sourceCoordinates:native.sourceCoordinates}:{}),policy:native.policy,policyDigest:native.policyDigest,compilerFactsDigest:native.compilerFactsDigest,limits:native.limits,roots,omittedRoots:roots.filter(id=>!ids.has(id)),functions:records,packages:sorted(records.map(item=>item.package)).map(path=>packages.get(path))};
  };
  // Admit a root's complete reachable summary subgraph atomically. Oversized
  // roots remain explicit omissions; no verified function loses a callee.
  // Preserve the useful proofs before admitting optional unknown expansion.
  // A large opaque implementation must not crowd out an independent, small
  // source-backed summary. Ordering changes admission, never the byte limit
  // or the complete-callee requirement for any admitted root.
  const admissionOrder=[...roots].sort((left,right)=>Number(functions.get(right)?.status==='verified')-Number(functions.get(left)?.status==='verified')||compare(left,right));
  for(const root of admissionOrder){
    if(selected.has(root)||!functions.has(root))continue;
    const candidate=new Set(selected),pending=[root];
    while(pending.length){
      const id=pending.pop();
      if(candidate.has(id)||!functions.has(id))continue;
      const item=functions.get(id);
      if(!packages.has(item.package))throw new Error('Go function effects lack their package source inventory.');
      candidate.add(id);pending.push(...item.calls);
    }
    const projection=make(candidate);
    if(projection.functions.length>native.limits.maxFunctions||projection.packages.length>native.limits.maxPackages||Buffer.byteLength(JSON.stringify(projection))>maxProjectionBytes)continue;
    for(const id of candidate)selected.add(id);
  }
  const result=make(selected);
  if(Buffer.byteLength(JSON.stringify(result))>maxProjectionBytes)throw new Error('Go dependency effect frontier exceeds 1 MiB.');
  return result;
}
