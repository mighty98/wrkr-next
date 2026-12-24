import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {parseInvocationPlan} from '@thewrkr/worlds-contracts/invocation-plan';
import {deriveInvocationPlanActions,deriveInvocationPlanParticipants,createTemporalControlRuntime,validateTemporalControls} from '@thewrkr/worlds-contracts/temporal-control';
import {compileTemporalSourceControls} from '@thewrkr/worlds-contracts/temporal-source-controls';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
const controlsSource=readFileSync(new URL(import.meta.resolve('@thewrkr/worlds-contracts/controls')),'utf8').replace('import { createHash } from "node:crypto";','').replace('export function createControls','function createControls');
const digestSource=readFileSync(new URL(import.meta.resolve('@thewrkr/worlds-contracts/assurance-json')),'utf8').replace('import { createHash } from "node:crypto";','').replaceAll('export function','function');
export function prepareTemporalModuleInvocation({path,source,invocationPlan,controls,sessionId,nonce}) {
  const {plan}=parseInvocationPlan(invocationPlan);
  if(plan.schemaVersion!==2)throw Error('Temporal module execution requires plan v2');
  if(Buffer.byteLength(JSON.stringify(plan))>65536)throw Error('Temporal plan exceeds bound');
  validateTemporalControls(controls);
  const compiled=compileTemporalSourceControls({path,source,plan,controls});
  const actions=deriveInvocationPlanActions(plan),runnerDigest=assuranceDigest({runtime:createTemporalControlRuntime.toString(),runner:runTemporalModule.toString(),controls:controlsSource,digest:digestSource});
  const input={path,sourceDigest:compiled.installation.files[0].sourceDigest,transformedSource:compiled.transformedSource,installation:compiled.installation,installationDigest:compiled.installationDigest,plan,controls,actions,sessionId,nonce,port:34731};
  const script=`const {createHash}=require('node:crypto');\n${digestSource}\n${controlsSource}\n${createTemporalControlRuntime.toString()}\n(${runTemporalModule.toString()})(${JSON.stringify(input)}).catch(error=>{console.error(error);process.exitCode=1});`;
  return {argv:['node','-e',script],plan,controls,actions,installation:compiled.installation,sources:[{path,source}],installationDigest:compiled.installationDigest,sourceInventoryDigest:compiled.sourceInventoryDigest,controlContractDigest:assuranceDigest({installation:compiled.installation,controls}),planDigest:assuranceDigest(plan),runnerDigest,sessionId,nonce,port:input.port};
}
async function runTemporalModule(input){
  const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{AsyncLocalStorage}=require('node:async_hooks');
  const root=fs.realpathSync(process.cwd()),file=fs.realpathSync(path.resolve(root,input.path));
  if(!file.startsWith(root+path.sep)||'sha256:'+createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==input.sourceDigest)throw Error('Temporal source differs from pinned source');
  const expectedFile=input.installation.files[0];
  if('sha256:'+createHash('sha256').update(input.transformedSource).digest('hex')!==expectedFile.transformedDigest||assuranceDigest(input.installation)!==input.installationDigest)throw Error('Temporal installation differs from prepared source');
  const nativeImmediate=setImmediate,nativeTimeout=setTimeout,context=new AsyncLocalStorage(),product={};let sequence=0,engine;
  const controls=createControls(input.controls,()=>sequence++,{wait:gate=>engine.wait(gate)});
  engine=createTemporalControlRuntime({plan:input.plan,product,controls,ports:input.installation.ports,context,nativeYield:()=>new Promise(resolve=>nativeImmediate(resolve)),nonce:input.sessionId,digest:assuranceDigest,nextSequence:()=>sequence++,openReasons:input.installation.unsupportedConstructs.map(item=>item.kind+':'+(item.anchorSha256??item.startOffset))});
  Object.defineProperty(globalThis,Symbol.for('worlds.temporal.controls'),{value:Object.freeze({timer:engine.timer,clearTimer:engine.clearTimer}),configurable:false,writable:false});
  Object.assign(product,await import('data:text/javascript;base64,'+Buffer.from(input.transformedSource).toString('base64')));
  let nextIndex=0,busy=false,closed=false;
  const server=http.createServer({maxHeaderSize:4096},(request,response)=>{
    if(request.method!=='POST'||request.url!=='/action'||busy){response.writeHead(409).end();return;}
    let size=0,chunks=[];request.on('data',chunk=>{size+=chunk.length;if(size>65536){request.destroy();return;}chunks.push(chunk);});
    request.on('end',async()=>{
      busy=true;
      try{
        const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(value.version!==1||value.sessionId!==input.sessionId||value.nonce!==input.nonce||value.index!==nextIndex||Object.keys(value).sort().join(',')!=='action,index,nonce,sessionId,version'||assuranceDigest(value.action)!==assuranceDigest(input.actions[nextIndex]))throw Error('Temporal host action binding mismatch');
        const result=await engine.action(value.action);
        const ack={version:1,sessionId:input.sessionId,index:nextIndex,actionDigest:assuranceDigest(value.action),ok:true,result};
        const body=JSON.stringify(ack);if(Buffer.byteLength(body)>1024*1024)throw Error('Temporal response bound exceeded');
        nextIndex++;response.writeHead(200,{'content-type':'application/json'}).end(body);
        if(value.action.op==='complete'){closed=true;process.stdout.write('\nWORLDS_RESULT='+JSON.stringify(result)+'\n');server.close();}
      }catch(error){response.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:error.message}));closed=true;server.close();process.exitCode=1;}
      finally{busy=false;}
    });
  });
  server.maxConnections=2;server.requestTimeout=5000;server.headersTimeout=5000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(input.port,'127.0.0.1',resolve);});
  process.stdout.write('\nWORLDS_TEMPORAL_READY='+JSON.stringify({sessionId:input.sessionId,installationDigest:input.installationDigest,port:input.port})+'\n');
  const timer=nativeTimeout(()=>{if(!closed){server.closeAllConnections();server.close();process.exitCode=1;}},120000);timer.unref();server.on('close',()=>clearTimeout(timer));
}

export function temporalActionClient({port,request}){
  return ['node','-e',`const http=require('node:http');const body=${JSON.stringify(JSON.stringify(request))};const req=http.request({host:'127.0.0.1',port:${port},path:'/action',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{let size=0,chunks=[];res.on('data',b=>{size+=b.length;if(size>1048576){req.destroy(Error('ack bound exceeded'));return;}chunks.push(b)});res.on('end',()=>{if(res.statusCode!==200){process.stderr.write(Buffer.concat(chunks));process.exitCode=1}else process.stdout.write(Buffer.concat(chunks))})});req.setTimeout(5000,()=>req.destroy(Error('action deadline')));req.on('error',e=>{console.error(e.message);process.exitCode=1});req.end(body);`];
}
export async function driveTemporalModule({prepared,send,signal,containerId,processIdentity,timeoutMs}){
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||typeof containerId!=='string'||!containerId||typeof processIdentity!=='string'||!processIdentity)throw Error('Temporal host execution identity/deadline unavailable');
  const deadline=Date.now()+Math.min(timeoutMs,120000),hostActions=[];let retainedBytes=0;
  for(const [index,action]of prepared.actions.entries()){
    signal?.throwIfAborted();const remaining=deadline-Date.now();if(remaining<=0)throw Error('Temporal execution deadline exceeded');
    const request={version:1,sessionId:prepared.sessionId,nonce:prepared.nonce,index,action};
    const raw=await send(temporalActionClient({port:prepared.port,request}),Math.min(remaining,6000));signal?.throwIfAborted();
    if(Buffer.byteLength(raw)>1024*1024)throw Error('Temporal acknowledgement bound exceeded');
    const ack=JSON.parse(raw);if(ack.version!==1||ack.sessionId!==prepared.sessionId||ack.index!==index||ack.ok!==true||ack.actionDigest!==assuranceDigest(action))throw Error('Temporal host acknowledgement mismatch');
    const row={index,request,ack};retainedBytes+=Buffer.byteLength(JSON.stringify(row));if(retainedBytes>16*1024*1024)throw Error('Temporal host action evidence bound exceeded');
    hostActions.push(row);
  }
  const observation=hostActions.at(-1).ack.result;
  const rows=hostActions.map(({index,request,ack})=>({index,requestDigest:assuranceDigest(request),ackDigest:assuranceDigest(ack)}));
  const participants=deriveInvocationPlanParticipants(prepared.plan);
  const interval={startMs:prepared.plan.clock.startMs,endMs:prepared.plan.clock.startMs+prepared.plan.steps.reduce((sum,step)=>sum+(step.op==='advance-time'?step.milliseconds:step.op==='parallel'?step.schedule.reduce((n,a)=>n+(a.op==='advance-time'?a.milliseconds:0),0):0),0)};
  const enforcement={version:1,sessionId:prepared.sessionId,planDigest:prepared.planDigest,controlContractDigest:prepared.controlContractDigest,sourceInventoryDigest:prepared.sourceInventoryDigest,runnerDigest:prepared.runnerDigest,containerId,processIdentity,participants,interval,installationDigest:prepared.installationDigest,hostActions:rows,hostActionsDigest:assuranceDigest(rows)};
  return {observation,evidence:{version:1,plan:prepared.plan,controls:prepared.controls,installation:prepared.installation,sources:prepared.sources,enforcement,hostActions}};
}
