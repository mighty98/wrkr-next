import {setTimeout as delay} from 'node:timers/promises';
import {readDockerInspect} from '@thewrkr/worlds-worker/container/docker-inspect-read';

// Engine reads and removals of containers this process owns, under a shared
// Docker engine that is also building, loading images and removing other
// proofs' containers. With the containerd snapshotter, `docker diff` mounts a
// temporary parent view and walks both trees, and container removal triggers
// snapshot garbage collection; both stall under that load. Observed
// (walletd-go, CLI/engine 29.9.1): a diff and a static reader `rm -f` were
// killed by the CLI's client timeout (empty stderr; the engine logged
// "error removing the parent view snapshot ... context canceled"), and a view
// collected mid-diff logged NotFound. Those are transport failures, not
// observations. Only they are retried, bounded; every other failure, and any
// complete diff, is returned to the caller exactly as before.

const removalStarted=new Set();
/** The owner is about to remove these containers (names or immutable IDs).
 * From now on no observation of them is accepted in this process. */
export function beginOwnedContainerRemoval(...references){for(const value of references)if(typeof value==='string'&&value)removalStarted.add(value);}
export function ownedContainerRemovalStarted(...references){return references.some(value=>typeof value==='string'&&removalStarted.has(value));}
/** A removal that is confirmed (absent) or refused releases the marks; the
 * names are UUID-scoped and never reused by another owner. */
export function endOwnedContainerRemoval(...references){for(const value of references)removalStarted.delete(value);}

const absentPattern=/No such (?:container|object)/iu;
export const engineObjectAbsent=error=>absentPattern.test(error?.message??'');

/** Classifies an OCI CLI failure. A caller-cancelled read is never transient. */
export function transientEngineFailure(error,{signal}={}){
 if(signal?.aborted||!error)return null;
 const cause=error.cause,message=String(error.message??'');
 if(cause?.name==='AbortError'||error.name==='AbortError')return null;
 // execFile's own timeout: SIGTERM by Node with no daemon answer on stderr.
 if(cause?.code==='ETIMEDOUT'||cause?.killed===true&&cause?.signal==='SIGTERM'&&!String(cause?.stderr??'').trim())return 'client-timeout';
 if(/removal of container [0-9a-f]+ is already in progress|is marked for removal/iu.test(message))return 'removal-in-progress';
 if(/snapshot \S+ does not exist|NotFound: snapshot|parent[- ]view|context canceled/iu.test(message))return 'snapshot';
 return null;
}

const DIFF_RETRY_DELAYS_MS=Object.freeze([500,2000,4000]);
/** `docker diff` of an owned, running container by its immutable ID.
 * `current()` re-reads the container; it must still be that ID and not being
 * removed (by its owner here, or by the engine) before every retry and after
 * the diff completes. A diff walks the container root against its image: on a
 * containerd-snapshotter engine a Go evidence workbench image (~0.5 GB of
 * toolchain caches) took 30 s on a busy WSL host, so the bound is two minutes. */
export async function readOwnedContainerDiff(backend,{id,names=[],current,signal,timeout=120000,maxBuffer=256*1024},{retryDelaysMs=DIFF_RETRY_DELAYS_MS}={}){
 if(!/^[a-f0-9]{64}$/u.test(id??'')||typeof current!=='function')throw new Error('Invalid owned container diff');
 const marked=()=>{if(ownedContainerRemovalStarted(id,...names))throw Object.assign(new Error('Owned container removal has started; it is not observed'),{code:'OWNED_CONTAINER_REMOVING'});};
 const live=async()=>{
  marked();
  const state=await current();
  if(state?.Id!==id||['removing','dead'].includes(state?.State?.Status))throw Object.assign(new Error('Owned container is no longer the observed container'),{code:'OWNED_CONTAINER_REMOVING'});
  marked();
 };
 for(let attempt=0;;attempt++){
  signal?.throwIfAborted();
  if(attempt)await live();else marked();
  let diff;
  try{diff=await backend.run(['diff',id],{signal,maxBuffer,timeout});}
  catch(error){
   const kind=transientEngineFailure(error,{signal});
   // A removal of the observed container itself is its owner's, never retried.
   if(!kind||kind==='removal-in-progress'||attempt>=retryDelaysMs.length)throw error;
   await delay(retryDelaysMs[attempt],undefined,signal?{signal}:undefined);
   continue;
  }
  await live();
  return String(diff??'');
 }
}

const REMOVE_RETRY_DELAYS_MS=Object.freeze([500,2000,4000,8000]);
/** Removes one owned container and confirms it is gone. `owns(inspection)`
 * must accept the container's labels before anything is removed; absence is
 * accepted only for the immutable ID that was verified as owned (or when the
 * owned name never resolved). Concurrent callers for one key share one removal. */
const removals=new Map();
export function removeOwnedContainer(backend,{key,name,owns,beforeRemove,timeout=120000},options={}){
 if(typeof key!=='string'||!key||typeof name!=='string'||!name||typeof owns!=='function')throw new Error('Invalid owned container removal');
 let pending=removals.get(key);
 if(!pending){
  pending=removeHeld(backend,{name,owns,beforeRemove,timeout},options).finally(()=>removals.delete(key));
  removals.set(key,pending);
 }
 return pending;
}
async function removeHeld(backend,{name,owns,beforeRemove,timeout},{retryDelaysMs=REMOVE_RETRY_DELAYS_MS,inspect}={}){
 const read=inspect??(async reference=>(await readDockerInspect(backend,['inspect',reference]))[0]);
 beginOwnedContainerRemoval(name);
 let container;
 try{container=await read(name);}
 catch(error){if(engineObjectAbsent(error)){endOwnedContainerRemoval(name);return {removed:'absent'};}throw error;}
 if(!owns(container))throw Object.assign(new Error('Refusing to remove a container without its retained ownership label'),{code:'OWNED_CONTAINER_UNOWNED'});
 const id=container?.Id;
 if(!/^[a-f0-9]{64}$/u.test(id??''))throw new Error('Owned container immutable identity unavailable');
 beginOwnedContainerRemoval(id);
 await beforeRemove?.(container);
 for(let attempt=0;;attempt++){
  let failure;
  try{await backend.run(['rm','-f',id],{timeout});}
  catch(error){if(!engineObjectAbsent(error)){failure=error;if(!transientEngineFailure(error))throw error;}}
  let present;
  try{present=await read(id);}
  catch(error){
   if(engineObjectAbsent(error)){endOwnedContainerRemoval(name,id);return {removed:'confirmed',id};}
   if(!transientEngineFailure(error)||attempt>=retryDelaysMs.length)throw error;
  }
  if(present&&(present.Id!==id||!owns(present)))throw new Error('Owned container identity changed during removal');
  if(attempt>=retryDelaysMs.length)throw failure??Object.assign(new Error('Owned container remains after cleanup'),{code:'OWNED_CONTAINER_REMAINS'});
  await delay(retryDelaysMs[attempt]);
 }
}
