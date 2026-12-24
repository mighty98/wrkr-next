import {validateSyntheticServiceRequestAuth} from './service-request-auth.mjs';
import {admitServiceBatch} from './service-batch.mjs';

/** Exact credential-shaped objects allowed by an HTTP proof input. Nothing
 * else in the input, including request bodies, escapes ordinary secret checks. */
export function syntheticServiceProofAuthObjects(input){
  const allowed=new Set();
  const admit=auth=>{
    if(auth===undefined)return;
    validateSyntheticServiceRequestAuth(auth);
    allowed.add(auth);
  };
  if(!input||typeof input!=='object'||Array.isArray(input))return allowed;
  admit(input.auth);
  if(Array.isArray(input.workflow))for(const action of input.workflow)if(action&&typeof action==='object')admit(action.auth);
  if(input.batch!==undefined){
    admitServiceBatch(input.batch);
    for(const item of input.batch.cases)admit(item.request.auth);
  }
  return allowed;
}
