import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {ensureBrowserImage,inspectBrowserImage} from '@thewrkr/worlds-worker/device/browser-image';

import {removeOwnedContainerById as removeBrowserContainer} from '@thewrkr/worlds-worker/container/owned-container-removal';

const terminalPrefix='WORLDS_BROWSER_TERMINAL=';
function browserCellTerminal(output){
 const lines=String(output).split(/\r?\n/).filter(line=>line.startsWith(terminalPrefix));
 if(!lines.length)return null;
 let event;try{event=JSON.parse(lines.at(-1).slice(terminalPrefix.length));}catch{return null;}
 if(event?.kind!=='WorldsBrowserCellTerminal'||event.version!==1||!['display','control-endpoint','control-relay','storage-observation','handshake','active'].includes(event.phase)
  ||event.exitCode!==null&&(!Number.isInteger(event.exitCode)||event.exitCode<0||event.exitCode>255)
  ||event.exitSignal!==null&&(typeof event.exitSignal!=='string'||!/^[A-Z0-9]{1,16}$/.test(event.exitSignal))
  ||event.spawnErrorCode!==null&&(typeof event.spawnErrorCode!=='string'||!/^[A-Z0-9_]{1,32}$/.test(event.spawnErrorCode))
  ||event.displayExitCode!==null&&(!Number.isInteger(event.displayExitCode)||event.displayExitCode<0||event.displayExitCode>255)
  ||event.displayExitSignal!==null&&(typeof event.displayExitSignal!=='string'||!/^[A-Z0-9]{1,16}$/.test(event.displayExitSignal))
  ||event.displaySpawnErrorCode!==null&&(typeof event.displaySpawnErrorCode!=='string'||!/^[A-Z0-9_]{1,32}$/.test(event.displaySpawnErrorCode))
  ||!Number.isInteger(event.stderrBytes)||event.stderrBytes<0||event.stderrBytes>65536||typeof event.stderrTruncated!=='boolean'
  ||!/^sha256:[a-f0-9]{64}$/.test(event.stderrDigest))return null;
 return {kind:event.kind,version:1,phase:event.phase,exitCode:event.exitCode,exitSignal:event.exitSignal,spawnErrorCode:event.spawnErrorCode,
  displayExitCode:event.displayExitCode,displayExitSignal:event.displayExitSignal,displaySpawnErrorCode:event.displaySpawnErrorCode,
  stderrBytes:event.stderrBytes,stderrTruncated:event.stderrTruncated,stderrDigest:event.stderrDigest};
}
function browserControlRelayObservation(output){
 let value;try{value=JSON.parse(output);}catch{return null;}
 if(value?.kind!=='WorldsBrowserControlRelayObservation'||value.version!==1||!Number.isSafeInteger(value.closureCount)||value.closureCount<0||!Array.isArray(value.closures)||value.closures.length>16||value.closures.length>value.closureCount||value.closures.some(item=>!Number.isSafeInteger(item.connection)||item.connection<1||typeof item.at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(item.at)||!['gateway-peer-error','chromium-peer-error','gateway-peer-close','chromium-peer-close'].includes(item.reason)))return null;
 return value;
}

/** The existing maintained browser-cell owns Chromium, its tmpfs and CDP relay.
 * Only the admitted application's private service network is attached. */
export async function launchRepositoryBrowserSession({backend,service,signal,origin,requireInstalledImage=false}){
 let original;
 if(origin!==undefined){if(typeof origin!=='string'||origin.length>2048)throw new Error('Browser origin is not bounded');original=new URL(origin);if(!['http:','https:'].includes(original.protocol)||original.origin!==origin||original.username||original.password)throw new Error('Browser needs one exact reviewed origin');}
 const controlPort=original?.port==='19223'||original?.port==='19222'?29223:19223;
 // Only a low reviewed origin needs a namespaced sysctl for the unprivileged
 // browser-cell user to bind it. High ports must not require sysctl support.
 const originPort=original?Number(original.port||(original.protocol==='https:'?'443':'80')):null;
 const needsLowPortBinding=originPort!==null&&originPort<1024;
 const internalOrigin=`http://${service.receipt.name}:${service.receipt.port}`;
 const startupDeadline=service.expiresAt;
 if(!Number.isSafeInteger(startupDeadline)||startupDeadline<=Date.now())throw new Error('Browser service lease has expired');
 const id=randomUUID(),name=`pw-service-${service.id}-browser-${id.slice(0,6)}`,capability=randomBytes(32).toString('hex');
 let image,stage='image';
 let closed=false,closureReceipt=null,closureWork=null;
 const closeOwned=async()=>{
  if(closed)return closureReceipt;
  let state;try{state=await backend.inspect(name);}catch(error){if(/No such|not found/i.test(error.message)){closed=true;return closureReceipt={kind:'WorldsBrowserCleanupObservation',version:1,preCloseState:null,cellTerminal:null,removed:true};}throw error;}
  if(state.Config.Labels?.['dev.worlds.assurance-service']!==service.id)throw new Error('Browser ownership mismatch');
  const running=state.State?.Running===true;
  const preCloseState={running,exitCode:running?null:state.State?.ExitCode??null,oomKilled:state.State?.OOMKilled===true};
  let cellTerminal=null;
  try{cellTerminal=browserCellTerminal(await backend.run(['logs','--tail','64',name],{includeStderr:true,maxBuffer:65536}));}catch{}
  let controlRelay=null;
  if(running)try{controlRelay=browserControlRelayObservation(await backend.run(['exec',name,'cat','/tmp/worlds-cdp-relay.json'],{maxBuffer:8192}));}catch{}
  const tcpGateway=backend.gatewayDiagnostics?.(service.id,name)??null;
  // Service cancellation may concurrently remove this child. Remove only the
  // inspected immutable identity; an independently verified absence is success
  // even when the competing removal won the race.
  const containerId=state.Id;
  if(!/^[a-f0-9]{64}$/u.test(containerId??''))throw new Error('Browser container identity is unavailable');
  await removeBrowserContainer(backend,containerId);
  try{await backend.inspect(name);}catch(error){if(/No such|not found/i.test(error.message)){closed=true;return closureReceipt={kind:'WorldsBrowserCleanupObservation',version:1,preCloseState,cellTerminal,cdpTransport:{controlRelay,tcpGateway},removed:true};}throw error;}
  throw new Error('Browser remains after cleanup');
 };
 const close=()=>{
  if(closed)return Promise.resolve(closureReceipt);
  if(!closureWork)closureWork=closeOwned().finally(()=>{closureWork=null;});
  return closureWork;
 };
 try{
  signal?.throwIfAborted();
  image=await (requireInstalledImage?inspectBrowserImage(backend):ensureBrowserImage(backend));
  signal?.throwIfAborted();
  stage='container-start';
  await backend.run(['run','-d','--name',name,'--network',service.receipt.network,'--label',`dev.worlds.assurance-service=${service.id}`,'--label',`dev.worlds.world=${service.id}`,'--env',`WORLDS_BROWSER_PORT=${controlPort-1}`,'--env',`WORLDS_BROWSER_CONTROL_PORT=${controlPort}`,'--env',`WORLDS_BROWSER_STARTUP_DEADLINE=${startupDeadline}`,...(original?['--env',`WORLDS_BROWSER_ORIGIN=${original.origin}`,'--env',`WORLDS_BROWSER_TARGET=${internalOrigin}`]:[]),...(needsLowPortBinding?['--sysctl','net.ipv4.ip_unprivileged_port_start=0']:[]),'--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=268435456,mode=1777','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','768m','--memory-swap','768m','--cpus','1','--pids-limit','256',image],{signal});
  stage='handshake';
  let handshake;
  while(Date.now()<startupDeadline){signal?.throwIfAborted();try{handshake=JSON.parse(await backend.run(['exec',name,'cat','/tmp/worlds-browser.json'],{signal,timeout:Math.max(1,Math.min(5000,startupDeadline-Date.now())),maxBuffer:8192}));break;}catch(error){if(signal?.aborted)throw error;}await new Promise(r=>setTimeout(r,100));}
  const endpoint=new URL(handshake?.endpoint??'invalid:');
  if(handshake?.controlAuth?.scheme!=='bearer'||!(/^[a-f0-9]{64}$/u.test(handshake.controlAuth.capability??''))||handshake?.version!==2||handshake.transport!=='cdp-relay-v1'||handshake.browser!=='chromium'||handshake.display?.kind!=='owned-xvfb'||handshake.display.name!==':99'||handshake.display.geometry!=='1280x800x24'||endpoint.protocol!=='ws:'||Number(endpoint.port)!==controlPort||!/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint.pathname)||handshake.cacheStorage?.kind!=='tmpfs'||handshake.cacheProcessStorage?.kind!=='tmpfs')throw new Error('Owned browser handshake invalid');
  stage='isolation';
  const state=await backend.inspect(name),networks=Object.keys(state.NetworkSettings.Networks);if(!state.State.Running||networks.length!==1||networks[0]!==service.receipt.network)throw new Error('Browser network or liveness failed');
  const network=JSON.parse(await backend.run(['network','inspect',service.receipt.network]))[0];if(!network.Internal||network.Labels?.['dev.worlds.assurance-service']!==service.id||state.HostConfig.ReadonlyRootfs!==true)throw new Error('Browser isolation verification failed');
  stage='relay';
  const listener=(await backend.endpoints(name,[{name:'control',containerPort:controlPort}])).control;
  const downloadDirectory=`/tmp/worlds-downloads-${id}`;
  const readDownload=async(guid,maximumBytes)=>{
   if(closed||Date.now()>=service.expiresAt||!/^[a-f0-9-]{36}$/u.test(guid)||!Number.isSafeInteger(maximumBytes)||maximumBytes<=0||maximumBytes>100*1024*1024)throw Error('Owned browser download request invalid');
   const state=await backend.inspect(name);if(!state.State.Running||state.Config.Labels?.['dev.worlds.assurance-service']!==service.id)throw Error('Download container ownership changed');
   const script=`const fs=require('node:fs'),crypto=require('node:crypto');const file=process.argv[1],maximum=Number(process.argv[2]);let fd;try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.size>maximum)throw Error('Download exceeds reviewed bound');const hash=crypto.createHash('sha256'),buffer=Buffer.alloc(65536);let bytes=0,n;while((n=fs.readSync(fd,buffer,0,buffer.length,null))){bytes+=n;if(bytes>maximum)throw Error('Download exceeded reviewed bound');hash.update(buffer.subarray(0,n));}console.log(JSON.stringify({bytes,digest:hash.digest('hex')}));}finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(file);}catch{}}`;
   const result=JSON.parse(await backend.run(['exec',name,'node','-e',script,`${downloadDirectory}/${guid}`,String(maximumBytes)],{signal,timeout:Math.max(1,Math.min(10000,service.expiresAt-Date.now())),maxBuffer:2048}));
   if(!Number.isSafeInteger(result.bytes)||result.bytes<0||result.bytes>maximumBytes||!(/^[a-f0-9]{64}$/u.test(result.digest??'')))throw Error('Owned download digest invalid');return result;
  };
  return {id,capability,downloadDirectory,readDownload,controlAuthorization:`Bearer ${handshake.controlAuth.capability}`,endpoint:`http://${listener.host}:${listener.port}${endpoint.pathname}`,baseUrl:original?.origin??internalOrigin,expiresAt:service.expiresAt,close,evidence:{kind:'WorldsBrowserLease',sourceRevision:service.revision,serviceId:service.id,image,networkPolicy:'deny-egress',transport:'cdp-relay-v1',controlIsolation:'capability-authenticated-loopback-cdp-v1',display:'owned-xvfb',storage:'owned-tmpfs',...(original?{originalOrigin:original.origin,originRouting:'owned-loopback-tls-proxy'}:{}),expiresAt:service.expiresAt}};
 }catch(error){
  let cellState;
  if(stage!=='image')try{
   const state=await backend.inspect(name);
   if(state.Config?.Labels?.['dev.worlds.assurance-service']===service.id){
    const running=state.State?.Running===true;
    cellState={running,exitCode:running?null:state.State?.ExitCode??null,oomKilled:state.State?.OOMKilled===true};
   }
  }catch{}
  const failure=new Error(`Owned repository browser unavailable at ${stage}`);
  failure.code='BROWSER_SURFACE_UNAVAILABLE';
  failure.browserId=id;
  failure.details={stage,...(cellState?{cellState}:{}),failureDigest:`sha256:${createHash('sha256').update(String(error?.message??error)).digest('hex')}`};
  failure.cause=error;
  try{const closure=await close();failure.cleanup=closure;if(closure?.cellTerminal)failure.details.cellTerminal=closure.cellTerminal;}catch(cleanup){
   const aggregate=new AggregateError([failure,cleanup],'Owned repository browser cleanup unverified');
   aggregate.code='BROWSER_SURFACE_CLEANUP_UNVERIFIED';
   aggregate.details=failure.details;
   throw aggregate;
  }
  throw failure;
 }
}
export async function cleanupRepositoryBrowserChildren({backend,id}){
 if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('Invalid browser service identity');
 const ids=(await backend.run(['ps','-aq','--filter',`label=dev.worlds.assurance-service=${id}`])).trim().split(/\s+/).filter(Boolean);
 for(const container of ids){
  let state;
  try{state=await backend.inspect(container);}catch(error){if(/No such|not found/i.test(error.message))continue;throw error;}
  if(!state.Name?.startsWith(`/pw-service-${id}-browser-`))continue;
  if(state.Config.Labels?.['dev.worlds.assurance-service']!==id||!/^[a-f0-9]{64}$/u.test(state.Id??''))throw new Error('Browser child ownership mismatch');
  await removeBrowserContainer(backend,state.Id);
  const ownedName=state.Name.slice(1);
  try{await backend.inspect(ownedName);}catch(error){if(/No such|not found/i.test(error.message))continue;throw error;}
  throw new Error('Browser child name remains after cleanup');
 }
}
