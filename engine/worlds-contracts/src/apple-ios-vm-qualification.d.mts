import type { AppleIosVmIdentity } from './apple-ios-vm.mjs';
export interface AppleIosVmQualificationEnvelope { receipt: {kind:'AppleIosVmQualification';version:1;vmIdentity:AppleIosVmIdentity;observerDigest:string;distributionDigest:string;observerImageId:string;evidenceDigest:string;issuedAt:string;expiresAt:string;observations:{cleanupVerified:true;guestBoot:true;guestControlIsolated:true;hostFramebuffer:true;inputDelivered:true;simulatorBoot:true}};signature:string; }
export function validAppleIosVmQualification(value:unknown):value is AppleIosVmQualificationEnvelope;
export function appleIosVmQualificationBinds(value:unknown,binding:{vmIdentity:unknown;observerImageId:unknown;admittedAt:string;executionDeadline:string}):boolean;
