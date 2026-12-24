import {setTimeout as delay} from 'node:timers/promises';

// `docker info --format '{{.ID}}'` exits 0 with an EMPTY line when the CLI
// reaches the daemon but its /info call fails (a 500 or a truncated body, as a
// busy engine produces). It also times out under load. Neither is evidence of a
// different engine. Read the identity again, bounded, and treat only a
// well-formed ID as an observation; only a definite different ID is a mismatch.
const ENGINE_ID=/^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/;
const RETRY_DELAYS_MS=Object.freeze([250,500,1000,2000,4000]);

/** Reads the selected engine's ID, retrying an empty, malformed or failed
 * read. Throws ENGINE_IDENTITY_UNAVAILABLE when no read succeeds in the bound;
 * that is never a confirmation of anything. Cancellation is honoured at once. */
export async function readDockerEngineId(backend,{signal,retryDelaysMs=RETRY_DELAYS_MS}={}){
 let lastFailure;
 for(let attempt=0;;attempt++){
  signal?.throwIfAborted();
  try{
   const id=String(await backend.run(['info','--format','{{.ID}}'],signal?{signal}:undefined)??'').trim();
   if(ENGINE_ID.test(id))return id;
   lastFailure=new Error(id?'Docker engine identity read was malformed':'Docker engine identity read was empty');
  }catch(error){
   if(signal?.aborted)throw signal.reason;
   lastFailure=error;
  }
  if(attempt>=retryDelaysMs.length)throw Object.assign(new Error('Docker engine identity could not be read; engine ownership remains unverified',{cause:lastFailure}),{code:'ENGINE_IDENTITY_UNAVAILABLE'});
  await delay(retryDelaysMs[attempt],undefined,signal?{signal}:undefined);
 }
}

/** Refuses only on a definite different engine. An unreadable identity throws
 * ENGINE_IDENTITY_UNAVAILABLE instead of the caller's mismatch error. */
export async function assertDockerEngineId(backend,expected,mismatch,{signal,retryDelaysMs}={}){
 const actual=await readDockerEngineId(backend,{signal,retryDelaysMs});
 if(actual!==expected)throw typeof mismatch==='function'?mismatch(actual):new Error(mismatch??'Docker engine identity changed');
 return actual;
}
