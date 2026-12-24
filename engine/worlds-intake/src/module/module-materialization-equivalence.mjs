import fs from 'node:fs';
import path from 'node:path';
import {digest,readJson,atomicWrite} from '@thewrkr/worlds-store/core/persistence';
import {readSourceBuildImageArtifact} from '@thewrkr/worlds-worker/build/source-build-artifact';

const cachePolicyComment='\n# worlds-cache-policy: input-addressed-layers-v2\n';
const legacyCachePolicyComment='\n# worlds-cache-policy: fresh-run-retained-mounts-v1\n';
const marker=/^# worlds-source-invocation-closure sha256:[a-f0-9]{64}$/gm;
function normalizeRecipe(recipe){const matches=[...recipe.matchAll(marker)];if(matches.length!==1)return null;return {source:recipe.replace(marker,'# worlds-source-invocation-closure'),comment:matches[0][0]};}
function originalRecipe(receipt){
  const policy=receipt.buildCachePolicy;
  if(!['fresh-run-retained-mounts-v1','input-addressed-layers-v2'].includes(policy?.version)||typeof policy.recipe!=='string'||digest(policy.recipe)!==receipt.dockerfileDigest)return null;
  if(policy.version==='input-addressed-layers-v2'&&!policy.argument)return digest(policy.recipe)===policy.originalRecipeDigest?policy.recipe:null;
  if(policy.argument!=='_WORLDS_BUILD_NONCE')return null;
  const directives=[...policy.recipe.matchAll(/^ARG _WORLDS_BUILD_NONCE\r?\n/gm)];
  if(directives.length!==(policy.version==='fresh-run-retained-mounts-v1'?policy.stages:policy.refreshedStages?.length))return null;
  const original=policy.recipe.replace(/^ARG _WORLDS_BUILD_NONCE\r?\n/gm,'');
  return digest(original)===policy.originalRecipeDigest?original:null;
}
/** Migrate only identical executable recipes from the same immutable source.
 * Legacy closure comments contain scenario metadata; they are never treated
 * as proof of a missing closure record. The complete source/recipe is proof. */
export async function migrateEquivalentModuleMaterialization({cache,identity,dockerfile,verifySourceReceipt,signal}){
  const current=normalizeRecipe(dockerfile);if(!current)return null;
  if(digest(JSON.stringify(dockerfile+cachePolicyComment))!==identity.generatedDockerfileDigest)return null;
  const files=fs.readdirSync(path.join(cache.directory,'entries')).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).sort().slice(-256);
  for(const name of files){
    signal?.throwIfAborted();
    let priorHold;
    try {
    let prior,old,comparison,retained;
    try{
      const entryFile=path.join(cache.directory,'entries',name),stat=fs.lstatSync(entryFile);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>2*1024**2)continue;
      const raw=readJson(entryFile);if(!raw?.identity||raw.identity.digest===identity.digest)continue;
      if(Object.entries(identity).some(([key,value])=>!['digest','generatedDockerfileDigest'].includes(key)&&raw.identity[key]!==value))continue;
      priorHold=cache.retain(raw.identity);if(priorHold.status!=='hit')continue;prior=priorHold.entry;if(!prior||!verifySourceReceipt(prior.sourceBuildReceipt,prior.identity))continue;
      old=originalRecipe(prior.sourceBuildReceipt);if(old===null||digest(JSON.stringify(old+(prior.sourceBuildReceipt.buildCachePolicy.version==='fresh-run-retained-mounts-v1'?legacyCachePolicyComment:cachePolicyComment)))!==prior.identity.generatedDockerfileDigest)continue;
      comparison=normalizeRecipe(old);if(!comparison||comparison.source!==current.source)continue;
      const reference=prior.executionCapsule.materializations.find(item=>item.kind==='oci-archive-v1');
      retained=await readSourceBuildImageArtifact(reference,{signal});
      if(retained.audit.policyVersion!=='oci-private-key-audit-v3')continue;
    }catch(error){if(signal?.aborted)throw error;continue;}
    const acquisition=cache.acquire(identity,{owner:`equivalent-materializer-${process.pid}`});
    if(acquisition.status==='hit')return acquisition.entry;
    if(acquisition.status!=='owner')return null;
    let published=false;
    try{
      signal?.throwIfAborted();
      const directory=cache.artifactDirectory(identity);fs.mkdirSync(directory,{mode:0o700});
      const archive=path.join(directory,retained.manifest.archive);
      try{fs.linkSync(retained.archive,archive);}catch(error){if(error.code!=='EXDEV')throw error;fs.copyFileSync(retained.archive,archive,fs.constants.COPYFILE_EXCL);}
      atomicWrite(path.join(directory,'artifact.json'),retained.manifest);
      atomicWrite(path.join(directory,'retention.json'),retained.retention);
      const materializations=prior.executionCapsule.materializations.map(item=>item.kind==='oci-archive-v1'?{...item,directory}:item);
      const relocated=await readSourceBuildImageArtifact(materializations.find(item=>item.kind==='oci-archive-v1'),{signal});
      if(relocated.audit.digest!==retained.audit.digest)throw Error('Equivalent materialization archive bytes changed');
      const body={kind:'SourceMaterializationEquivalence',version:1,basis:'identical-immutable-source-and-complete-executable-recipe',fromIdentity:prior.identity.digest,toIdentity:identity.digest,priorEntryDigest:prior.digest,sourceCommit:identity.sourceCommit,sourceTree:identity.sourceTree,originalGeneratedRecipeDigest:prior.identity.generatedDockerfileDigest,newGeneratedRecipeDigest:identity.generatedDockerfileDigest,executableRecipeDigest:digest(current.source),oldComment:comparison.comment,newComment:current.comment,archiveDigest:relocated.manifest.archiveDigest,archiveAudit:relocated.audit};
      const equivalence={...body,digest:digest(body)};
      const {digest:ignored,...capsuleBody}=prior.executionCapsule;
      const executionCapsule={...capsuleBody,materializations,digest:digest({...capsuleBody,materializations})};
      const entry=cache.publish({identity,sourceBuildReceipt:prior.sourceBuildReceipt,executionCapsule,lease:acquisition.lease,equivalence});published=true;return entry;
    }catch(error){if(!published)cache.release(acquisition.lease,{cleanup:true});throw error;}
    } finally {priorHold?.release?.();}
  }
  return null;
}
