import {setTimeout as delay} from 'node:timers/promises';

// `docker inspect` (Docker CLI 29.9.1, verified against a stub engine) exits 0
// with EMPTY stdout when it cannot format what the engine sent: the formatter's
// error is only logged to stderr. An engine body that decodes but does not
// re-indent (trailing bytes after the object, as a busy engine produced) does
// this. Empty or unparseable stdout from a zero exit is therefore a transport
// failure, never an observation. Read it again, bounded; accept only a complete
// JSON array. A failing exit and a complete but unexpected value are not
// retried here, so callers keep refusing them exactly as before.
const RETRY_DELAYS_MS=Object.freeze([250,1000,2000]);

/** Runs a `docker inspect`-style command and returns its parsed JSON array. */
export async function readDockerInspect(backend,args,options={},{retryDelaysMs=RETRY_DELAYS_MS}={}){
 if(!Array.isArray(args)||!args.includes('inspect'))throw new TypeError('Invalid Docker inspect command');
 const signal=options.signal;
 for(let attempt=0;;attempt++){
  signal?.throwIfAborted();
  const raw=String(await backend.run(args,options)??'');
  let failure;
  if(raw.trim()){
   let value;
   try{value=JSON.parse(raw);}catch(error){if(!(error instanceof SyntaxError))throw error;failure=error;}
   if(!failure){
    if(!Array.isArray(value))throw Object.assign(new Error('Docker inspect output is not an array'),{code:'DOCKER_INSPECT_OUTPUT_INVALID'});
    return value;
   }
  }else failure=new Error('Docker inspect output was empty');
  if(attempt>=retryDelaysMs.length)throw Object.assign(new Error('Docker inspect output was empty or incomplete on every bounded read',{cause:failure}),{code:'DOCKER_INSPECT_OUTPUT_UNAVAILABLE'});
  await delay(retryDelaysMs[attempt],undefined,signal?{signal}:undefined);
 }
}
