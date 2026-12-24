import {assuranceDigest} from './assurance-json.mjs';
import {repositoryBrowserOrigin} from './repository-browser-proof.mjs';
const fail=()=>{throw Error('Browser actor receipt differs from its approved session and request authority');};
export function verifyBrowserActorReceipt(input,receipt,identity={}){
 const actor=receipt.actor,profile=input.actorProfile,origin=repositoryBrowserOrigin(input);
 if(receipt.origin!==origin)fail();
 const transitions=receipt.sessionTransitions??(profile==null&&!input.actions.some(action=>['clear-session','restore-session'].includes(action.action))?[]:null);if(!Array.isArray(transitions))fail();
 if(profile==null){if(actor!=null)fail();}
 else {
  if(!actor||actor.actorId!==profile.actorId||actor.stateDigest!==profile.stateDigest||actor.origin!==origin||assuranceDigest(actor.environment)!==assuranceDigest(input.environment)||actor.requestId!==identity.requestId||actor.nodeId!==identity.nodeId||actor.intentDigest!==identity.intentDigest||!Number.isSafeInteger(actor.grantGeneration)||actor.grantGeneration<1||typeof actor.sourceAccessRef!=='string'||!actor.sourceAccessRef||!(/^[a-f0-9-]{36}$/u.test(actor.hostBoot??''))||!Number.isSafeInteger(actor.expiresAt)||actor.expiresAt!==Date.parse(identity.executionDeadline)||actor.hostBoot!==identity.hostBoot||!Number.isSafeInteger(actor.consumedAt)||actor.consumedAt>=actor.expiresAt)fail();
  if(identity.sourceAuthority&&(actor.sourceAccessRef!==identity.sourceAuthority.sourceAccessRef||actor.grantGeneration!==identity.sourceAuthority.grantGeneration))fail();
 }
 const expected=input.actions.flatMap((action,index)=>action.action==='clear-session'?[{stepIndex:index,action:'clear',stateDigest:null}]:action.action==='restore-session'?[{stepIndex:index,action:'restore',stateDigest:profile?.stateDigest}]:[]);
 if(assuranceDigest(expected)!==assuranceDigest(transitions))fail();
 return receipt;
}
