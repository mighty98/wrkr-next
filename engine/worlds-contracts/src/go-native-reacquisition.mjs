import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {validateCompilerEvidenceIdentity} from './compiler-evidence-supplement.mjs';

export const goNativeReacquisitionLimits=Object.freeze({maxReceiptBytes:16384,maxRawArtifactBytes:8388608});
const exact=(v,ks)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const fail=message=>{throw Error(`Go native reacquisition: ${message}`);};
const sha=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const names=['compilerFactsDigest','dependencyInventoryDigest','repositoryInventoryDigest'];
const commitmentKeys=['rule','compilerDigest','dependencyDigest','repositoryDigest'];
function authority(v){if(!exact(v,commitmentKeys)||v.rule!=='go-cdr-carrier-reacquisition-v1'||commitmentKeys.slice(1).some(k=>!hash(v[k])))fail('mandatory authority');}
function application(v,imageFields){
 if(!exact(v,['path','bytes','digest','executionConfigDigest','observationArtifactsDigest','binding',...imageFields])||typeof v.path!=='string'||!v.path.startsWith('/')||Buffer.byteLength(v.path)>4096||v.path.split('/').includes('..')||/[\x00\r\n\\]/u.test(v.path)||!Number.isSafeInteger(v.bytes)||v.bytes<1||v.binding!=='exact-protected-image-artifact-v1'||['digest','executionConfigDigest','observationArtifactsDigest',...imageFields].some(k=>!hash(v[k])))fail('protected application observation');
}
/** Shape validation is not signature, membership, source or image admission. */
export function validateGoNativeReacquisitionReceipt(value){
 if(!exact(value,['kind','version','observationKind','baseline','acquisition','application','mandatoryAuthority'])||value.kind!=='GoNativeReacquisitionReceipt'||value.version!==1||value.observationKind!=='static-native-reacquisition'||Buffer.byteLength(canonicalAssuranceJson(value))>goNativeReacquisitionLimits.maxReceiptBytes)fail('receipt shape or size');
 if(!exact(value.baseline,['evidenceDigest','compilerProjectionDigest','nativeIdentityDigest'])||Object.values(value.baseline).some(v=>!hash(v)))fail('baseline identity');
 if(!exact(value.acquisition,['nativeIdentity','carrierDemandDigest'])||!hash(value.acquisition.carrierDemandDigest))fail('current acquisition');
 const identity=validateCompilerEvidenceIdentity(value.acquisition.nativeIdentity);if(identity.version!==2)fail('image-bound native identity required');
 application(value.application,['previousImage','currentImage']);if(value.application.currentImage!==identity.acquisition.image)fail('current image');authority(value.mandatoryAuthority);return value;
}
function parseRaw(value){
 if(typeof value!=='string'&&!Buffer.isBuffer(value))fail('raw artifact required');
 const raw=Buffer.isBuffer(value)?value:Buffer.from(value);if(!raw.length||raw.length>goNativeReacquisitionLimits.maxRawArtifactBytes)fail('raw artifact bound');
 const text=raw.toString('utf8');if(!Buffer.from(text).equals(raw))fail('raw artifact UTF-8');const parsed=JSON.parse(text);if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))fail('raw artifact object');return {raw,value:parsed,digest:sha(raw)};
}
/** Call only after native artifact admission. Keep every unlisted field,
 * including omission audits and argument-copy witnesses, in the commitment. */
export function deriveGoNativeMandatoryAuthority({compilerRaw,dependencyRaw,repositoryRaw}){
 const c=parseRaw(compilerRaw),d=parseRaw(dependencyRaw),r=parseRaw(repositoryRaw);
 if(c.value.kind!=='GoCompilerSourceFacts'||c.value.version!==4||d.value.kind!=='GoDependencyInventory'||d.value.version!==1||d.value.effects?.version!==3||r.value.kind!=='GoRepositoryEffects'||r.value.version!==1)fail('native versions');
 if(d.value.effects.compilerFactsDigest!==c.digest||r.value.compilerFactsDigest!==c.digest||r.value.dependencyInventoryDigest!==d.digest)fail('raw C/D/R lineage');
 const demandDigests={compiler:c.value.carrierDemand?.digest??null,dependency:d.value.effects.carrierDemand?.digest??null,repository:r.value.carrierDemand?.digest??null};
 for(const digest of Object.values(demandDigests))if(digest!==null&&!hash(digest))fail('native demand digest');
 for(const value of [c.value,d.value.effects,r.value])for(const field of ['carrierDemand','carrierFlow','evaluationProvenance'])delete value[field];
 delete d.value.effects.compilerFactsDigest;delete r.value.compilerFactsDigest;delete r.value.dependencyInventoryDigest;
 return {mandatoryAuthority:{rule:'go-cdr-carrier-reacquisition-v1',compilerDigest:assuranceDigest(c.value),dependencyDigest:assuranceDigest(d.value),repositoryDigest:assuranceDigest(r.value)},rawDigests:{compilerFactsDigest:c.digest,dependencyInventoryDigest:d.digest,repositoryInventoryDigest:r.digest},demandDigests};
}
function identityBasis(identity){const value=structuredClone(validateCompilerEvidenceIdentity(identity));if(value.version!==2)fail('image-bound native identity required');for(const field of names){delete value[field];delete value.acquisition[field];}delete value.acquisition.image;return value;}
/** Pure comparison over independently authenticated identities, admitted raw
 * artifacts and trusted protected-image reads. This does NOT authenticate any
 * caller object, authorize digest fetches, or create a runtime observation. */
export function validateGoNativeReacquisitionJoin(receipt,context){
 validateGoNativeReacquisitionReceipt(receipt);
 const {baseline,currentIdentity,carrierDemandDigest,previousAuthority,currentAuthority,previousApplication,currentApplication}=context;
 if(!exact(baseline,['evidenceDigest','compilerProjectionDigest','nativeIdentity'])||!hash(baseline.evidenceDigest)||!hash(baseline.compilerProjectionDigest))fail('authenticated baseline context');
 if(!same(receipt.baseline,{evidenceDigest:baseline.evidenceDigest,compilerProjectionDigest:baseline.compilerProjectionDigest,nativeIdentityDigest:assuranceDigest(baseline.nativeIdentity)})||!same(receipt.acquisition.nativeIdentity,currentIdentity)||receipt.acquisition.carrierDemandDigest!==carrierDemandDigest)fail('receipt scope');
 if(!same(identityBasis(baseline.nativeIdentity),identityBasis(currentIdentity)))fail('native source/build/policy basis changed');
 for(const [derived,identity]of [[previousAuthority,baseline.nativeIdentity],[currentAuthority,currentIdentity]]){
  if(!exact(derived,['mandatoryAuthority','rawDigests','demandDigests'])||!exact(derived.rawDigests,names)||!exact(derived.demandDigests,['compiler','dependency','repository']))fail('derived artifact commitments');authority(derived.mandatoryAuthority);
  if(names.some(name=>derived.rawDigests[name]!==identity[name]))fail('commitments belong to different raw acquisition');
 }
 if(Object.values(currentAuthority.demandDigests).some(value=>value!==carrierDemandDigest))fail('current native request binding');
 if(!same(previousAuthority.mandatoryAuthority,currentAuthority.mandatoryAuthority)||!same(receipt.mandatoryAuthority,currentAuthority.mandatoryAuthority))fail('mandatory authority changed');
 application(previousApplication,['image']);application(currentApplication,['image']);
 if(previousApplication.image!==baseline.nativeIdentity.acquisition.image||currentApplication.image!==currentIdentity.acquisition.image)fail('protected image identity');
 const {image:previousImage,...previous}=previousApplication,{image:currentImage,...current}=currentApplication;
 if(!same(previous,current)||!same(receipt.application,{...current,previousImage,currentImage}))fail('application, configuration or observation tools changed');
 return receipt;
}
