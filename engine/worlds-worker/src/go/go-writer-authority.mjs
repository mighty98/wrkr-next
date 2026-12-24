import {compilerEvidenceUnitKey} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {createGoBindingShardVerifier,inspectGoBindingIndex} from '@thewrkr/worlds-worker/go/go-call-binding-shards';
import {dependencyEffectRef,goEffectRefKey} from '@thewrkr/worlds-worker/go/go-repository-effects';

const key=(source,value)=>compilerEvidenceUnitKey('writer-authority',source,value);
const base=kind=>({kind,version:1});
const group=(rows,field)=>{const out=new Map();for(const row of rows??[]){const value=row[field],list=out.get(value)??[];list.push(row);out.set(value,list);}return out;};
const without=(value,fields)=>Object.fromEntries(Object.entries(value).filter(([k])=>!fields.includes(k)));

/** Extract unchanged authority records only from the already authenticated raw
 * native acquisition. All references remain explicit; absent child authority
 * prevents whole-closure delivery in the common supplement selector. */
export function indexGoWriterAuthority({facts,dependency,repository,shards}){
 const inventory=inspectGoBindingIndex(facts),verify=createGoBindingShardVerifier(facts),members=new Map();
 if(!Array.isArray(shards)||shards.length>inventory.descriptors.size)throw Error('Invalid writer authority shard inventory');
 for(const member of shards){const checked=verify(member);if(members.has(checked.digest))throw Error('Duplicate writer authority shard');members.set(checked.digest,checked);}
 const units=new Map(),owners=new Map(),effects=new Map(),packages=new Map(),roots=new Map();
 const put=(source,value,requires=[])=>{const unitKey=key(source,value);if(units.has(unitKey))throw Error('Duplicate writer authority unit');units.set(unitKey,{source,value,requires});return unitKey;};
 const calls=group(facts.calls,'owner'),accesses=group(facts.directState?.accesses,'owner'),aliases=group(facts.directState?.aliases,'owner'),stateGaps=group(facts.directState?.gaps,'owner'),gaps=group(facts.gaps,'owner');
 for(const symbol of facts.symbols){
  const owner=symbol.id,value={...base('GoCompilerOwnerAuthority'),symbol,fileDigest:facts.sourceDigests[symbol.path],calls:calls.get(owner)??[],directAccesses:accesses.get(owner)??[],directAliases:aliases.get(owner)??[],directGaps:stateGaps.get(owner)??[],gaps:gaps.get(owner)??[]};
  const requires=(inventory.owners.get(owner)?.shards??[]).map(d=>key('compiler',{...base('GoBindingShardAuthority'),owner,digest:d.digest,json:''}));
  owners.set(owner,put('compiler',value,requires));
 }
 for(const member of members.values())put('compiler',{...base('GoBindingShardAuthority'),owner:member.shard.owner,digest:member.digest,json:member.json},[owners.get(member.shard.owner)]);
 const archives=new Map((dependency.selectedPackageArchives?.packages??[]).map(row=>[row.importPath,row]));
 for(const [source,domain,rows]of [['dependency-effects','dependency',dependency.packages],['repository-effects','repository',repository.repositoryPackages]])for(const pkg of rows){
  const value={...base('GoEffectPackageAuthority'),domain,package:pkg,archive:archives.get(pkg.importPath)??null};packages.set(JSON.stringify([domain,pkg.importPath]),put(source,value));
 }
 const records=[...dependency.effects.functions.map(record=>({source:'dependency-effects',record,ref:dependencyEffectRef(record.id)})),...[...repository.functions,...repository.dependencyExtensions].map(record=>({source:'repository-effects',record,ref:{domain:record.domain,authority:'repository-effects',function:record.id}}))];
 for(const {source,record,ref}of records)effects.set(goEffectRefKey(ref),key(source,{...base('GoEffectRecordAuthority'),ref,record}));
 for(const {source,record,ref}of records){
  const refs=[...record.calls,...(record.inputWrites?.writes??[]).flatMap(w=>w.via?[w.via]:[]),...(record.resultAliases?.aliases??[]).flatMap(a=>a.via?[a.via]:[])].map(r=>source==='dependency-effects'?dependencyEffectRef(typeof r==='string'?r:r.function):r);
  const required=[packages.get(JSON.stringify([ref.domain,record.package])),...(ref.domain==='repository'?[owners.get(record.id)]:[]),...refs.map(r=>effects.get(goEffectRefKey(r)))];
  // Missing native source/child means unavailable; never invent a placeholder
  // record. Its known key remains a missing dependency for callers.
  if(required.some(r=>!r))continue;
  put(source,{...base('GoEffectRecordAuthority'),ref,record},required);
 }
 for(const ref of repository.rootRefs){const target=ref.function,required=effects.get(goEffectRefKey(ref))??key(ref.authority,{...base('GoEffectRecordAuthority'),ref,record:{id:ref.function}});roots.set(target,put('repository-effects',{...base('GoEffectRootAuthority'),target,ref},[required]));}
 // Owner candidates stand independently of optional callee certificates.
 // Consumers retain an unresolved-provider frontier until an explicit root
 // choice and its complete effect closure are independently admitted.
 const headers=[];
 for(const source of ['compiler','dependency-effects','repository-effects']){
  const counts=source==='compiler'?{owners:facts.symbols.length,shards:inventory.descriptors.size,effects:0,packages:0,rootRefs:0}:source==='dependency-effects'?{owners:0,shards:0,effects:dependency.effects.functions.length,packages:dependency.packages.length,rootRefs:0}:{owners:0,shards:0,effects:repository.functions.length+repository.dependencyExtensions.length,packages:repository.repositoryPackages.length,rootRefs:repository.rootRefs.length};
  const nativeHeader=source==='compiler'?without(facts,['symbols','calls','sourceDigests','callBindingShards','directState','argumentCopies','evaluationProvenance','carrierFlow']):source==='dependency-effects'?{...without(dependency,['packages','repositoryPackages','selectedPackageArchives','effects']),effects:without(dependency.effects,['functions','omittedRoots','evaluationProvenance','carrierFlow']),archiveHeader:without(dependency.selectedPackageArchives,['packages'])}:without(repository,['functions','dependencyExtensions','rootRefs','repositoryPackages','omittedRoots','evaluationProvenance','carrierFlow']);
  headers.push({source,nativeUnitCount:Object.values(counts).reduce((n,v)=>n+v,0),header:{kind:'GoWriterAuthorityHeader',version:1,source,nativeHeader,counts}});
 }
 return {units,owners,effects,packages,roots,headers};
}
