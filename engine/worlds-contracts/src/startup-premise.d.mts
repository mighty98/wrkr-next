export interface StartupPremiseReceipt {
 kind:'WorldsStartupPremiseReceipt';version:1|2|3;scope:'created-container-configuration-v1';
 sessionId:string;containerId:string;image:string;revision:string;capsuleDigest:string;
 configuration:{algorithm:'hmac-sha256';scope:'session-only';keyId:string;commitment:string}|{algorithm:'hmac-sha256';scope:'source-authority';keyRef:string;scopeDigest:string;commitment:string;contextScope:'image-entry-environment-v1';contextCommitment:string;separatelyBound:['hostConfig','mounts']};
 checks:{sameCreatedConfigurationBeforeStart:true;sameConfigurationAfterReady:boolean};
 readyObservation?:null|{configurationCommitment:string;transition:'exact'|'docker-oom-kill-default-v1'};
 nativeEffectsComplete:false;limitations:readonly string[];digest:string;
}
export const startupPremiseLimitations:readonly string[];
export const persistentStartupPremiseLimitations:readonly string[];
/** Shape/binding validation only; not authentication or hidden-value verification. */
export function verifyStartupPremise(value:unknown,expected?:Partial<Pick<StartupPremiseReceipt,'sessionId'|'containerId'|'image'|'revision'|'capsuleDigest'>>):Readonly<StartupPremiseReceipt>;
/** Requires previously authenticated receipts; separate runtime effects remain open. */
export function compareStartupPremiseContexts(previous:unknown,current:unknown):Readonly<{imageEntryEnvironmentEquivalent:boolean;configurationEquivalent:boolean;nativeEffectsComplete:false}>;
