import {assuranceDigest} from '@thewrkr/worlds';
import {goCompilerSourceFileIdentityKey} from '@thewrkr/worlds/go-compiler-source-file';
import {createGoDependencySourceResolver,type GoDependencySourceBatch,type GoDependencySourceRequest} from '../evidence/go-dependency-source.js';
import {verifyGoNativeCompilerEvidence} from '../evidence/go-native-compiler-authority.js';
/** This selects possible delivery envelopes only; callers must still load them
 * through the source-granted native store and verify every source batch. */
export function selectGoSourceEvidence(inputs:readonly {baselineEvidence:unknown;sourceSupplements?:readonly GoDependencySourceBatch[]}[],requests:readonly GoDependencySourceRequest[]):Set<string>{
 const keys=new Set(requests.map(goCompilerSourceFileIdentityKey));
 return new Set(inputs.filter(input=>input.sourceSupplements?.some(batch=>batch.sourceFiles?.some(({value})=>keys.has(goCompilerSourceFileIdentityKey(value))))).map(input=>assuranceDigest(input.baselineEvidence)));
}
/** Candidates must come from nativeEvidence(scope, sourceAccessRef), not an
 * unscoped supplement inventory. Only exact bytes cross baseline identities. */
export function createSourceGrantedGoSourceUnion(candidates:readonly {evidence:unknown;evidenceDigest:string}[],inputs:readonly {baselineEvidence:unknown;sourceSupplements?:readonly GoDependencySourceBatch[]}[],revision:string){
 const byDigest=new Map(inputs.map(input=>[assuranceDigest(input.baselineEvidence),input]));let cachedDigest:string|undefined,cached:ReturnType<typeof createGoDependencySourceResolver>|undefined;
 return (request:GoDependencySourceRequest)=>{for(const candidate of candidates){const input=byDigest.get(candidate.evidenceDigest);if(!input?.sourceSupplements?.some(batch=>batch.sourceFiles?.some(({value})=>value.package===request.package&&value.packageSourceDigest===request.packageSourceDigest&&value.path===request.path&&value.fileDigest===request.fileDigest)))continue;
 if(cachedDigest!==candidate.evidenceDigest){if(assuranceDigest(candidate.evidence)!==candidate.evidenceDigest)throw Error('Source union candidate digest differs.');cached=createGoDependencySourceResolver(candidate.evidence,verifyGoNativeCompilerEvidence(candidate.evidence,{revision,traceIds:[]}).facts,input.sourceSupplements);cachedDigest=candidate.evidenceDigest;}
 const bytes=cached!.dependencySource(request);if(bytes)return bytes;}return undefined;};
}
