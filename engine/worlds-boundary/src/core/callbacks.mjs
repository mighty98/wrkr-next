import {createHash,createHmac} from 'node:crypto';
import {DurableWorldStore} from '@thewrkr/worlds-boundary/core/boundary-store';
import {canonicalJson} from '@thewrkr/worlds-core/core/kernel';
const hash = value => 'sha256:'+createHash('sha256').update(value).digest('hex');
const id = value => {if(typeof value!=='string'||!value.length||value.length>256||/[\r\n\0]/.test(value))throw new Error('Invalid callback identifier');return value;};
const bounded = (v,min,max) => {if(!Number.isSafeInteger(v)||v<min||v>max)throw new Error('Callback bound exceeded');return v;};
const freeze = x => {if(x&&typeof x==='object'){Object.freeze(x);Object.values(x).forEach(freeze);}return x;};
const header = value => {if(typeof value!=='string'||!/^[-a-z0-9]+$/.test(value)||['host','content-length','connection','transfer-encoding','authorization','proxy-authorization'].includes(value))throw new Error('Invalid callback header');return value;};

/** Compile an exact, bounded callback transport; no provider business semantics are inferred. */
export function compileCallbackContract(input,{allowedOrigins=[]}={}) {
 if(input?.apiVersion!=='worlds.dev/v1alpha1'||input.kind!=='CallbackContract')throw new Error('Expected CallbackContract');
 const allowed=new Set(['apiVersion','kind','metadata','destination','method','signing','auth','headers','retry','timeoutMs','maxBodyBytes','maxResponseBytes','maxEvents','maxStateBytes']);
 if(Object.keys(input).some(k=>!allowed.has(k)))throw new Error('Unknown callback contract field');
 const url=new URL(input.destination);if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash||!allowedOrigins.includes(url.origin))throw new Error('Callback destination requires explicit allowed origin');
 if(input.method!==undefined&&input.method!=='POST')throw new Error('Callbacks support POST only');
 const signing=structuredClone(input.signing??{scheme:'none'});
 if(!['none','standardwebhooks-v1','hmac-sha256'].includes(signing.scheme))throw new Error('Unsupported callback signature scheme');
 if(Object.keys(signing).some(k=>!['scheme','secretRef','headers','prefix','additional'].includes(k)))throw new Error('Unknown callback signing field');
 if(signing.scheme!=='none'){
   if(typeof signing.secretRef!=='string'||!/^pwsecret:v1:[a-f0-9-]{36}$/.test(signing.secretRef))throw new Error('Callback signing requires a scoped secret reference');
   const defaults=signing.scheme==='standardwebhooks-v1'?{id:'webhook-id',timestamp:'webhook-timestamp',signature:'webhook-signature'}:{signature:'x-hub-signature-256'};
   signing.headers={...defaults,...signing.headers};
   if(Object.keys(signing.headers).some(k=>!Object.hasOwn(defaults,k)))throw new Error('Unknown signature header role');
   const names=Object.values(signing.headers).map(header);if(new Set(names).size!==names.length)throw new Error('Duplicate callback signature header');
   if(signing.prefix!==undefined&&(signing.scheme!=='hmac-sha256'||typeof signing.prefix!=='string'||signing.prefix.length>32||/[\r\n]/.test(signing.prefix)))throw new Error('Invalid signature prefix');
 }
 if(signing.additional!==undefined){
   if(signing.scheme!=='hmac-sha256'||!Array.isArray(signing.additional)||signing.additional.length>2)throw new Error('Additional signatures require bounded primary HMAC-SHA256');
   const names=new Set(Object.values(signing.headers));
   for(const additional of signing.additional){
     if(!additional||typeof additional!=='object'||Array.isArray(additional)||Object.keys(additional).some(k=>!['scheme','header','prefix'].includes(k))||!['hmac-sha1','hmac-sha256'].includes(additional.scheme))throw new Error('Unsupported additional signature');
     header(additional.header);if(names.has(additional.header))throw new Error('Duplicate callback signature header');names.add(additional.header);
     if(additional.prefix!==undefined&&(typeof additional.prefix!=='string'||additional.prefix.length>32||/[\r\n]/.test(additional.prefix)))throw new Error('Invalid additional signature prefix');
   }
 }
 let auth;
 if(input.auth!==undefined){
   if(!input.auth||typeof input.auth!=='object'||Array.isArray(input.auth)||Object.keys(input.auth).some(k=>!['scheme','usernameRef','passwordRef'].includes(k))||input.auth.scheme!=='basic')throw new Error('Unsupported callback authentication');
   for(const ref of [input.auth.usernameRef,input.auth.passwordRef])if(typeof ref!=='string'||!/^pwsecret:v1:[a-f0-9-]{36}$/.test(ref))throw new Error('Callback authentication requires scoped secret references');
   auth=structuredClone(input.auth);
 }
 const headers={'content-type':'application/json',...input.headers};
 for(const [name,value] of Object.entries(headers)){header(name);if(typeof value!=='string'||value.length>4096||/[\r\n\0]/.test(value)||Object.values(signing.headers??{}).includes(name)||(signing.additional??[]).some(item=>item.header===name))throw new Error('Invalid or reserved callback header');}
 const retry={maxAttempts:input.retry?.maxAttempts??3,delaysMs:input.retry?.delaysMs??[1000,2000]};
 bounded(retry.maxAttempts,1,20);if(!Array.isArray(retry.delaysMs)||retry.delaysMs.length>20)throw new Error('Invalid retry delays');retry.delaysMs.forEach(v=>bounded(v,0,86400000));
 const plan={apiVersion:input.apiVersion,kind:'CallbackPlan',name:id(input.metadata?.name),destination:url.href,method:'POST',signing,...(auth?{auth}:{}),headers,retry,
  timeoutMs:bounded(input.timeoutMs??10000,100,60000),maxBodyBytes:bounded(input.maxBodyBytes??1048576,1,16777216),maxResponseBytes:bounded(input.maxResponseBytes??65536,1,1048576),maxEvents:bounded(input.maxEvents??10000,1,100000),...(input.maxStateBytes===undefined?{}:{maxStateBytes:bounded(input.maxStateBytes,65536,67108864)})};
 return freeze({...plan,digest:hash(canonicalJson(plan))});
}

/** Standard Webhooks symmetric v1 and raw HMAC-SHA256 are explicit protocol subsets. */
export function callbackSignature({scheme,secret,eventId,timestamp,body,prefix='sha256='}) {
 if(typeof secret!=='string'||!secret.length||typeof body!=='string')throw new Error('Callback signing input missing');
 if(scheme==='standardwebhooks-v1'){
   if(!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret))throw new Error('Invalid Standard Webhooks key format');
   const key=Buffer.from(secret.slice(6),'base64');if(key.length<24||key.length>64)throw new Error('Invalid Standard Webhooks key length');
   try{return 'v1,'+createHmac('sha256',key).update(`${id(eventId)}.${bounded(timestamp,0,Number.MAX_SAFE_INTEGER)}.${body}`).digest('base64');}finally{key.fill(0);}
 }
 if(scheme==='hmac-sha256')return prefix+createHmac('sha256',secret).update(body).digest('hex');
 throw new Error('Unsupported callback signature scheme');
}

/** Durable at-least-once delivery with explicit replay; ambiguous outcomes remain retryable. */
export class CallbackDispatcher {
 constructor({directory,worldId,contract,resolveSecret,now=Date.now,fetchImpl=fetch}){
   const copy=structuredClone(contract);delete copy.digest;
   if(contract?.kind!=='CallbackPlan'||hash(canonicalJson(copy))!==contract.digest)throw new Error('Callback plan identity mismatch');
   // Revalidate a supplied plan, including bounds, before accepting persisted work.
   const rebuilt=compileCallbackContract({apiVersion:contract.apiVersion,kind:'CallbackContract',metadata:{name:contract.name},destination:contract.destination,method:contract.method,signing:contract.signing,...(contract.auth?{auth:contract.auth}:{}),headers:Object.fromEntries(Object.entries(contract.headers)),retry:contract.retry,timeoutMs:contract.timeoutMs,maxBodyBytes:contract.maxBodyBytes,maxResponseBytes:contract.maxResponseBytes,maxEvents:contract.maxEvents,...(contract.maxStateBytes===undefined?{}:{maxStateBytes:contract.maxStateBytes})},{allowedOrigins:[new URL(contract.destination).origin]});
   if(rebuilt.digest!==contract.digest)throw new Error('Noncanonical callback plan');
   this.contract=freeze(structuredClone(contract));this.worldId=id(worldId);this.now=now;this.resolveSecret=resolveSecret;this.fetch=fetchImpl;this.tail=Promise.resolve();this.closing=false;
   this.store=new DurableWorldStore({directory,worldId,kind:'callbacks',maxBytes:contract.maxStateBytes??8388608,initial:{contractDigest:contract.digest,events:[],receipts:[]}});
   if(this.store.state.contractDigest!==contract.digest){this.store.close();throw new Error('Callback state contract mismatch');}
   for(const event of this.store.state.events){if(hash(event.body)!==event.bodyDigest){this.store.close();throw new Error('Callback payload corruption');}if(event.status==='sending'){event.status='uncertain';event.nextAttemptAt=0;}}
   this.store.save();
 }
 enqueue({id:eventId,body,caseId,claimIds}){
   if(this.closing)throw new Error('Callback dispatcher is closing');id(eventId);id(caseId);
   if(typeof body!=='string'||Buffer.byteLength(body)>this.contract.maxBodyBytes||Buffer.from(body).toString()!==body)throw new Error('Invalid bounded UTF-8 callback payload');
   if(!Array.isArray(claimIds)||!claimIds.length||claimIds.length>100)throw new Error('Callback claim bindings required');claimIds.forEach(id);
   const identity={id:eventId,body,bodyDigest:hash(body),caseId,claimIds:[...new Set(claimIds)].sort()};
   const prior=this.store.state.events.find(e=>e.id===eventId);
   if(prior){if(canonicalJson(identity)!==canonicalJson(Object.fromEntries(Object.keys(identity).map(k=>[k,prior[k]]))))throw new Error('Callback event identity conflict');return structuredClone(prior);}
   if(this.store.state.events.length>=this.contract.maxEvents)throw new Error('Callback event capacity reached');
   const event={...identity,status:'pending',attempts:0,nextAttemptAt:this.now()};this.store.state.events.push(event);this.store.save();return structuredClone(event);
 }
 deliver(eventId,options={}){
   if(this.closing)return Promise.reject(new Error('Callback dispatcher is closing'));
   const next=this.tail.then(()=>this._deliver(eventId,options));this.tail=next.catch(()=>{});return next;
 }
 async _deliver(eventId,{duplicate=false,invalidSignature=false,invalidAuth=false}={}){
   const event=this.store.state.events.find(e=>e.id===eventId);if(!event)throw new Error('Unknown callback event');
   if(event.attempts>=this.contract.retry.maxAttempts)throw new Error('Callback attempt limit reached');
   if(event.status==='delivered'&&!duplicate)throw new Error('Delivered callback requires explicit duplicate replay');
   if(duplicate&&event.status!=='delivered')throw new Error('Duplicate replay requires previously delivered event');
   if(event.nextAttemptAt>this.now())throw new Error('Callback retry is not due');
   const timestamp=Math.floor(this.now()/1000),headers={...this.contract.headers};
   if(this.contract.auth){
     const auth=this.contract.auth,username=await this.resolveSecret?.(auth.usernameRef),password=await this.resolveSecret?.(auth.passwordRef);
     if(typeof username!=='string'||!username.length||username.length>4096||/[:\r\n\0]/.test(username)||typeof password!=='string'||password.length>4096||/[\r\n\0]/.test(password))throw new Error('Invalid or unavailable callback authentication credential');
     const bytes=Buffer.from(`${username}:${password}`,'utf8');
     try{headers.authorization=invalidAuth?'Basic cHJvb2Z3b3JsZC1pbnZhbGlkOg==':'Basic '+bytes.toString('base64');}finally{bytes.fill(0);}
   }else if(invalidAuth)throw new Error('Callback authentication is not configured');
   let signingSecret;
   if(this.contract.signing.scheme!=='none'){
     signingSecret=await this.resolveSecret?.(this.contract.signing.secretRef);const signing=this.contract.signing;
     let signature=callbackSignature({scheme:signing.scheme,secret:signingSecret,eventId:event.id,timestamp,body:event.body,prefix:signing.prefix});
     if(invalidSignature)signature=signature.slice(0,-4)+'AAAA';
     headers[signing.headers.signature]=signature;
     for(const additional of signing.additional??[])headers[additional.header]=(additional.prefix??(additional.scheme==='hmac-sha1'?'sha1=':'sha256='))+createHmac(additional.scheme==='hmac-sha1'?'sha1':'sha256',signingSecret).update(event.body).digest('hex');
     if(signing.headers.id)headers[signing.headers.id]=event.id;
     if(signing.headers.timestamp)headers[signing.headers.timestamp]=String(timestamp);
   }else if(invalidSignature)throw new Error('Unsigned contract cannot corrupt a signature');
   event.status='sending';event.attempts++;this.store.save();
   let status=null,responseDigest=null,responseBytes=0,transportError=null;
   try{
     const response=await this.fetch(this.contract.destination,{method:'POST',headers,body:event.body,redirect:'error',signal:AbortSignal.timeout(this.contract.timeoutMs)});
     status=response.status;const digest=createHash('sha256');
     if(response.body){const reader=response.body.getReader();try{for(;;){const r=await reader.read();if(r.done)break;responseBytes+=r.value.length;if(responseBytes>this.contract.maxResponseBytes)throw new Error('Response bound exceeded');digest.update(r.value);}}finally{await reader.cancel().catch(()=>{});}}
     responseDigest='sha256:'+digest.digest('hex');
   }catch{transportError='Callback transport failed or exceeded declared bounds';}
   const accepted=!transportError&&status>=200&&status<300;
   event.status=accepted?'delivered':event.attempts>=this.contract.retry.maxAttempts?'exhausted':'retryable';
   event.nextAttemptAt=accepted?0:this.now()+(this.contract.retry.delaysMs[Math.min(event.attempts-1,this.contract.retry.delaysMs.length-1)]??0);
   const receipt={worldId:this.worldId,contractDigest:this.contract.digest,eventId:event.id,bodyDigest:event.bodyDigest,caseId:event.caseId,claimIds:event.claimIds,attempt:event.attempts,timestamp,status,responseDigest,responseBytes,accepted,duplicate,invalidSignature,...(this.contract.auth?{invalidAuth}:{}),transportError,nextAttemptAt:event.nextAttemptAt};
   this.store.state.receipts.push(receipt);this.store.save();return structuredClone(receipt);
 }
 inspect(){return structuredClone(this.store.state);}
 async close(){if(this.closing)return this.closePromise;this.closing=true;return this.closePromise=this.tail.then(()=>this.store.close());}
}
