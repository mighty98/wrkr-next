import { validAppleIosVmIdentity } from './apple-ios-vm.mjs';
import { assuranceDigest } from '@thewrkr/worlds-contracts/assurance-json';
const keys=(v,s)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===s;
const sha=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
export function validAppleIosVmQualification(envelope) {
  if(!keys(envelope,'receipt,signature')||typeof envelope.signature!=='string'||!/^[A-Za-z0-9_-]{86}$/u.test(envelope.signature))return false;
  const r=envelope.receipt;
  return keys(r,'distributionDigest,evidenceDigest,expiresAt,issuedAt,kind,observations,observerDigest,observerImageId,version,vmIdentity')
    &&r.kind==='AppleIosVmQualification'&&r.version===1&&validAppleIosVmIdentity(r.vmIdentity)
    &&typeof r.observerImageId==='string'&&/^ami-[a-f0-9]{8,17}$/u.test(r.observerImageId)
    &&[r.observerDigest,r.distributionDigest,r.evidenceDigest].every(sha)
    &&typeof r.issuedAt==='string'&&Number.isFinite(Date.parse(r.issuedAt))
    &&typeof r.expiresAt==='string'&&Date.parse(r.expiresAt)>Date.parse(r.issuedAt)
    &&keys(r.observations,'cleanupVerified,guestBoot,guestControlIsolated,hostFramebuffer,inputDelivered,simulatorBoot')
    &&Object.values(r.observations).every(v=>v===true);
}
export function appleIosVmQualificationBinds(envelope, {vmIdentity,observerImageId,admittedAt,executionDeadline}) {
  if(!validAppleIosVmQualification(envelope))return false;
  const r=envelope.receipt,admitted=Date.parse(admittedAt),deadline=Date.parse(executionDeadline);
  return Number.isFinite(admitted)&&Number.isFinite(deadline)&&deadline>admitted
    &&Date.parse(r.issuedAt)<=admitted&&Date.parse(r.expiresAt)>=deadline
    &&r.observerImageId===observerImageId&&assuranceDigest(r.vmIdentity)===assuranceDigest(vmIdentity);
}
