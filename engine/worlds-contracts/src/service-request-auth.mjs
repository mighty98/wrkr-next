import {createHash} from 'node:crypto';
import {assessRedaction} from './evidence.mjs';

/** Explicit HTTP credentials a proof sends to the product under test.
 *
 * These are SYNTHETIC test credentials chosen by the proof author (for example
 * an adversarial username containing ':'), never secrets resolved from a vault.
 * Raw Authorization request headers stay forbidden: the adapter derives the
 * header from this typed value so the scheme is reviewable and receipts can
 * retain a redaction instead of the secret. A bearer token or basic password
 * may instead be exactly {{value:name}}: a value the session owns (generated,
 * or a committed source literal), expanded only when the request is sent and
 * redacted by name, so the reviewed input never carries it. */
export const serviceRequestAuthLimits=Object.freeze({username:256,password:256,token:4096});
const printable=/^[\x20-\x7e]*$/;
const placeholder=/^{{value:([A-Za-z][A-Za-z0-9_.-]{0,63})}}$/;
function field(value,maximum,minimum=0){
  if(typeof value!=='string'||value.length<minimum||value.length>maximum||!printable.test(value))throw new Error('Service request credential is outside the bounded printable contract');
  return value;
}
function keys(value,expected){
  const actual=Object.keys(value).sort();
  if(actual.length!==expected.length||actual.some((key,index)=>key!==expected[index]))throw new Error('Service request credential has unexpected fields');
}
export function validateServiceRequestAuth(value){
  if(value===undefined)return undefined;
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Service request credential must be an object');
  if(value.scheme==='basic'){
    keys(value,['password','scheme','username']);
    return Object.freeze({scheme:'basic',username:field(value.username,serviceRequestAuthLimits.username),password:field(value.password,serviceRequestAuthLimits.password)});
  }
  if(value.scheme==='bearer'){
    keys(value,['scheme','token']);
    const token=field(value.token,serviceRequestAuthLimits.token,1);
    if(/\s/.test(token))throw new Error('Service request bearer credential cannot contain whitespace');
    return Object.freeze({scheme:'bearer',token});
  }
  throw new Error('Service request credential scheme must be basic or bearer');
}
/** The only credential-shaped proof input admitted by the transport. The
 * author declares synthetic credentials; recognizable secret material remains
 * forbidden, and callers must restrict this contract to HTTP request auth. */
export function validateSyntheticServiceRequestAuth(value){
  if(value===undefined)return undefined;
  if(!value||Object.getPrototypeOf(value)!==Object.prototype)throw new Error('Synthetic service request auth must be a plain object');
  const auth=validateServiceRequestAuth(value);
  if(assessRedaction(Object.values(auth))!=='passed')throw new Error('Synthetic service request auth contains sensitive material');
  return auth;
}
/** The session value names a credential's {{value:name}} token or password refers to. */
export function serviceRequestAuthValueNames(value){
  const auth=validateServiceRequestAuth(value);
  const match=auth===undefined?null:placeholder.exec(auth.scheme==='basic'?auth.password:auth.token);
  return match?[match[1]]:[];
}
/** Basic encodes username + ':' + password byte-for-byte, so a username that
 * itself contains ':' is preserved for adversarial authentication cases. A
 * {{value:name}} token or password is replaced by the session's value; one the
 * session does not hold is refused rather than sent as written. */
export function serviceAuthorizationHeader(value,values=new Map()){
  const declared=validateServiceRequestAuth(value);
  if(!declared)throw new Error('Service request credential is absent');
  const expand=secret=>{const match=placeholder.exec(secret);if(!match)return secret;const next=values.get(match[1]);if(typeof next!=='string'||!next)throw new Error('Service request credential value is unavailable');return next;};
  const auth=validateServiceRequestAuth(declared.scheme==='basic'?{...declared,password:expand(declared.password)}:{...declared,token:expand(declared.token)});
  return auth.scheme==='basic'?`Basic ${Buffer.from(`${auth.username}:${auth.password}`,'utf8').toString('base64')}`:`Bearer ${auth.token}`;
}
const digest=value=>'sha256:'+createHash('sha256').update(value,'utf8').digest('hex');
/** The receipt form: scheme and username, with the secret only as a digest, or
 * as the name of the session value it refers to. */
export function redactServiceRequestAuth(value){
  const auth=validateServiceRequestAuth(value);
  if(!auth)return undefined;
  const [name]=serviceRequestAuthValueNames(auth);
  if(auth.scheme==='basic')return name?{scheme:'basic',username:auth.username,passwordValue:name,synthetic:true}:{scheme:'basic',username:auth.username,passwordDigest:digest(auth.password),synthetic:true};
  return name?{scheme:'bearer',tokenValue:name,synthetic:true}:{scheme:'bearer',tokenDigest:digest(auth.token),synthetic:true};
}
