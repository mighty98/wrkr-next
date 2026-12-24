import {privateMode} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs';
import path from 'node:path';
import {atomicWrite,digest} from '@thewrkr/worlds-store/core/persistence';
/** Operator-only diagnostic; never part of portable assurance evidence. */
export function retainPrivateBuildDiagnostic({error,cacheDirectory,revision,buildReceiptFile}) {
      if(error?.code==='SOURCE_MATERIALIZATION_FAILED'&&/^sha256:[a-f0-9]{64}$/.test(error?.details?.failureDigest??'')&&error.privateDiagnostic){
        const directory=path.join(cacheDirectory,'private-build-diagnostics');
        fs.mkdirSync(directory,{recursive:true,mode:0o700});
        const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink()||!privateMode(stat))throw new Error('Private build diagnostic directory must be private and regular',{cause:error});
        const parts=error.privateDiagnostic.failureParts;
        const boundedCode=value=>value===null||typeof value==='string'&&/^[A-Z][A-Z0-9_]{0,127}$/.test(value);
        const failureParts=parts?.cleanupAtBuildReturn==='unconfirmed'&&boundedCode(parts.primaryCode)&&boundedCode(parts.cleanupCode)
          ?{primaryCode:parts.primaryCode,cleanupCode:parts.cleanupCode,cleanupAtBuildReturn:'unconfirmed'}:null;
        const reasons=error.privateDiagnostic.failureReasons,boundedReason=value=>typeof value==='string'?value.slice(0,600):null;
        const failureReasons=reasons&&typeof reasons==='object'?{primary:boundedReason(reasons.primary),cleanup:boundedReason(reasons.cleanup)}:null;
        const record={kind:'PrivateSourceMaterializationFailure',version:1,failureDigest:error.details.failureDigest,revision:revision,buildReceiptFile:buildReceiptFile??null,message:String(error.privateDiagnostic.message??'').slice(0,8192),code:typeof error.privateDiagnostic.code==='string'?error.privateDiagnostic.code.slice(0,128):null,...(failureParts?{failureParts}:{}),...(failureReasons?{failureReasons}:{}),...(error.privateDiagnostic.cause?{cause:error.privateDiagnostic.cause}:{})};
        // One outer failure can have different underlying causes or build receipts.
        // Retain each immutable variant, while identical replays address the same file.
        const variantDigest=digest(record);
        atomicWrite(path.join(directory,`${error.details.failureDigest.slice(7)}-${variantDigest.slice(7)}.json`),record,{maxBytes:131072});
      }
}
