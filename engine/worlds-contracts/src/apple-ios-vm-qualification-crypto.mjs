import {createPublicKey,verify} from 'node:crypto';
import {canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {validAppleIosVmQualification} from './apple-ios-vm-qualification.mjs';
export function verifyAppleIosVmQualification(envelope, publicKey) {
  try {
    if(!validAppleIosVmQualification(envelope)||typeof publicKey!=='string'||!publicKey||publicKey.length>4096)return false;
    const key=createPublicKey(publicKey),signature=Buffer.from(envelope.signature,'base64url');
    return key.asymmetricKeyType==='ed25519'&&signature.toString('base64url')===envelope.signature
      &&verify(null,Buffer.from(canonicalAssuranceJson(envelope.receipt)),key,signature);
  }catch{return false;}
}
