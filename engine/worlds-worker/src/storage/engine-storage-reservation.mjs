// Engine storage is one exclusive scheduler resource per Docker engine
// (`/engine/<id>/storage`). Builds and image writes that need it wait for it
// here, in arrival order, instead of failing because another owned build or
// image write holds it.
//
// The wait is deliberately not a scheduler `wait:true` queue entry. The shared
// scheduler grants strictly in queue order, so a storage waiter queued there
// would hold back every unrelated reservation (worlds, build CPU) behind it,
// and fail-fast callers would get BUSY for "earlier waiters". Here only the
// first participant in this process asks the scheduler, with `wait:false`, so
// nothing is journaled while waiting, a crash leaves no pending record, and
// every other reservation keeps its own behavior.
//
// Deadlock freedom rests on one invariant the callers keep: nothing waits here
// while it holds engine storage, and a storage holder never waits for anything
// a storage waiter holds. The wait is bounded and cancellable.
const lanes=new WeakMap();
export const ENGINE_STORAGE_WAIT_MS=1800000;
const RETRY_MS=250;

function laneFor(scheduler,resource){
  let byResource=lanes.get(scheduler);if(!byResource)lanes.set(scheduler,byResource=new Map());
  let lane=byResource.get(resource);if(!lane)byResource.set(resource,lane={queue:[],wakers:new Set()});
  return {lane,byResource};
}
function wake(lane){for(const waker of [...lane.wakers])waker();}
// Resolves on timeout or wake; rejects with the abort reason on cancellation.
function pause(lane,ms,signal){
  return new Promise((resolve,reject)=>{
    if(signal?.aborted){reject(signal.reason);return;}
    const finish=settle=>{clearTimeout(timer);lane.wakers.delete(waker);signal?.removeEventListener('abort',abort);settle();};
    const waker=()=>finish(resolve),abort=()=>finish(()=>reject(signal.reason));
    const timer=setTimeout(waker,ms);
    lane.wakers.add(waker);signal?.addEventListener('abort',abort,{once:true});
  });
}

/** Reserves the request's single exclusive engine storage resource, waiting
 * FIFO for at most `waitMs`. Only scheduler BUSY refusals are waited on. */
export async function reserveEngineStorage(scheduler,request,{signal,waitMs=ENGINE_STORAGE_WAIT_MS,retryMs=RETRY_MS}={}){
  if(!scheduler||typeof scheduler.reserve!=='function')throw Error('Engine storage reservation requires the shared scheduler');
  if(!Number.isSafeInteger(waitMs)||waitMs<0||waitMs>86400000||!Number.isSafeInteger(retryMs)||retryMs<1||retryMs>60000)throw Error('Invalid engine storage wait bound');
  const resources=request?.resources;
  if(!Array.isArray(resources)||resources.length!==1||resources[0].mode!=='write'||!/^\/engine\/[a-f0-9]{64}\/storage$/.test(resources[0].path??''))throw Error('Engine storage reservation names exactly one engine storage resource');
  signal?.throwIfAborted();
  const {lane,byResource}=laneFor(scheduler,resources[0].path),ticket={},started=Date.now(),deadline=started+waitMs;
  lane.queue.push(ticket);
  let last;
  try{
    for(;;){
      signal?.throwIfAborted();
      if(lane.queue[0]===ticket){
        try{return await scheduler.reserve(request,{signal,wait:false});}
        catch(error){if(error?.code!=='BUSY')throw error;last=error;}
      }
      const remaining=deadline-Date.now();
      if(remaining<=0)throw Object.assign(new Error(`Engine storage stayed reserved by other owned operations for the bounded ${waitMs} ms wait`,{cause:last}),{code:'BUSY',details:{...(last?.details??{}),waitedMs:Date.now()-started,waitBoundMs:waitMs,queuedHere:lane.queue.indexOf(ticket)}});
      await pause(lane,Math.min(retryMs,remaining),signal);
    }
  }finally{
    const index=lane.queue.indexOf(ticket);if(index>=0)lane.queue.splice(index,1);
    if(!lane.queue.length&&byResource.get(resources[0].path)===lane)byResource.delete(resources[0].path);
    // The next participant asks at once rather than after its retry interval.
    wake(lane);
  }
}
