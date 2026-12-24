// A Go service proof with demand reads its native evidence from a separate
// evidence-only image: the demand-reading half of the same selected source
// build as its application image. This record names that image and binds
// exactly which demands produced which evidence for which built binary.
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const exact=(value,keys)=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=message=>{throw Error(`Go compiler evidence image: ${message}`);};
export const goCompilerEvidenceImageKeys=Object.freeze(['kind','version','scope','revision','applicationImage','image','capsuleDigest','sourceReceiptDigest','recipeDigest','demands','buildInputsDigest','buildDigest','compilerFactsDigest','application','instrumentationLabelsDigest']);

/** Shape and joins only. The issuing worker establishes the facts: the
 * evidence image carries the application image's exact instrumentation labels
 * and build-input record, and its compiler facts are the projection's. */
export function validateGoCompilerEvidenceImage(record,{compilerCalls,applicationBuildPremise,evaluationAcquisition,carrierAcquisition}={}){
 if(!exact(record,goCompilerEvidenceImageKeys)||record.kind!=='GoCompilerEvidenceImage'||record.version!==1||record.scope!=='service-build-evidence-image-v1'||typeof record.revision!=='string'||!/^([a-f0-9]{40}|[a-f0-9]{64})$/u.test(record.revision))fail('invalid identity');
 for(const key of ['applicationImage','image','capsuleDigest','sourceReceiptDigest','recipeDigest','buildInputsDigest','buildDigest','compilerFactsDigest','instrumentationLabelsDigest'])if(!hash(record[key]))fail(`invalid ${key}`);
 if(record.image===record.applicationImage)fail('evidence image is the application image');
 const d=record.demands;
 if(!exact(d,['evaluation','carrier','initialization'])||Object.values(d).some(value=>value!==null&&!hash(value))||Object.values(d).every(value=>value===null))fail('evidence image lacks an exact demand');
 const a=record.application;
 if(!exact(a,['path','bytes','digest'])||a.path!=='/worlds-app'||!Number.isSafeInteger(a.bytes)||a.bytes<1||!hash(a.digest))fail('invalid application binary');
 if(compilerCalls!==undefined){
  if(compilerCalls?.revision!==record.revision||compilerCalls.image!==record.applicationImage||compilerCalls.inventoryDigest!==record.compilerFactsDigest||compilerCalls.dependencyInventory?.buildDigest!==record.buildDigest)fail('compiler projection differs');
 }
 if(applicationBuildPremise!==undefined){
  const p=applicationBuildPremise;
  if(p?.image!==record.applicationImage||p.revision!==record.revision||p.application?.path!==a.path||p.application.bytes!==a.bytes||p.application.digest!==a.digest||p.originalBuild?.buildDigest!==record.buildDigest||p.originalBuild.compilerFactsDigest!==record.compilerFactsDigest)fail('application build premise differs');
 }
 // A demand present here has its acquisition receipt beside it, and only then.
 if((evaluationAcquisition===undefined)!==(d.evaluation===null)||evaluationAcquisition!==undefined&&evaluationAcquisition?.digest!==d.evaluation)fail('evaluation demand differs');
 if((carrierAcquisition===undefined)!==(d.carrier===null)||carrierAcquisition!==undefined&&carrierAcquisition?.digest!==d.carrier)fail('carrier demand differs');
 return record;
}

/** The image whose native artifacts a retained baseline was read from. */
export function goCompilerEvidenceReadImage(evidence){
 if(evidence?.kind==='GoNativeEvaluationObservation')return evidence.image;
 const calls=evidence?.compilerCalls;
 if(evidence?.compilerEvidenceImage===undefined)return calls?.image;
 return validateGoCompilerEvidenceImage(evidence.compilerEvidenceImage,{compilerCalls:calls,applicationBuildPremise:evidence.applicationBuildPremise,evaluationAcquisition:evidence.evaluationAcquisition,carrierAcquisition:evidence.carrierAcquisition}).image;
}
