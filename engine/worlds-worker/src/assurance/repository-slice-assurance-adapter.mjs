import {validExecution,observeWorldStage,observeWorldPort,observeWorldHistory} from '@thewrkr/worlds-contracts/world-observations';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {safeSlicePath,validateExecutableSlice} from '@thewrkr/worlds-contracts/slice';
import {applySeam} from '@thewrkr/worlds-contracts/seam';
import {validateControlPlan,controlReplays} from '@thewrkr/worlds-contracts/control';
import {validateWorldProgram} from '@thewrkr/worlds-contracts/world-program';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {ensureHelperImage} from '@thewrkr/worlds-worker/container/helper-image';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';

export function createRepositorySliceAssuranceAdapter({backend,mode='node-slice',timeoutMs=30000,memoryMiB=256,cpus=.5,verifyReplay}={}){
 if(!['node-slice','controlled-slice','world-slice'].includes(mode)||!backend?.run||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000||!Number.isSafeInteger(memoryMiB)||memoryMiB<64||memoryMiB>1024||!Number.isFinite(cpus)||cpus<=0)throw new Error('Invalid owned slice execution policy');
 return Object.freeze({id:mode,inputModes:['governed-source-slice'],roles:mode==='world-slice'?['trigger']:['trigger','observation'],maximumCode:'executed',maximumFidelity:'real',async execute({source,input,signal}){
  signal?.throwIfAborted();
  const world=mode==='world-slice';const program=world?validateWorldProgram(input,true):null;
  const call=world?null:sliceCall(input);
  const controls=world?program.controls:mode==='controlled-slice'?validateControlPlan(input.controls,call.arguments,true):null;
  const replays=controlReplays(controls);if(replays.length&&!verifyReplay)throw new Error('Calibrated boundary replay verification is unavailable');await Promise.all(replays.map(replay=>verifyReplay(replay)));
  const stages=world?program.stages:[call];const files=new Map();const sourceDigests={};let bytes=0;
  for(const file of new Set(stages.flatMap(stage=>stage.governedPaths))){const content=execFileSync('git',['-C',source.repository,'show',`${source.revision}:${file}`],{encoding:'utf8',maxBuffer:2*1024*1024,stdio:['ignore','pipe','pipe']});bytes+=Buffer.byteLength(content);if(bytes>2*1024*1024)throw new Error('Governed source exceeds two-megabyte limit');files.set(file,content);sourceDigests[file]='sha256:'+createHash('sha256').update(content).digest('hex');}
  const transformed=new Map();for(const stage of stages)if(stage.seam){const content=applySeam(stage.entryPath,files.get(stage.entryPath),stage.exportName,stage.seam);if(transformed.has(stage.entryPath)&&transformed.get(stage.entryPath)!==content)throw new Error('Incompatible seams for one governed source');transformed.set(stage.entryPath,content);}for(const [file,content]of transformed)files.set(file,content);
  validateExecutableSlice([...files].map(([path,content])=>({path,content})));
  await fs.mkdir(source.cacheDirectory,{recursive:true,mode:0o700});const directory=await fs.mkdtemp(path.join(source.cacheDirectory,'slice-stage-'));const name=`pw-assurance-slice-${randomUUID()}`;let lease;
  try{
   const root=path.join(directory,'source'),framework=path.join(directory,'runner');await fs.mkdir(root);await fs.mkdir(framework);
   await fs.writeFile(path.join(root,'package.json'),'{"type":"module"}',{mode:0o444});
   for(const[file,content]of files){const target=path.join(root,file);await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,content,{mode:0o444});}
   const runner=world?'world':mode==='controlled-slice'?'control':'invoke';
   for(const file of [runner+'-runner.mjs','controls.mjs'])await fs.copyFile(fileURLToPath(import.meta.resolve('@thewrkr/worlds-contracts/'+file.slice(0,-4))),path.join(framework,file));
   await fs.writeFile(path.join(framework,'input.json'),JSON.stringify(world?program:{arguments:call.arguments,...(controls?{controls}:{})}),{mode:0o444});
   const image=await ensureHelperImage(backend);lease=await createAssuranceContainerLease({backend,source,name,ttlMs:timeoutMs+60000});
   const argv=['node','--permission','--experimental-strip-types','--max-old-space-size=192','--allow-fs-read=/source','--allow-fs-read=/runner',`/runner/${runner}-runner.mjs`,...(world?['/source','/runner/input.json']:[`/source/${call.entryPath}`,call.exportName,'/runner/input.json'])];
   await backend.run(['create',...lease.createArguments,'--name',name,'--network','none','--cap-drop','ALL','--security-opt','no-new-privileges','--memory',`${memoryMiB}m`,'--memory-swap',`${memoryMiB}m`,'--cpus',String(cpus),'--pids-limit','128','--workdir','/source','--entrypoint',argv[0],image,...argv.slice(1)],{signal});
   await backend.run(['cp',root+'/.',`${name}:/source`],{signal});await backend.run(['cp',framework,`${name}:/runner`],{signal});await backend.run(['start',name],{signal});await backend.run(['wait',name],{signal,timeout:timeoutMs});
   const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal}));if(state.Running||state.OOMKilled||state.Error||state.ExitCode!==0)throw new Error('Governed source execution did not finish cleanly');
   let output=JSON.parse(await backend.run(['logs',name],{signal,maxBuffer:8*1024*1024}));
   const clean=mode==='node-slice'||(world?validExecution(output,program):validControls(output,false));
   if(mode==='controlled-slice'&&output.completed===false&&typeof output.error==='string')output={...output,value:{kind:'throw',error:output.error}};
   const status=clean?'passed':'diverged';const evidence={kind:'GovernedSourceExecution',revision:source.revision,sourceDigests,mode,image,network:'none',programDigest:assuranceDigest(input),outputDigest:assuranceDigest(output)};
   return {status,output,evidence,evidenceDigest:assuranceDigest(evidence)};
  }finally{try{await lease?.close();}finally{await fs.rm(directory,{recursive:true,force:true});}}
 }});
}
function sliceCall(value){if(!value||typeof value.entryPath!=='string'||!safeSlicePath(value.entryPath)||typeof value.exportName!=='string'||!/^[A-Za-z_$][\w$]*$/.test(value.exportName)||!Array.isArray(value.arguments)||!Array.isArray(value.governedPaths))throw new Error('Invalid governed slice call');const governedPaths=[...new Set(value.governedPaths)];if(!governedPaths.length||governedPaths.length>32||governedPaths.some(p=>typeof p!=='string'||!safeSlicePath(p))||!governedPaths.includes(value.entryPath))throw new Error('Invalid governed source paths');return {...value,governedPaths};}
function validControls(output,world){const audit=output?.control;if(!audit||!Array.isArray(audit.pending)||audit.pending.length||!Array.isArray(audit.unexpected)||audit.unexpected.length||!Array.isArray(audit.unused)||(output.completed&&audit.unused.length))return false;if(!world)return typeof output.completed==='boolean';return output.completed===true&&audit.unused.length===0&&Array.isArray(output.interventions?.unused)&&output.interventions.unused.length===0;}

export const worldObservationAssuranceAdapters = Object.freeze([['world-stage',observeWorldStage,'executed','real'],['world-port',observeWorldPort,'none','seeded'],['world-history',observeWorldHistory,'none','real']].map(([id,observe,maximumCode,maximumFidelity])=>Object.freeze({id,roles:['observation'],maximumCode,maximumFidelity,async execute({input}){const {output}=observe(input);return {status:'passed',output,evidenceDigest:assuranceDigest({id,output})};}})));
