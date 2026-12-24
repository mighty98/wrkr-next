import {randomUUID} from 'node:crypto';
import {goCoverageRecipe} from '@thewrkr/worlds-worker/go/go-source-coverage';
import {goEvidenceWorkbenchOutBeforeDemand} from '@thewrkr/worlds-worker/go/go-source-trace';
import {normalizeGoInitializationDemand} from '@thewrkr/worlds-worker/go/go-initialization-demand';
import {consumeRetainedRepositoryRuntime,deriveRetainedRepositoryRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {acquireAssuranceImageLease} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';

// A Go service proof with demands used to build one evidence image per demand:
// the same selected source stage and collectors, with the demand files and the
// two demand-reading `go run` steps baked in as build layers. Every proof of a
// revision therefore paid a full owned BuildKit build (builder create, build,
// OCI export, load, audit) on the single build lane.
//
// With a workbench the build happens once per revision: the evidence stage
// itself, with its warmed Go caches, is the image. A proof then applies its
// demand here, in an owned network-none container of that image, by running
// exactly the recipe's demand steps (goTraceRecipe demandSteps, the same list
// the baked recipe turns into RUN lines) and placing the outputs where the
// evidence image keeps them. The container is committed as the proof's
// evidence image, labelled with its demands like a baked one, so every reader
// (readGoServiceEvidence, later static acquisitions) is unchanged.
//
// What differs from a baked evidence image: it is engine-local (committed, not
// an OCI-archived materialization), so it cannot be restored after the engine
// evicts it; its layers carry the toolchain and source of the workbench.
export const GO_EVIDENCE_WORKBENCH_ENV='WORLDS_GO_EVIDENCE_WORKBENCH';
export function goEvidenceWorkbenchEnabled(environment=process.env){
  const value=environment[GO_EVIDENCE_WORKBENCH_ENV];
  if(value===undefined||value==='')return false;
  if(value!=='0'&&value!=='1')throw Error(`${GO_EVIDENCE_WORKBENCH_ENV} must be 0 or 1`);
  return value==='1';
}

const fail=message=>{throw Object.assign(Error(`Go evidence workbench: ${message}`),{code:'GO_EVIDENCE_WORKBENCH_FAILED'});};
const demandLabels={evaluation:'dev.worlds.go-evaluation-demand',carrier:'dev.worlds.go-carrier-demand',initialization:'dev.worlds.go-initialization-demand'};
export const goEvidenceWorkbenchLabel='dev.worlds.go-evidence-workbench';
const applyMarker='/tmp/pw-go-evidence-apply.marker';
const quote=value=>`'${value.replaceAll("'","'\\''")}'`;

/** Applies one proof's demands to a live workbench runtime and returns the
 * demand-applied evidence runtime. On success that runtime owns the workbench's
 * hold too (its image is a child of the workbench image); its releaseImage
 * releases both. On failure the caller still owns the workbench. */
export async function applyGoServiceEvidenceDemand({backend,source,workbench,releaseWorkbench=()=>workbench.releaseImage(),demands:{initializationDemand,carrierDemand,evaluationDemand},resources,storagePolicy,signal}){
  const owned=consumeRetainedRepositoryRuntime(workbench),selection=workbench.materialized?.materialization?.runtimeSelection;
  if(selection?.purpose!=='go-service-evidence-workbench'||owned.capsule?.source?.commit!==source.revision||typeof selection.goTarget!=='string'||typeof selection.goVersion!=='string'||typeof selection.workdir!=='string')fail('runtime is not this revision\'s workbench');
  if(initializationDemand===undefined&&carrierDemand===undefined&&evaluationDemand===undefined)fail('a demand is required');
  const revision=source.revision,target=selection.goTarget;
  // The exact steps (and outputs) the baked recipe would run for these demands.
  const recipe=goCoverageRecipe({target,goVersion:selection.goVersion,revision,initializationDemand,carrierDemand,evaluationDemand});
  const outputs=recipe.evidenceRuntime.map(line=>/^COPY --from=build (\/out\/pw-go-[A-Za-z0-9_.-]+) (\/pw-go-[A-Za-z0-9_.-]+)$/u.exec(line)).map(match=>match?{from:match[1],to:match[2]}:fail('unexpected evidence output'));
  const digests={evaluation:evaluationDemand?.digest??null,carrier:carrierDemand?.digest??null,initialization:initializationDemand===undefined?null:normalizeGoInitializationDemand({...initializationDemand,revision,target}).digest};
  const cpus=Math.max(1,Math.floor(resources?.cpus??1)),memoryMB=Math.max(1024,resources?.memoryMB??2048);
  // One attempt builds the evidence image in a fresh owned container: create,
  // run exactly the recipe's demand steps, commit, lease. Every attempt starts
  // from the workbench image and repeats the same deterministic steps from
  // scratch, so a retry never reuses a partial container's state.
  const buildEvidence=async()=>{
    const id=randomUUID(),name=`pw-go-evidence-apply-${id}`;
    const exec=(script,{timeout=1800000}={})=>backend.run(['exec','--user','0:0','-w',selection.workdir,name,'/bin/sh','-c',script],{signal,timeout,tailOutput:true,includeStderr:true});
    let image,hold;
    try{
      // No --label: docker commit keeps the container's labels in the committed image, and any dev.worlds.* label
      // there that the application image lacks makes the evidence reader refuse it as different instrumentation.
      await backend.run(['create','--name',name,'--network','none','--cap-drop','ALL','--security-opt','no-new-privileges','--memory',`${memoryMB}m`,'--memory-swap',`${memoryMB}m`,'--cpus',String(cpus),'--pids-limit','4096','--entrypoint','/bin/sleep',workbench.image,'3600'],{signal,timeout:60000});
      await backend.run(['start',name],{signal,timeout:60000});
      // /out starts exactly as a baked build's demand steps find it: the
      // workbench's demand-free warm-up outputs never stand in for this demand's.
      await exec(`rm -rf /out && cp -a ${goEvidenceWorkbenchOutBeforeDemand} /out && touch ${applyMarker}`,{timeout:120000});
      for(const step of recipe.demandSteps){
        signal?.throwIfAborted();
        if(step.file!==undefined){
          if(!/^\/tmp\/pw-go-[a-z-]+\.json$/u.test(step.file))fail('unexpected demand file');
          await backend.writeStdin(['exec','-i','--user','0:0',name,'/bin/sh','-c',`cat > ${quote(step.file)}`],Buffer.from(step.content),{signal,timeout:60000});
        }else await exec(step.run);
      }
      // The outputs go where the evidence image keeps them; /out and the
      // build-cache entries the demand steps added are scratch, not evidence, so
      // the committed layer holds the outputs once.
      await exec([...outputs.map(item=>`rm -rf ${quote(item.to)} && cp -a ${quote(item.from)} ${quote(item.to)}`),'chmod -R u+w /out && rm -rf /out',`find /root/.cache/go-build -newer ${applyMarker} -type f -delete`,`rm -f ${applyMarker}`].join(' && '),{timeout:120000});
      await backend.run(['stop','--time','0',name],{signal,timeout:60000});
      const changes=[`LABEL dev.worlds.native-only="go-service-evidence-v1"`,`LABEL ${goEvidenceWorkbenchLabel}="${workbench.image}"`,
        ...Object.entries(demandLabels).flatMap(([family,label])=>digests[family]?[`LABEL ${label}="${digests[family]}"`]:[]),'CMD ["/bin/sleep","90"]'];
      image=(await backend.run(['commit',...changes.flatMap(change=>['--change',change]),name],{signal,timeout:600000})).trim();
      if(!/^sha256:[a-f0-9]{64}$/u.test(image))fail('commit returned no image identity');
      hold=await acquireAssuranceImageLease({backend,cacheDirectory:source.cacheDirectory,image,ownedImage:true,storagePolicy,signal});
      return {image,hold};
    }catch(error){
      // A committed image without a hold is an orphan of this failed attempt (a
      // retry commits a fresh one); remove it best-effort so a retry leaves nothing behind.
      if(image&&!hold)try{await backend.run(['rmi','-f',image],{timeout:60000});}catch{}
      throw error;
    }finally{
      try{await backend.run(['rm','-f',name],{timeout:60000});}catch(error){if(!/No such container/u.test(String(error?.message)))throw Object.assign(new Error('Go evidence workbench container cleanup failed',{cause:error}),{code:'CLEANUP_UNCONFIRMED'});}
    }
  };
  // A transient OCI exec/commit/create/start abort (the engine momentarily
  // refusing an exec under build/proof concurrency) is retried a bounded number
  // of times. Never retried: an aborted signal, a cleanup-unconfirmed failure,
  // or an integrity refusal from fail() ("Go evidence workbench: ..."), which
  // all carry a different message and must surface unchanged. Evidence
  // integrity is untouched: each attempt rebuilds from the workbench image.
  const transientOci=error=>/^OCI command (?:exec|commit|create|start) failed\b/u.test(String(error?.message??''))&&error?.code!=='CLEANUP_UNCONFIRMED';
  let image,hold;
  for(let attempt=1;;attempt++){
    try{({image,hold}=await buildEvidence());break;}
    catch(error){
      signal?.throwIfAborted();
      if(attempt>=3||!transientOci(error))throw error;
      await new Promise(resolve=>setTimeout(resolve,500*attempt));
    }
  }
  const imageConfig=JSON.parse(await backend.run(['image','inspect',image],{signal}))[0]?.Config;
  // The committed image carries exactly the workbench's worlds labels plus the evidence role, workbench and demand labels.
  const workbenchConfig=JSON.parse(await backend.run(['image','inspect',workbench.image],{signal}))[0]?.Config;
  const ours=labels=>Object.keys(labels??{}).filter(key=>key.startsWith('dev.worlds.')).sort();
  const expected=[...new Set([...ours(workbenchConfig?.Labels),'dev.worlds.native-only',goEvidenceWorkbenchLabel,...Object.entries(demandLabels).flatMap(([family,label])=>digests[family]?[label]:[])])].sort();
  if(JSON.stringify(ours(imageConfig?.Labels))!==JSON.stringify(expected)){try{await hold.release();}catch{}fail('committed evidence image carries unexpected labels');}
  return deriveRetainedRepositoryRuntime(workbench,{image,imageConfig,runtimeSelection:{purpose:'go-service-evidence',applicationBuilt:false,applicationExecuted:false,demandDigests:digests,workbench:{image:workbench.image,capsuleDigest:owned.capsule.digest}},release:async()=>{try{await hold.release();}finally{await releaseWorkbench();}}});
}

// One live workbench runtime per revision and materialization scope in this
// process. Every proof of a revision would otherwise re-run the materialization
// cache hit (restoring and re-auditing the ~0.5 GiB archive, about 10 s). The
// runtime is released when its last proof releases it.
const sharedWorkbenches=new Map();
export async function acquireGoEvidenceWorkbench(key,materialize){
  let entry=sharedWorkbenches.get(key);
  if(!entry){entry={refs:0,runtime:materialize()};sharedWorkbenches.set(key,entry);entry.runtime.catch(()=>{if(sharedWorkbenches.get(key)===entry)sharedWorkbenches.delete(key);});}
  entry.refs++;
  let runtime;
  try{runtime=await entry.runtime;}catch(error){entry.refs--;throw error;}
  let released=false;
  return {runtime,release:async()=>{if(released)return;released=true;if(--entry.refs>0)return;if(sharedWorkbenches.get(key)===entry)sharedWorkbenches.delete(key);await runtime.releaseImage();}};
}
