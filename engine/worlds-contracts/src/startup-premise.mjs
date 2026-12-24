import {assuranceDigest} from './assurance-json.mjs';
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);
export const startupPremiseLimitations=Object.freeze(['external-state-unbound','native-startup-effects-unmodeled','process-environment-mutation-unobserved','session-only-commitment-not-reusable']);
export const persistentStartupPremiseLimitations=Object.freeze(['container-context-reuse-requires-independent-join','external-state-unbound','native-startup-effects-unmodeled','process-environment-mutation-unobserved']);
/** Verifies a sealed observation's shape and bindings, not the hidden configuration or startup effects. */
export function verifyStartupPremise(value,expected){
 const fail=()=>{throw Error('Invalid observed startup premise');};
 if(!exact(value,['kind','version','scope','sessionId','containerId','image','revision','capsuleDigest','configuration','checks','nativeEffectsComplete','limitations','digest',...(value?.version===3?['readyObservation']:[])])||value.kind!=='WorldsStartupPremiseReceipt'||![1,2,3].includes(value.version)||value.scope!=='created-container-configuration-v1'||!uuid(value.sessionId)||!/^[a-f0-9]{64}$/u.test(value.containerId)||!hash(value.image)||!/^[a-f0-9]{40,64}$/u.test(value.revision)||!hash(value.capsuleDigest)||!hash(value.digest))fail();
 const {digest,...body}=value;if(assuranceDigest(body)!==digest)fail();
 const c=value.configuration;
 const persistent=value.version===2||value.version===3&&c?.scope==='source-authority';
 if(!persistent){if(!exact(c,['algorithm','scope','keyId','commitment'])||c.scope!=='session-only'||!uuid(c.keyId))fail();}
 else if(!exact(c,['algorithm','scope','keyRef','scopeDigest','commitment','contextScope','contextCommitment','separatelyBound'])||c.scope!=='source-authority'||typeof c.keyRef!=='string'||!/^pwsecret:v1:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(c.keyRef)||!hash(c.scopeDigest)||c.contextScope!=='image-entry-environment-v1'||!/^[a-f0-9]{64}$/u.test(c.contextCommitment)||JSON.stringify(c.separatelyBound)!=='["hostConfig","mounts"]')fail();
 if(c.algorithm!=='hmac-sha256'||!/^[a-f0-9]{64}$/u.test(c.commitment)||!exact(value.checks,['sameCreatedConfigurationBeforeStart','sameConfigurationAfterReady'])||value.checks.sameCreatedConfigurationBeforeStart!==true||typeof value.checks.sameConfigurationAfterReady!=='boolean'||value.nativeEffectsComplete!==false||JSON.stringify(value.limitations)!==JSON.stringify(persistent?persistentStartupPremiseLimitations:startupPremiseLimitations))fail();
 if(value.version===3){const r=value.readyObservation;if(value.checks.sameConfigurationAfterReady){if(!exact(r,['configurationCommitment','transition'])||!/^[a-f0-9]{64}$/u.test(r.configurationCommitment)||!['exact','docker-oom-kill-default-v1'].includes(r.transition)||(r.transition==='exact')!==(r.configurationCommitment===c.commitment))fail();}else if(r!==null)fail();}
 if(expected){for(const key of ['sessionId','containerId','image','revision','capsuleDigest'])if(expected[key]!==undefined&&value[key]!==expected[key])fail();}
 if(Buffer.byteLength(JSON.stringify(value))>4096)fail();
 return Object.freeze(value);
}

/** Callers must authenticate both session receipts first. A matching entry/env
 * context alone never erases separately committed host/mount prerequisites. */
export function compareStartupPremiseContexts(previous,current){
 verifyStartupPremise(previous);verifyStartupPremise(current);
 if(![2,3].includes(previous.version)||![2,3].includes(current.version)||previous.configuration.scope!=='source-authority'||current.configuration.scope!=='source-authority'||!previous.checks.sameConfigurationAfterReady||!current.checks.sameConfigurationAfterReady||['image','revision','capsuleDigest'].some(key=>previous[key]!==current[key])||['keyRef','scopeDigest'].some(key=>previous.configuration[key]!==current.configuration[key]))throw Error('Startup premises lack a shared retained authority');
 return Object.freeze({imageEntryEnvironmentEquivalent:previous.configuration.contextCommitment===current.configuration.contextCommitment,configurationEquivalent:previous.configuration.commitment===current.configuration.commitment&&(previous.readyObservation?.configurationCommitment??previous.configuration.commitment)===(current.readyObservation?.configurationCommitment??current.configuration.commitment),nativeEffectsComplete:false});
}
