import fs from 'node:fs';
import path from 'node:path';
import {hostname} from 'node:os';
import {acquireKernelLease} from '@thewrkr/worlds-store/core/kernel-lease';
import {processOwnerIdentity} from '@thewrkr/worlds-worker/process/process-owner';
import {validateOperationInput,readOperationState,writeOperationState,hashArchive,engineHttp,imageOperationError} from '@thewrkr/worlds-worker/container/image-operation-protocol';

// Worker-owned entry point. It is detached from request cancellation; only a
// bounded complete engine response is persisted as terminal operation proof.
const input=validateOperationInput(process.argv[2]);
const credentialBytes=fs.readFileSync(3);if(credentialBytes.length>16384)throw Error('Registry credential pipe exceeded bound');const registryAuth=JSON.parse(credentialBytes);credentialBytes.fill(0);
const ownership=await acquireKernelLease(path.join(input.directory,'executor.sqlite'),{timeoutMs:0});
const owner={pid:process.pid,host:hostname(),identity:await processOwnerIdentity(process.pid),kernel:ownership.identity};
let dispatched=false,archiveHandle;
try{
 if(readOperationState(input))throw imageOperationError('RECOVERY_REQUIRED','Existing image operation executor cannot dispatch again');
 writeOperationState(input,{phase:'preparing',owner});
 const info=await engineHttp({...input,route:'/info',timeoutMs:30000});if(info.statusCode!==200||JSON.parse(info.body).ID!==input.engineId)throw imageOperationError('IDENTITY_MISMATCH','Configured engine identity changed before image dispatch');
 if(input.operation.kind==='load'){archiveHandle=await fs.promises.open(input.operation.archive,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);await hashArchive(input.operation.archive,{expected:input.operation,handle:archiveHandle});}
 // Parent writes authorization only after it has observed this exact executor
 // and persisted the scheduler fence; there is no parent-death dispatch gap.
 const authorization=path.join(input.directory,'authorized.json');let permit;
 for(let i=0;i<300;i++){if(fs.existsSync(path.join(input.directory,'cancelled.json')))throw imageOperationError('FAILED','Image write cancelled before dispatch');if(fs.existsSync(authorization)){permit=JSON.parse(fs.readFileSync(authorization,'utf8'));break;}await new Promise(resolve=>setTimeout(resolve,100));}
 if(permit?.inputDigest!==input.digest||permit?.executorIdentity!==owner.identity||permit?.fence!==input.storageFence||!Number.isSafeInteger(permit.expiresAt)||permit.expiresAt<=Date.now())throw imageOperationError('RECOVERY_REQUIRED','Image executor dispatch was not authorized');
 writeOperationState(input,{phase:'dispatch-intent',owner,dispatchedAt:new Date().toISOString()});dispatched=true;
 const operation=input.operation;
 const route=operation.kind==='load'?'/images/load?quiet=1':'/images/create?fromImage='+encodeURIComponent(operation.reference)+(operation.platform?'&platform='+encodeURIComponent(operation.platform):'');
 const response=await engineHttp({...input,method:'POST',route,...(operation.kind==='load'?{archive:operation.archive,archiveHandle,archiveBytes:operation.archiveBytes}:{registryAuth}),jsonStream:true});
 writeOperationState(input,{phase:'response-complete',owner,completedAt:new Date().toISOString(),response:{statusCode:response.statusCode,responseComplete:true,responseDigest:response.responseDigest,responseBytes:response.responseBytes},output:response.output,errors:response.errors});
}catch(error){
 // A malformed complete response still must not be confused with a lost one;
 // this first scoped implementation retains ambiguous completion for review.
 if(readOperationState(input)?.phase!=='response-complete')writeOperationState(input,{phase:dispatched?'ambiguous':'not-dispatched',owner,error:{code:error.code??'IMAGE_WRITE_EXECUTOR_ERROR',message:String(error.message).slice(0,2048)},finishedAt:new Date().toISOString()});
 process.exitCode=1;
}finally{await archiveHandle?.close();ownership.close();}
