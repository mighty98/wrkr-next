import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import {readAdapterEvidence} from '@thewrkr/worlds/adapter-evidence';
import type {BuildMembershipDescriptor,BuildMembershipReadContext} from '../service/retained-build-membership-store.js';
/** The read capability must originate in authenticated retained-node admission. */
export async function readRetainedBuildObservation(descriptor:BuildMembershipDescriptor,context:BuildMembershipReadContext,expectedAdapterId="repository-runtime"):Promise<Record<string,unknown>> {
 const fail=():never=>{throw Error('Build observation differs from retained source-granted node.');};
 if(!descriptor||descriptor.adapterId!==expectedAdapterId||!/^sha256:[a-f0-9]{64}$/u.test(descriptor.nodeReceiptDigest)||descriptor.scope.tenantId!==context.tenantId||descriptor.scope.repositoryId!==context.repositoryId||descriptor.scope.sourceAccessRef!==context.sourceAccessRef)fail();
 const node=await context.read(descriptor.nodeReceiptDigest,context.signal) as {status?:string;source?:{repositoryId?:string;revision?:string};adapterEvidenceStored?:boolean;adapterEvidenceDigest?:string;adapterEvidenceTransport?:unknown;adapterRetention?:unknown};
 const ref=descriptor.adapterReference,stable=canonicalAssuranceJson;
 if(assuranceDigest(node)!==descriptor.nodeReceiptDigest||node.status!=='passed'||node.source?.repositoryId!==context.repositoryId||node.source.revision!==context.revision||node.adapterEvidenceStored!==true||ref.adapterEvidenceStored!==true||node.adapterEvidenceDigest!==ref.adapterEvidenceDigest||stable(node.adapterEvidenceTransport??null)!==stable(ref.adapterEvidenceTransport??null)||stable(node.adapterRetention)!==stable({adapterId:descriptor.adapterId,scope:descriptor.scope}))fail();
 const value=await readAdapterEvidence(ref,{read:context.read,signal:context.signal});
 if(!value||typeof value!=='object'||Array.isArray(value)||assuranceDigest(value)!==ref.adapterEvidenceDigest)fail();
 return value as Record<string,unknown>;
}
