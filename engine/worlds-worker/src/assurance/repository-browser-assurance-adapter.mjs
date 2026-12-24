import {ownedDownloads} from '../../../worlds-browser-journey/downloads.mjs';
import {BrowserSimulator} from '../../../worlds-browser-journey/simulation.mjs';
import {verifyOwnedBrowserSimulation} from '@thewrkr/worlds-contracts/browser-simulation';
import {installBrowserSession,clearBrowserSession} from '../../../worlds-browser-journey/session.mjs';
import {playwrightState} from '@thewrkr/worlds-contracts/browser-session';
import {browserWindows,activeWindow,refreshWindowOwner,act,observeBrowser,assertJourneyHealthy} from '../../../worlds-browser-journey/index.mjs';
import {chromium} from 'playwright-core';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {validateRepositoryBrowserInput,repositoryBrowserObservationMatches,repositoryBrowserOwnedOrigin,repositoryBrowserOrigin} from '@thewrkr/worlds-contracts/repository-browser-proof';
const cleanupFailure=cause=>Object.assign(Error('Owned browser proof cleanup remains unconfirmed',{cause}),{code:'CLEANUP_UNCONFIRMED'});

/** Browser and app belong to the same isolated service world. This controller
 * observes Chromium over its private CDP relay; target code never writes the
 * adapter's observations or proof receipt. Normal proof-job funding, cancellation,
 * resource journals and settlement remain the only execution lifecycle. */
export function createRepositoryBrowserAssuranceAdapter(surfaces){
 return Object.freeze({id:'playwright-browser',roles:['trigger'],maximumCode:'executed',maximumFidelity:'real',
 async execute({source,input,node,signal,execution}){
  validateRepositoryBrowserInput(input);
  if(input.revision!==source.revision)throw Error('Browser proof source revision changed');
  if(!surfaces.browserReady())throw Error('Installed owned browser image is unavailable');
  if(!execution||!['dedicated-host','operator'].includes(execution.fundingMode)||!Number.isFinite(Date.parse(execution.executionDeadline)))throw Error('Owned browser proof requires its admitted host deadline');
  const origin=repositoryBrowserOrigin(input);
  let lease,browser,context,closed,networkWorld,simulator,simulation,download,actor=null,sessionScript=null,error=null;const actions=[],observations=[],transfers=[],windows=[],sessionTransitions=[];
  try{
   if(input.actorProfile)actor=surfaces.consumeBrowserActor({...source,...execution.sourceAuthority},input,execution,node.id);
   lease=await surfaces.browserProofLaunch(source,{sourcePaths:[input.sourcePath],origin,...(input.networkWorld?{networkWorld:input.networkWorld}:{})},{signal,executionDeadline:execution.executionDeadline});
   if(lease.evidence?.controlIsolation!=='capability-authenticated-loopback-cdp-v1')throw Error('Browser control isolation is unverified');
   const cap=new URL(lease.cdpPath,'http://localhost').searchParams.get('cap');
   const target=surfaces.browserTarget(lease.id,cap),endpoint=new URL(target.url);endpoint.protocol='ws:';
   browser=await chromium.connectOverCDP(endpoint.href,{headers:{authorization:target.authorization},timeout:Math.min(30000,Math.max(1,lease.expiresAt-Date.now()))});
   context=await browser.newContext({serviceWorkers:'block',acceptDownloads:true,...(actor?{storageState:playwrightState(actor.state)}:{})});
   if(actor)sessionScript=await installBrowserSession(context,actor.state);
   await context.route('**/*',async route=>{
    let url;try{url=new URL(route.request().url());}catch{return route.abort();}
    if(url.origin!==origin&&!['data:','blob:','about:'].includes(url.protocol))return route.abort();
    return route.continue();
   });
   if(input.simulation){simulator=new BrowserSimulator(input.simulation,{sourceOwnedOrigin:origin,deadline:lease.expiresAt});await simulator.install(context,origin);}
   let page=await context.newPage();page.setDefaultTimeout(10000);page.setDefaultNavigationTimeout(30000);
   const check=()=>{signal?.throwIfAborted();if(Date.now()>=lease.expiresAt)throw Error('Owned browser deadline expired');};
   const guard={error:null,allow:url=>{if(new URL(url).origin!==origin)throw Error('Browser window left owned origin');},visit:url=>guard.allow(url)};
   download=await ownedDownloads(browser,page,lease,origin);
   const journey=browserWindows(page,origin,guard,context,{deadline:()=>lease.expiresAt,download,session:async action=>{
    await sessionScript?.dispose();sessionScript=null;
    if(action==='restore-session'){if(!actor)throw Error('Restoration requires a bound actor state');await context.setStorageState(playwrightState(actor.state));sessionScript=await installBrowserSession(context,actor.state,true);journey.sessionTransitions.push({action:'restore',stateDigest:actor.binding.stateDigest});}
    else {await clearBrowserSession(context,Math.max(1,Math.min(10000,lease.expiresAt-Date.now())));await context.setStorageState({cookies:[],origins:[]});journey.sessionTransitions.push({action:'clear',stateDigest:null});}
   }});
   const reviewedPaths=new Set([input.route,...input.actions.filter(item=>item.action==='navigate').map(item=>item.path),...input.actions.filter(item=>item.action==='observe'&&item.expectation.kind==='url-path').map(item=>item.expectation.path),...(input.expectation.kind==='url-path'?[input.expectation.path]:[])]);
   const observeOwned=async(page,expectation,index)=>{if(actor&&!reviewedPaths.has(new URL(page.url()).pathname))throw Error('Actor route is outside reviewed evidence paths');const observed=await observe(page,expectation,index,lease.expiresAt,journey.active,origin);if(actor&&!reviewedPaths.has(observed.path))throw Error('Actor route is outside reviewed evidence paths');return observed;};

   await page.goto(new URL(input.route,origin).href,{waitUntil:'domcontentloaded'});check();
   assertJourneyHealthy(journey);download.assertHealthy();
   for(let index=0;index<input.actions.length;index++){
    check();const action=input.actions[index];
    const beforeTransfers=journey.transfers.length,beforeWindows=journey.events.length,beforeSessions=journey.sessionTransitions.length;
    if(action.action==='observe')observations.push(await observeOwned(page,action.expectation,index));
    else await act(journey,action,origin);
    page=activeWindow(journey).page;refreshWindowOwner(journey);
    transfers.push(...journey.transfers.slice(beforeTransfers).map(item=>({...item,stepIndex:index})));
    windows.push(...journey.events.slice(beforeWindows).map(item=>({...item,stepIndex:index})));
    sessionTransitions.push(...journey.sessionTransitions.slice(beforeSessions).map(item=>({...item,stepIndex:index})));
    check();assertJourneyHealthy(journey);download.assertHealthy();
    if(new URL(page.url()).origin!==origin)throw Error('Browser action left its owned origin');
    actions.push({index,actionDigest:assuranceDigest(action)});
   }
   observations.push(await observeOwned(page,input.expectation,null));check();assertJourneyHealthy(journey);download.assertHealthy();
   if(input.networkWorld)networkWorld=await lease.collectNetworkWorld();
   if(simulator){simulation=simulator.receipt();verifyOwnedBrowserSimulation(input.simulation,simulation,origin);}
  }catch(cause){error=typeof cause?.code==='string'&&/^[A-Z_]{1,80}$/u.test(cause.code)?cause.code:'BROWSER_EXECUTION_INCOMPLETE';}
  finally{
   if(actor)actor.state=null;
   try{await sessionScript?.dispose();}catch{error??='BROWSER_SESSION_CLOSE_FAILED';}
   try{await download?.dispose();}catch{error??='BROWSER_DOWNLOAD_CLOSE_FAILED';}
   try{await context?.close();}catch{error??='BROWSER_CONTEXT_CLOSE_FAILED';}
   try{await browser?.close();}catch{error??='BROWSER_CONNECTION_CLOSE_FAILED';}
   if(lease)try{closed=await lease.close();}catch(cause){throw cleanupFailure(cause);}
  }
  if(!lease){if(surfaces.activeFor?.(source))throw cleanupFailure(Error('Browser launch retained active resources'));throw Error(error??'Owned browser could not launch');}
  if(closed?.status!=='closed'||closed.id!==lease.id||closed.revision!==source.revision||closed.cleanup?.removed!==true||closed.serviceCleanup?.status!=='closed'||closed.serviceCleanup.id!==lease.evidence?.serviceId)throw cleanupFailure(Error('Browser and application closure did not match'));
  if(lease.evidence?.controlIsolation!=='capability-authenticated-loopback-cdp-v1')throw Error('Closed browser receipt lacks authenticated control isolation');
  if(simulator)simulation=simulator.receipt();
  const body={kind:'WorldsBrowserReceipt',version:1,id:lease.id,serviceId:lease.evidence.serviceId,repositoryId:source.repositoryId,revision:source.revision,sourcePath:input.sourcePath,inputDigest:assuranceDigest(input),artifactDigest:lease.artifactDigest.startsWith('sha256:')?lease.artifactDigest:`sha256:${lease.artifactDigest}`,browserImage:lease.evidence.image,controlIsolation:lease.evidence.controlIsolation,origin,...(simulation?{simulation}:{}),...(networkWorld?{networkWorld}:{}),actor:actor?.binding??null,actions,observations,transfers,windows,sessionTransitions,error,cleanup:{browser:closed.cleanup,service:closed.serviceCleanup}};
  const evidence={...body,digest:assuranceDigest(body)};
  if(error||actions.length!==input.actions.length||!observations.some(item=>item.stepIndex===null))return {status:'blocked',evidence};
  const matched=observations.every(item=>repositoryBrowserObservationMatches(item,origin));
  return {status:matched?'passed':'diverged',output:matched,evidence};
 }});
}
async function observe(page,expectation,stepIndex,expiresAt,window,origin){const {matched,...facts}=await observeBrowser(page,expectation,origin,expiresAt);return {...facts,stepIndex,window};}
