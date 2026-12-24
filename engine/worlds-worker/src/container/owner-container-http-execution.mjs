import http from 'node:http';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {assuranceDigest as digest} from '@thewrkr/worlds-contracts/assurance-json';
import {admitOwnerContainerHttp,ownerContainerHttpRequestDigest} from '@thewrkr/worlds-contracts/owner-container-http';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {launchRepositoryServiceSession} from '@thewrkr/worlds-worker/repository/repository-service-session';

const imageId=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const containerId=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const entryPath=value=>typeof value==='string'&&/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/.test(value)&&!value.startsWith('/')&&!value.includes('\\')&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');

/** Execute one reviewed request twice through fresh, owned service containers.
 * The receipt witnesses delivery to an HTTP listener, never handler/source reads. */
export async function executeOwnerContainerHttp({options,source,input,signal,sourceDigest}){
  const request=admitOwnerContainerHttp(input.ownerHttp);
  if(!entryPath(input.sourcePath)||input.runtimeId!==`container:${input.sourcePath}`||input.revision!==source.revision
    ||Object.keys(input).sort().join()!=='ownerHttp,revision,runtimeId,sourcePath')
    throw new Error('Owner HTTP requires one pinned Dockerfile target and no implicit service controls');
  const committed=execFileSync('git',['-C',source.repository,'show',`${source.revision}:${input.sourcePath}`],{maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});
  const entrypointDigest='sha256:'+createHash('sha256').update(committed).digest('hex');
  if(sourceDigest!==entrypointDigest)throw new Error('Owner HTTP Dockerfile source changed after admission');
  const runtime=await materializeRepositoryAssuranceRuntime({...options,source,sourcePath:input.sourcePath,runtimeId:input.runtimeId,denyEgressRuntime:true,signal});
  try{
    if(!imageId(runtime.image)||runtime.capsule?.source?.commit!==source.revision)throw new Error('Owner HTTP image lacks pinned source lineage');
    const imageCommand=[...(runtime.imageConfig?.Entrypoint??[]),...(runtime.imageConfig?.Cmd??[])];
    if(!imageCommand.length||imageCommand.some(part=>typeof part!=='string'||!part||part.includes('\0')))throw new Error('Owner HTTP image has no fixed entry command');
    const invocationDigest=digest(imageCommand),requestDigest=ownerContainerHttpRequestDigest(request),caseDigest=digest({request,source:source.revision,sourcePath:input.sourcePath,entrypointDigest,image:runtime.image,invocationDigest});
    const held={...runtime,releaseImage:undefined};
    const receipts=[];
    for(let index=0;index<2;index++){
      // Executor capabilities are not admitted service worlds. Pass only the
      // resources this reviewed fixed-entry request actually owns.
      const session=await launchRepositoryServiceSession({backend:options.backend,source,runtime:held,port:request.port,fixedImageEntry:true,telemetry:false,signal});
      let cleanup;
      try{
        const observed=JSON.parse(await options.backend.run(['inspect',session.receipt.name],{signal}))[0];
        const actualCommand=[observed?.Path,...(observed?.Args??[])];
        if(!containerId(observed?.Id)||observed.Image!==runtime.image||observed.State?.Running!==true
          ||digest(actualCommand)!==invocationDigest||session.receipt.port!==request.port
          ||session.receipt.image!==runtime.image||session.receipt.revision!==source.revision
          ||session.receipt.networkPolicy!=='deny-egress'||session.receipt.status!=='running'
          ||!/^http:\/\/127\.0\.0\.1:\d+$/.test(session.baseUrl))throw new Error('Owner HTTP container does not match the pinned image, entry, listener, or isolated gateway');
        const output=await requestOwnedHttp(session.baseUrl,request,signal);
        const sessionReceipt=session.receipt;
        receipts.push({kind:'OwnerContainerHttpDeliveryReceipt',version:1,caseDigest,requestDigest,revision:source.revision,sourcePath:input.sourcePath,entrypointDigest,image:runtime.image,containerId:observed.Id,actualCommand,invocationDigest,port:request.port,networkPolicy:'deny-egress',transport:'owned-exec-tcp-gateway',session:sessionReceipt,sessionId:session.id,sessionDigest:sessionReceipt.digest,output,outputDigest:digest(output),delivered:'http-response-observed',observedRead:'unknown'});
      }finally{cleanup=await session.close();if(receipts[index])receipts[index].cleanup=cleanup;}
    }
    if(receipts[0].containerId===receipts[1].containerId||receipts[0].sessionId===receipts[1].sessionId||receipts[0].outputDigest!==receipts[1].outputDigest)throw new Error('Owner HTTP request was not deterministic in two fresh containers');
    const output=receipts[0].output;
    const evidence={kind:'WorldsOwnerContainerHttpEvidence',version:1,source:{revision:source.revision},runtimeId:input.runtimeId,sourcePath:input.sourcePath,sourceDigest,entrypointDigest,image:runtime.image,imageConfig:runtime.imageConfig,invocationDigest,request,requestDigest,caseDigest,determinismRuns:2,receipts};
    return {status:'passed',output,outputDigest:digest(output),evidence,evidenceDigest:digest(evidence)};
  }finally{await runtime.releaseImage?.();}
}

function requestOwnedHttp(baseUrl,request,signal){
  return new Promise((resolve,reject)=>{
    const body=request.bodyBase64===null?null:Buffer.from(request.bodyBase64,'base64');
    const url=new URL(request.path,baseUrl);
    if(url.origin!==baseUrl)throw new Error('Owner HTTP request escaped its owned gateway');
    const operation=http.request(url,{method:request.method,headers:{...request.headers,...(body===null?{}:{'content-length':String(body.length)})},timeout:15000,signal},response=>{
      const chunks=[];let length=0;
      response.on('data',chunk=>{length+=chunk.length;if(length>1024*1024){operation.destroy(new Error('Owner HTTP response exceeds evidence limit'));return;}chunks.push(chunk);});
      response.once('end',()=>resolve({status:response.statusCode,body:Buffer.concat(chunks).toString('base64')}));
      response.once('error',reject);
    });
    operation.once('error',reject);
    operation.once('timeout',()=>operation.destroy(new Error('Owner HTTP request timed out')));
    if(body!==null)operation.write(body);
    operation.end();
  });
}
