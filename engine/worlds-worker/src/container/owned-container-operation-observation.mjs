import {createHash} from 'node:crypto';
import {readFile, writeFile, lstat} from 'node:fs/promises';
import path from 'node:path';

const hash=/^sha256:[a-f0-9]{64}$/;
const containerId=/^[a-f0-9]{12,128}$/;
const ownedName=/^pw-[a-z0-9][a-z0-9-]{0,90}$/;
const secretFlags=new Set(['-e','--env','--env-file','--secret','--password','--token','--apikey','--api-key']);
const forbiddenCreateFlags=new Set(['--name','--volume','-v','--mount','--publish','-p','--network','--privileged','--pid','--ipc']);
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);
const json=canonical;
const refusal=(code,message,identity)=>({kind:'WorldsOwnedContainerOperationObservation',version:1,status:'refused',identity,refusal:{code,message},redaction:'No raw argv, logs, input bytes, output bytes, environment, or provider credentials are retained.'});
const finalize=value=>{const {digest:ignored,...body}=value;return Object.freeze({...body,digest:sha(json(body))});};
function fail(code,message){const error=new Error(message);error.code=code;throw error;}
function text(value,name,max=512){if(typeof value!=='string'||!value||value.includes('\0')||Buffer.byteLength(value)>max)fail('INVALID_REQUEST',`${name} is invalid`);return value;}
function absolute(value,name){text(value,name,4096);if(!path.isAbsolute(value))fail('INVALID_REQUEST',`${name} must be absolute`);return path.resolve(value);}
function safeContainerPath(value,name){text(value,name,1024);if(!/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(value)||value.includes('/../'))fail('INVALID_REQUEST',`${name} must be a normalized container file path`);return value;}
function digestValue(value,name){if(!hash.test(value??''))fail('INVALID_REQUEST',`${name} must be a sha256 identity`);return value;}
function resourceArgs(resources={}){const memoryMb=resources.memoryMb??128,cpus=resources.cpus??0.25,pids=resources.pids??64;if(!Number.isSafeInteger(memoryMb)||memoryMb<64||memoryMb>4096||typeof cpus!=='number'||!Number.isFinite(cpus)||cpus<=0||cpus>2||!Number.isSafeInteger(pids)||pids<16||pids>512)fail('INVALID_REQUEST','bounded operation resources are invalid');return {receipt:{memoryMb,cpus,pids},args:['--memory',`${memoryMb}m`,'--memory-swap',`${memoryMb}m`,'--cpus',String(cpus),'--pids-limit',String(pids)]};}
function safeArgs(args){if(!Array.isArray(args)||args.length>128||args.some(value=>typeof value!=='string'||!value||value.includes('\0')||Buffer.byteLength(value)>4096))fail('INVALID_REQUEST','create arguments are invalid');for(const value of args){if(secretFlags.has(value.toLowerCase()))fail('SECRET_BEARING_CREATE_ARGUMENT','secret-bearing create arguments are refused');if(forbiddenCreateFlags.has(value))fail('UNOWNED_ISOLATION_ARGUMENT','container name, mount, port, network, or privilege options are worker-owned');}return [...args];}
function parseInspect(raw,expectedId,image,limits){let record;try{record=JSON.parse(raw);}catch{fail('INSPECT_INVALID','owned container inspect is not JSON');}if(!Array.isArray(record)||record.length!==1||!record[0]||typeof record[0]!=='object')fail('INSPECT_INVALID','owned container inspect cardinality is invalid');const item=record[0], id=String(item.Id??'');if(!containerId.test(id)||id!==expectedId)fail('CONTAINER_IDENTITY_CHANGED','owned container identity changed');if(item.Config?.Image!==image)fail('IMAGE_IDENTITY_CHANGED','owned container image changed');const host=item.HostConfig??{};if(host.NetworkMode!=='none'||host.ReadonlyRootfs!==true||Object.keys(host.PortBindings??{}).length||Array.isArray(host.Binds)&&host.Binds.length)fail('ISOLATION_REGRESSION','owned container does not retain networkless no-mount no-port read-only isolation');if(limits&&(host.Memory!==limits.memoryMb*1024*1024||host.MemorySwap!==limits.memoryMb*1024*1024||host.NanoCpus!==Math.round(limits.cpus*1e9)||host.PidsLimit!==limits.pids))fail('RESOURCE_ENFORCEMENT_REGRESSION','owned container resource limits were not enforced');if(!Array.isArray(item.Mounts)||item.Mounts.some(mount=>mount?.Type!=='tmpfs'))fail('ISOLATION_REGRESSION','owned container has a non-tmpfs mount');return item;}
function stateProjection(item){const state=item?.State??{};return {id:item.Id,status:state.Status,running:state.Running,exitCode:state.ExitCode,oomKilled:state.OOMKilled,startedAt:state.StartedAt,finishedAt:state.FinishedAt};}
async function workerRun(backend,args,code){try{return await backend.run(args);}catch{fail(code,'owned backend command did not complete');}}
async function regularFile(file,code){const entry=await lstat(file).catch(()=>null);if(!entry||!entry.isFile()||entry.isSymbolicLink())fail(code,'required regular file is missing');return entry;}

/**
 * Execute a source/provider-neutral, non-networked container operation with
 * host-file injection and capture. The durable result contains identities only;
 * all potentially sensitive bytes and command arguments remain outside it.
 */
export async function observeOwnedContainerOperation({backend,sourceDigest,image,operationId,containerName,createArgs=[],input,output}={}){
  if(!backend||typeof backend.run!=='function')fail('OWNED_BACKEND_REQUIRED','an owned container backend is required');
  const identity={sourceDigest:digestValue(sourceDigest,'sourceDigest'),image:digestValue(image,'image'),operationId:text(operationId,'operationId',256),containerName:text(containerName,'containerName',96)};
  if(!ownedName.test(identity.containerName))fail('INVALID_REQUEST','containerName must be a unique pw-* owned name');
  const args=safeArgs(createArgs),inputFile=absolute(input?.file,'input.file'),inputDestination=safeContainerPath(input?.destination,'input.destination'),outputFile=absolute(output?.file,'output.file'),outputSource=safeContainerPath(output?.source,'output.source');
  if(inputDestination===outputSource)fail('INVALID_REQUEST','input and output paths must differ');
  if(!inputDestination.startsWith('/tmp/')||!outputSource.startsWith('/tmp/'))fail('ACTIVE_TMPFS_PATH_REQUIRED','owned operation input and output must stay under the worker-owned /tmp tmpfs');
  let createdId=null, cleanup={containerAbsent:false}, outcome;
  const requestDigest=sha(json({sourceDigest:identity.sourceDigest,image:identity.image,operationId:identity.operationId,containerName:identity.containerName,createArgsDigest:sha(json(args)),input:{destination:inputDestination},output:{source:outputSource}}));
  if(await lstat(outputFile).then(()=>true,()=>false))fail('OUTPUT_DESTINATION_NOT_FRESH','output destination must be fresh');
  try{
    const inputStat=await regularFile(inputFile,'INPUT_MISSING');if(inputStat.size<1||inputStat.size>16*1024*1024)fail('INPUT_BYTES_INVALID','input bytes must be between 1 byte and 16 MiB');const inputBytes=await readFile(inputFile);const inputDigest=sha(inputBytes);
    const createCommand=['create','--name',identity.containerName,'--label','dev.worlds.proof=owned-operation-observation','--network','none','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=32m',...args,image];
    const created=String(await workerRun(backend,createCommand,'CREATE_COMMAND_FAILED')).trim();if(!containerId.test(created))fail('CREATE_IDENTITY_MISSING','owned container creation did not return an immutable id');createdId=created;
    const createdInspect=parseInspect(await workerRun(backend,['inspect',createdId],'INSPECT_COMMAND_FAILED'),createdId,image);
    await workerRun(backend,['cp',inputFile,`${createdId}:${inputDestination}`],'COPY_INPUT_FAILED');
    const startedOutput=await workerRun(backend,['start','-a',createdId],'START_COMMAND_FAILED');
    const exitedInspect=parseInspect(await workerRun(backend,['inspect',createdId],'INSPECT_EXIT_COMMAND_FAILED'),createdId,image);const state=stateProjection(exitedInspect);
    if(state.running!==false||state.status!=='exited'||!Number.isInteger(state.exitCode)||state.exitCode!==0)fail('OPERATION_EXIT_UNACCEPTED','owned operation did not exit successfully');
    await workerRun(backend,['cp',`${createdId}:${outputSource}`,outputFile],'COPY_OUTPUT_FAILED');const outputStat=await regularFile(outputFile,'OUTPUT_MISSING');if(outputStat.size<1||outputStat.size>16*1024*1024)fail('OUTPUT_BYTES_INVALID','output bytes must be between 1 byte and 16 MiB');const outputBytes=await readFile(outputFile),outputDigest=sha(outputBytes);
    const body={kind:'WorldsOwnedContainerOperationObservation',version:1,status:'observed',identity,requestDigest,lifecycle:{create:{containerId:createdId,commandDigest:sha(json(createCommand)),inspectDigest:sha(json(stateProjection(createdInspect)))},copyInput:{containerId:createdId,inputDigest,bytes:inputBytes.length,commandDigest:sha(json(['exec','-i',createdId,'/bin/sh','-c','cat > "$1"','sh',inputDestination]))},start:{containerId:createdId,commandDigest:sha(json(['start','-a',createdId])),consoleDigest:sha(Buffer.from(String(startedOutput)))},exit:{containerId:createdId,stateDigest:sha(json(state)),exitCode:state.exitCode},copyOutput:{containerId:createdId,outputDigest,bytes:outputBytes.length,commandDigest:sha(json(['exec',createdId,'/bin/cat',outputSource]))}},state:{kind:'owned-output-transcript',handle:outputSource,digest:outputDigest,bytes:outputBytes.length,capture:'raw-bytes-digest-only'},cleanup:null,redaction:'No raw argv, logs, input bytes, output bytes, environment, or provider credentials are retained.'};
    outcome=body;
  }catch(error){const code=typeof error?.code==='string'?error.code:'OPERATION_UNOBSERVED';outcome=refusal(code,'Owned operation observation refused before a complete request/result/state transcript was captured.',identity);
  }finally{
    if(createdId)await backend.run(['rm','-f',createdId]).catch(()=>{});
    const remains=String(await backend.run(['ps','-aq','--filter',`name=^/${identity.containerName}$`]).catch(()=>identity.containerName)).trim();cleanup.containerAbsent=remains==='';
  }
  return finalize({...outcome,cleanup:{...cleanup}});
}

/** Strict portable verifier; it rejects incomplete/refused results as evidence. */
export function verifyOwnedContainerOperationObservation(receipt){
  const {digest,...body}=receipt??{};if(receipt?.kind!=='WorldsOwnedContainerOperationObservation'||receipt.version!==1||receipt.status!=='observed'||!hash.test(digest??'')||sha(json(body))!==digest)fail('RECEIPT_INVALID','owned operation receipt is invalid');
  if(!hash.test(body.identity?.sourceDigest??'')||!hash.test(body.identity?.image??'')||!ownedName.test(body.identity?.containerName??'')||!hash.test(body.requestDigest??'')||body.cleanup?.containerAbsent!==true)fail('RECEIPT_INVALID','owned operation receipt identity or cleanup is invalid');
  const steps=body.lifecycle;if(!containerId.test(steps?.create?.containerId??'')||steps.create.containerId!==steps.copyInput?.containerId||steps.create.containerId!==steps.start?.containerId||steps.create.containerId!==steps.exit?.containerId||steps.create.containerId!==steps.copyOutput?.containerId||steps.exit.exitCode!==0||!hash.test(steps.copyInput?.inputDigest??'')||!hash.test(steps.copyOutput?.outputDigest??'')||body.state?.digest!==steps.copyOutput.outputDigest||body.state?.capture!=='raw-bytes-digest-only'||body.redaction!=='No raw argv, logs, input bytes, output bytes, environment, or provider credentials are retained.')fail('RECEIPT_INVALID','owned operation receipt lifecycle or state transcript is incomplete');
  return Object.freeze({kind:'WorldsOwnedContainerOperationObservationVerification',version:1,status:'valid',identity:body.identity,state:body.state,cleanupVerified:true});
}

/**
 * Two-phase variant for commands whose input must exist on an active tmpfs.
 * The worker, not the source image, owns the inert /bin/sleep control process.
 * The source command runs exactly once through docker exec after the input copy.
 */
export async function observeTwoPhaseOwnedContainerOperation({backend,sourceDigest,image,operationId,containerName,createArgs=[],input,output,operationCommand,controlSeconds=30,resources}={}){
  if(!backend||typeof backend.run!=='function')fail('OWNED_BACKEND_REQUIRED','an owned container backend is required');
  const identity={sourceDigest:digestValue(sourceDigest,'sourceDigest'),image:digestValue(image,'image'),operationId:text(operationId,'operationId',256),containerName:text(containerName,'containerName',96)};
  if(!ownedName.test(identity.containerName))fail('INVALID_REQUEST','containerName must be a unique pw-* owned name');
  const args=safeArgs(createArgs),limits=resourceArgs(resources),inputFile=absolute(input?.file,'input.file'),inputDestination=safeContainerPath(input?.destination,'input.destination'),outputFile=absolute(output?.file,'output.file'),outputSource=safeContainerPath(output?.source,'output.source');
  if(inputDestination===outputSource)fail('INVALID_REQUEST','input and output paths must differ');
  if(!inputDestination.startsWith('/tmp/')||!outputSource.startsWith('/tmp/'))fail('ACTIVE_TMPFS_PATH_REQUIRED','owned operation input and output must stay under the worker-owned /tmp tmpfs');
  if(!Array.isArray(operationCommand)||operationCommand.length<1||operationCommand.length>64||operationCommand.some(value=>typeof value!=='string'||!value||value.includes('\0')||Buffer.byteLength(value)>4096||secretFlags.has(value.toLowerCase())))fail('INVALID_REQUEST','operation command is invalid or secret-bearing');
  if(!Number.isInteger(controlSeconds)||controlSeconds<2||controlSeconds>120)fail('INVALID_REQUEST','controlSeconds must be between 2 and 120');
  if(await lstat(outputFile).then(()=>true,()=>false))fail('OUTPUT_DESTINATION_NOT_FRESH','output destination must be fresh');
  let createdId=null,cleanup={containerAbsent:false},outcome;
  const requestDigest=sha(json({sourceDigest:identity.sourceDigest,image:identity.image,operationId:identity.operationId,containerName:identity.containerName,createArgsDigest:sha(json(args)),control:{entry:'/bin/sleep',seconds:controlSeconds},operationCommandDigest:sha(json(operationCommand)),input:{destination:inputDestination},output:{source:outputSource}}));
  try{
    const inputStat=await regularFile(inputFile,'INPUT_MISSING');if(inputStat.size<1||inputStat.size>16*1024*1024)fail('INPUT_BYTES_INVALID','input bytes must be between 1 byte and 16 MiB');const inputBytes=await readFile(inputFile),inputDigest=sha(inputBytes);
    const createCommand=['create','--name',identity.containerName,'--label','dev.worlds.proof=owned-operation-observation','--network','none','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=32m',...limits.args,'--entrypoint','/bin/sleep',...args,image,String(controlSeconds)];
    const created=String(await workerRun(backend,createCommand,'CREATE_COMMAND_FAILED')).trim();if(!containerId.test(created))fail('CREATE_IDENTITY_MISSING','owned container creation did not return an immutable id');createdId=created;
    const createdInspect=parseInspect(await workerRun(backend,['inspect',createdId],'INSPECT_COMMAND_FAILED'),createdId,image,limits.receipt);
    await workerRun(backend,['start',createdId],'CONTROL_START_FAILED');
    const activeInspect=parseInspect(await workerRun(backend,['inspect',createdId],'INSPECT_ACTIVE_COMMAND_FAILED'),createdId,image,limits.receipt);if(activeInspect.State?.Running!==true||activeInspect.State?.Status!=='running')fail('CONTROL_NOT_RUNNING','owned control process did not enter running state');
    if(typeof backend.writeStdin!=='function')fail('ACTIVE_INPUT_STREAM_UNSUPPORTED','owned backend cannot stream an active tmpfs input');
    const inputCommand=['exec','-i',createdId,'/bin/sh','-c','cat > "$1"','sh',inputDestination];
    try{await backend.writeStdin(inputCommand,inputBytes);}catch{fail('ACTIVE_INPUT_STREAM_FAILED','owned active tmpfs input stream did not complete');}
    const operationOutput=await workerRun(backend,['exec',createdId,...operationCommand],'OPERATION_EXEC_FAILED');
    const afterExecInspect=parseInspect(await workerRun(backend,['inspect',createdId],'INSPECT_EXEC_COMMAND_FAILED'),createdId,image,limits.receipt);if(afterExecInspect.State?.Running!==true||afterExecInspect.State?.Status!=='running')fail('CONTROL_EXITED_EARLY','control process ended before output capture');
    if(typeof backend.readStdoutBytes!=='function')fail('ACTIVE_OUTPUT_STREAM_UNSUPPORTED','owned backend cannot capture an active tmpfs output');
    let outputBytes;try{outputBytes=await backend.readStdoutBytes(['exec',createdId,'/bin/cat',outputSource],{maxBytes:16*1024*1024});}catch{fail('ACTIVE_OUTPUT_STREAM_FAILED','owned active tmpfs output stream did not complete');}
    if(!Buffer.isBuffer(outputBytes)||outputBytes.length<1||outputBytes.length>16*1024*1024)fail('OUTPUT_BYTES_INVALID','output bytes must be between 1 byte and 16 MiB');
    try{await writeFile(outputFile,outputBytes,{flag:'wx',mode:0o600});}catch{fail('OUTPUT_DESTINATION_WRITE_FAILED','owned output destination could not be written');}
    const outputDigest=sha(outputBytes);
    outcome={kind:'WorldsOwnedTwoPhaseContainerOperationObservation',version:1,status:'observed',identity,requestDigest,resources:limits.receipt,control:{entry:'/bin/sleep',seconds:controlSeconds},lifecycle:{create:{containerId:createdId,commandDigest:sha(json(createCommand)),inspectDigest:sha(json(stateProjection(createdInspect)))},controlStart:{containerId:createdId,commandDigest:sha(json(['start',createdId])),activeInspectDigest:sha(json(stateProjection(activeInspect)))},copyInput:{containerId:createdId,inputDigest,bytes:inputBytes.length,commandDigest:sha(json(['exec','-i',createdId,'/bin/sh','-c','cat > \"$1\"','sh',inputDestination]))},operationExec:{containerId:createdId,commandDigest:sha(json(['exec',createdId,...operationCommand])),consoleDigest:sha(Buffer.from(String(operationOutput)))},operationExit:{containerId:createdId,kind:'docker-exec',exitCode:0,postExecInspectDigest:sha(json(stateProjection(afterExecInspect)))},copyOutput:{containerId:createdId,outputDigest,bytes:outputBytes.length,commandDigest:sha(json(['exec',createdId,'/bin/cat',outputSource]))}},state:{kind:'owned-output-transcript',handle:outputSource,digest:outputDigest,bytes:outputBytes.length,capture:'raw-bytes-digest-only'},cleanup:null,redaction:'No raw argv, logs, input bytes, output bytes, environment, or provider credentials are retained.'};
  }catch(error){const code=typeof error?.code==='string'?error.code:'OPERATION_UNOBSERVED';outcome={kind:'WorldsOwnedTwoPhaseContainerOperationObservation',version:1,status:'refused',identity,requestDigest,refusal:{code,message:'Owned two-phase operation observation refused before a complete request/result/state transcript was captured.'},redaction:'No raw argv, logs, input bytes, output bytes, environment, or provider credentials are retained.'};
  }finally{if(createdId)await backend.run(['rm','-f',createdId]).catch(()=>{});const remains=String(await backend.run(['ps','-aq','--filter',`name=^/${identity.containerName}$`]).catch(()=>identity.containerName)).trim();cleanup.containerAbsent=remains==='';}
  return finalize({...outcome,cleanup:{...cleanup}});
}

export function verifyTwoPhaseOwnedContainerOperationObservation(receipt){
  const {digest,...body}=receipt??{};if(receipt?.kind!=='WorldsOwnedTwoPhaseContainerOperationObservation'||receipt.version!==1||receipt.status!=='observed'||!hash.test(digest??'')||sha(json(body))!==digest)fail('RECEIPT_INVALID','two-phase owned operation receipt is invalid');
  if(!hash.test(body.identity?.sourceDigest??'')||!hash.test(body.identity?.image??'')||!ownedName.test(body.identity?.containerName??'')||!hash.test(body.requestDigest??'')||body.cleanup?.containerAbsent!==true)fail('RECEIPT_INVALID','two-phase receipt identity or cleanup is invalid');
  const steps=body.lifecycle,id=steps?.create?.containerId;if(!Number.isSafeInteger(body.resources?.memoryMb)||body.resources.memoryMb<64||typeof body.resources?.cpus!=='number'||body.resources.cpus<=0||!Number.isSafeInteger(body.resources?.pids)||body.resources.pids<16||body.control?.entry!=='/bin/sleep'||!Number.isInteger(body.control?.seconds)||body.control.seconds<2||body.control.seconds>120||!containerId.test(id??'')||[steps.controlStart,steps.copyInput,steps.operationExec,steps.operationExit,steps.copyOutput].some(step=>step?.containerId!==id)||steps.operationExit.kind!=='docker-exec'||steps.operationExit.exitCode!==0||!hash.test(steps.copyInput?.inputDigest??'')||!hash.test(steps.copyOutput?.outputDigest??'')||body.state?.digest!==steps.copyOutput.outputDigest||body.state?.capture!=='raw-bytes-digest-only'||body.redaction!=='No raw argv, logs, input bytes, output bytes, environment, or provider credentials are retained.')fail('RECEIPT_INVALID','two-phase receipt lifecycle, resource, or state transcript is incomplete');
  return Object.freeze({kind:'WorldsOwnedTwoPhaseContainerOperationObservationVerification',version:1,status:'valid',identity:body.identity,state:body.state,cleanupVerified:true});
}
