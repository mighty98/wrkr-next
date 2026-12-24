import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAssuranceSpineServer } from '../dist/service/assurance-spine-server.js';

const token='runtime-token-'.repeat(3), provisioningToken='provision-token-'.repeat(3), worldsToken='worlds-token-'.repeat(3);
const future=(ms)=>new Date(Date.now()+ms).toISOString();
export const dedicatedIsolation=(overrides={})=>({class:'dedicated-tenant-vm',tenantId:'tenant',hostExpiresAt:future(60*60_000),egress:{runtime:'denied',build:'dependency-install'},...overrides});

/** A provisioned Resolve with one active grant and a scripted Worlds front. */
export async function dedicatedFixture(t,{executor}={}){
  const state=await mkdtemp(join(tmpdir(),'resolve-dedicated-state-')), root=await mkdtemp(join(tmpdir(),'resolve-dedicated-source-'));
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  git('init','-q');await writeFile(join(root,'README.md'),'fixture\n');git('add','README.md');
  git('-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const revision=git('rev-parse','HEAD');
  const remote={isolation:undefined,readiness:{},calls:[],handlers:{}};
  const fetcher=async(url,init)=>{
    const path=new URL(url).pathname,body=init.body?JSON.parse(init.body):undefined;
    assert.equal(init.headers.authorization,`Bearer ${worldsToken}`);
    remote.calls.push(path);
    if(remote.handlers[path])return remote.handlers[path](body);
    if(path==='/v1/capabilities')return Response.json({hostileCode:false,assurance:{adapters:[]},...(remote.isolation===undefined?{}:{isolation:remote.isolation})});
    if(path==='/v1/assurance/source-capability/check')return Response.json({status:'active',grantGeneration:1,tenantId:body.tenantId,repositoryId:body.repositoryId,sourceAccessRef:body.sourceAccessRef,revision:body.revision});
    if(path==='/v1/assurance/base-artifact-readiness')return Response.json({kind:'WorldsReusableBaseReadiness',version:1,ready:true,hostileCodeCertified:false,
      scope:'operator-prepared-reusable-base-no-attempt-network-acquisition',
      placement:{placementId:'placement-1',incarnation:'incarnation-1',tenantId:body.tenantId,repositoryId:body.repositoryId,sourceAccessRef:body.sourceAccessRef,grantGeneration:body.grantGeneration},
      artifact:{manifestSha256:`sha256:${'a'.repeat(64)}`,rootfsSparseDigest:`sha256:${'b'.repeat(64)}`,logicalBytes:1024},...remote.readiness});
    throw Error(`unexpected Worlds request ${path}`);
  };
  const server=await startAssuranceSpineServer({host:'127.0.0.1',port:0,token,provisioningToken,receiptKey:Buffer.alloc(32,4),stateDirectory:state,capabilities:[],
    ...(executor?{executor}:{}),worlds:{origin:'http://127.0.0.1:9',token:worldsToken,fetcher}});
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(state,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const address=server.address();const origin=`http://127.0.0.1:${address.port}`;
  const grant=await fetch(`${origin}/v1/assurance/source-grants`,{method:'POST',headers:{authorization:`Bearer ${provisioningToken}`,'content-type':'application/json'},
    body:JSON.stringify({generation:1,tenantId:'tenant',repositoryId:'repo',sourceAccessRef:'source',revision,root})});
  assert.equal(grant.status,200);
  const call=(method,path,body,headers={})=>fetch(`${origin}${path}`,{method,headers:{authorization:`Bearer ${token}`,'content-type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {remote,revision,root,state,call};
}
