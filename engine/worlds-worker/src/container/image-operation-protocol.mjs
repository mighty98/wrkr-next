import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {atomicWrite,digest} from '@thewrkr/worlds-store/core/persistence';
import {exactFileIdPart,sameFileIdentity,validFileIdPart} from '@thewrkr/worlds-store/core/file-identity';

export const imageHash=/^sha256:[a-f0-9]{64}$/;
export const imageOperationError=(suffix,message)=>Object.assign(new Error(message),{code:'IMAGE_WRITE_'+suffix,details:{category:suffix==='STORAGE_PRESSURE'?'worker-storage-pressure':'worker-image-operation',retryable:['STORAGE_PRESSURE','STORAGE_BUSY'].includes(suffix),nextAction:['STORAGE_PRESSURE','STORAGE_BUSY'].includes(suffix)?'Retry after configured engine resources are available.':'Recover the exact retained image operation before retrying.'}});
export const isImageWriteOperationalError=error=>/^IMAGE_WRITE_[A-Z_]+$/.test(error?.code??'');
export function isMissingDockerImageError(error,reference){
 if(typeof reference!=='string'||!reference||reference.includes('\0'))return false;
 const detail=typeof error?.cause?.stderr==='string'?error.cause.stderr.trim():String(error?.message??'').trim();
 const missing=/^(?:OCI command image failed: )?(?:Error response from daemon: |Error: )?No such (?:image|object): (.+?)\s*$/i.exec(detail);
 return missing?.[1]===reference;
}
export function readOperationRecord(file){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw imageOperationError('RECOVERY_REQUIRED','Invalid bounded image operation record');return JSON.parse(fs.readFileSync(file,'utf8'));}
export function validateOperationInput(file){
 const input=readOperationRecord(file),{digest:declared,...body}=input;
 if(input.kind!=='OwnedImageOperationInput'||input.version!==1||declared!==digest(body)||!/^pw-image-write-[a-f0-9-]{36}$/.test(input.id)||!path.isAbsolute(input.directory??'')||path.resolve(file)!==path.join(input.directory,'input.json')||fs.realpathSync(input.directory)!==input.directory||fs.lstatSync(input.directory).isSymbolicLink()||typeof input.engineId!=='string'||!input.engineId||!path.isAbsolute(input.socketPath??'')||!/^1\.\d+$/.test(input.apiVersion??'')||!Number.isSafeInteger(input.timeoutMs)||input.timeoutMs<100||input.timeoutMs>1800000)throw imageOperationError('RECOVERY_REQUIRED','Image operation input authority mismatch');
 const operation=input.operation;
 if(operation?.kind==='load'){
  if(operation.archive!==path.join(input.directory,'input.tar')||!imageHash.test(operation.archiveDigest??'')||!Number.isSafeInteger(operation.archiveBytes)||operation.archiveBytes<1||operation.archiveBytes>8*1024**3||operation.expectedImage!==undefined&&!imageHash.test(operation.expectedImage)||!validFileIdPart(operation.device)||!validFileIdPart(operation.inode))throw imageOperationError('RECOVERY_REQUIRED','Image load input identity invalid');
 }else if(operation?.kind==='pull'){
  if(typeof operation.reference!=='string'||!/^[-a-zA-Z0-9._/:@]+$/.test(operation.reference)||operation.reference.length>512||operation.reference.startsWith('-')||operation.reference.includes('://')||operation.platform!==undefined&&!/^[a-z0-9]+\/[a-z0-9]+(?:\/[a-z0-9]+)?$/.test(operation.platform))throw imageOperationError('RECOVERY_REQUIRED','Image pull input identity invalid');
 }else throw imageOperationError('RECOVERY_REQUIRED','Unsupported image operation kind');
 return input;
}
export async function hashArchive(file,{expected,maxBytes=8*1024**3,handle}={}){
 const fd=handle??await fs.promises.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 // Bigint stats keep 64-bit NTFS file IDs exact (see file-identity.mjs).
 try{const stat=await fd.stat({bigint:true}),size=Number(stat.size),identity={device:exactFileIdPart(stat.dev),inode:exactFileIdPart(stat.ino)};if(!stat.isFile()||size<1||size>maxBytes||expected&&(!sameFileIdentity(identity,expected)||size!==expected.archiveBytes))throw imageOperationError('RECOVERY_REQUIRED','Owned image archive file identity changed');
  const hash=createHash('sha256');let bytes=0;for await(const chunk of fd.createReadStream({autoClose:false,start:0})){hash.update(chunk);bytes+=chunk.length;if(bytes>maxBytes)throw imageOperationError('RECOVERY_REQUIRED','Owned image archive exceeds bound');}
  const after=await fd.stat({bigint:true}),archiveDigest='sha256:'+hash.digest('hex');if(stat.dev!==after.dev||stat.ino!==after.ino||stat.size!==after.size||stat.mtimeNs!==after.mtimeNs||bytes!==size||expected&&archiveDigest!==expected.archiveDigest)throw imageOperationError('RECOVERY_REQUIRED','Owned image archive bytes changed');return {archiveDigest,archiveBytes:bytes,...identity};
 }finally{if(!handle)await fd.close();}
}
/** Only normal HTTP response completion is terminal authority. A timeout,
 * abort, truncated stream or lost socket never becomes a successful receipt. */
export function engineHttp({socketPath,apiVersion,method='GET',route,archive,archiveHandle,archiveBytes,timeoutMs=30000,maxBytes=1024*1024,registryAuth,jsonStream=false}){
 return new Promise((resolve,reject)=>{
  let source,settled=false;const fail=error=>{if(settled)return;settled=true;clearTimeout(timer);source?.destroy();request.destroy();reject(error);};
  const request=http.request({socketPath,path:'/v'+apiVersion+route,method,headers:{...(archive?{'Content-Type':'application/x-tar','Content-Length':String(archiveBytes)}:{}),...(registryAuth?{'X-Registry-Auth':Buffer.from(JSON.stringify(registryAuth)).toString('base64').replaceAll('+','-').replaceAll('/','_')}:{})}},response=>{
   const chunks=[],hash=createHash('sha256'),decoder=new StringDecoder('utf8');let size=0,pending='',output='',oversized=false;const errors=[];
   const parseLine=line=>{if(!line.trim())return;try{const record=JSON.parse(line);if(record.error||record.errorDetail){if(errors.length<16)errors.push(String(record.error??record.errorDetail?.message??'Image operation failed').slice(0,2048));}if(typeof record.stream==='string')output=(output+record.stream).slice(-65536);if(typeof record.status==='string')output=(output+record.status+'\n').slice(-65536);}catch{if(errors.length<16)errors.push('Malformed engine JSON response line');}};
   response.on('data',chunk=>{size+=chunk.length;hash.update(chunk);if(!jsonStream){if(size>maxBytes){fail(imageOperationError('AMBIGUOUS','Engine response exceeded owned observation bound'));return;}chunks.push(chunk);return;}
    const pieces=decoder.write(chunk).split('\n');for(let index=0;index<pieces.length;index++){if(!oversized){pending+=pieces[index];if(Buffer.byteLength(pending)>1024*1024){pending='';oversized=true;if(errors.length<16)errors.push('Engine JSON line exceeds supported observation bound');}}if(index<pieces.length-1){if(!oversized)parseLine(pending);pending='';oversized=false;}}
   });
   response.on('error',fail);response.on('aborted',()=>fail(imageOperationError('AMBIGUOUS','Engine response was truncated')));
   response.on('end',()=>{if(settled)return;if(!response.complete){fail(imageOperationError('AMBIGUOUS','Engine response did not complete'));return;}if(jsonStream&&!oversized)parseLine(pending+decoder.end());settled=true;clearTimeout(timer);resolve({statusCode:response.statusCode,responseComplete:true,...(jsonStream?{output,errors}:{body:Buffer.concat(chunks).toString('utf8')}),responseDigest:'sha256:'+hash.digest('hex'),responseBytes:size});});
  });
  const timer=setTimeout(()=>fail(imageOperationError('AMBIGUOUS','Engine image operation timed out without terminal response')),timeoutMs);
  request.on('error',fail);
  if(archive){source=archiveHandle?archiveHandle.createReadStream({autoClose:false,start:0}):fs.createReadStream(archive,{flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW});source.on('error',fail);source.pipe(request);}else request.end();
 });
}
export function writeOperationState(input,state){atomicWrite(path.join(input.directory,'executor.json'),{kind:'OwnedImageOperationExecutor',version:1,id:input.id,inputDigest:input.digest,...state},{maxBytes:1024*1024});}
export function readOperationState(input){const file=path.join(input.directory,'executor.json');if(!fs.existsSync(file))return null;const value=readOperationRecord(file);if(value.kind!=='OwnedImageOperationExecutor'||value.version!==1||value.id!==input.id||value.inputDigest!==input.digest)throw imageOperationError('RECOVERY_REQUIRED','Executor receipt input mismatch');return value;}
export function responseOutput(response){
 const errors=[],lines=[];for(const line of response.body.split('\n').filter(Boolean)){let record;try{record=JSON.parse(line);}catch{throw imageOperationError('RECOVERY_REQUIRED','Engine terminal stream is not JSON');}if(record.error||record.errorDetail)errors.push(String(record.error??record.errorDetail?.message??'Image operation failed').slice(0,2048));if(typeof record.stream==='string')lines.push(record.stream);if(typeof record.status==='string')lines.push(record.status+'\n');}
 return {output:lines.join('').slice(-65536),errors};
}
