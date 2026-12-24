import {compilerSupplementLimits,compilerWriterAuthorityKey} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {indexGoWriterAuthority} from '@thewrkr/worlds-worker/go/go-writer-authority';
const key=(source,value)=>compilerWriterAuthorityKey(source,value);

/** Follow the existing typed authority extractor's dependency links to plan
 * bounded shard reads. This produces no effect facts or alternate root choice. */
export function planGoWriterEffectReads({facts,dependency,repository,shards,targets}){
 const authority=indexGoWriterAuthority({facts,dependency,repository,shards}),shardKeys=new Map();
 for(const owner of facts.callBindingShards.owners)for(const descriptor of owner.shards)shardKeys.set(key('compiler',{kind:'GoBindingShardAuthority',version:1,owner:owner.owner,digest:descriptor.digest}),{owner:owner.owner,descriptor});
 const roots=new Map(repository.rootRefs.map(ref=>[ref.function,ref])),allRecords=[...dependency.effects.functions,...repository.functions,...repository.dependencyExtensions],needed=new Set(),outcomes=[];
 for(const target of targets){
  const ref=roots.get(target),record=ref&&(ref.authority==='dependency-effects'?dependency.effects.functions:ref.domain==='repository'?repository.functions:repository.dependencyExtensions).find(row=>row.id===target),rootKey=key('repository-effects',{kind:'GoEffectRootAuthority',version:1,target});
  const seen=new Set(),pending=ref?[rootKey]:[],targetShards=new Set();let planningStatus=null;
  while(pending.length){const id=pending.pop();if(seen.has(id))continue;seen.add(id);if(seen.size>compilerSupplementLimits.maxUnits){planningStatus='closure-bound';break;}
   const unit=authority.units.get(id),shard=shardKeys.get(id);
   if(unit)pending.push(...unit.requires);
   else if(shard){targetShards.add(shard.descriptor.digest);pending.push(authority.owners.get(shard.owner));}
   else{planningStatus='authority-unavailable';break;}
  }
  if(planningStatus===null)for(const digest of targetShards)needed.add(digest);
  outcomes.push({target,rootRef:ref??null,nativeStatus:record?.status??'unavailable',reason:ref?null:allRecords.some(row=>row.id===target)?'root-choice-unavailable':'native-provider-unavailable',planningStatus,shards:planningStatus===null?[...targetShards]:[]});
 }
 return {needed:[...needed],outcomes};
}
