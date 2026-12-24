import {assuranceDigest as digest} from '@thewrkr/worlds-contracts/assurance-json';
import {validateGoNativeEvaluationObservation,validateGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {GoEvidenceSelectionStore,retainEvidenceSelection} from '@thewrkr/worlds-worker/go/go-initialization-selection-store';

const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const fail=()=>{throw Error('Native evaluation selection lacks authenticated source identity');};
const compare=(a,b)=>Buffer.compare(Buffer.from(a.unitKey),Buffer.from(b.unitKey));
function validateUnits(units){
  if(!Array.isArray(units)||units.length>4096)fail();
  const seen=new Set();
  for(const unit of units){
    if(!unit||Object.keys(unit).length!==2||!['actual','summary'].includes(unit.family)||!hash(unit.unitKey)||seen.has(unit.unitKey))fail();
    seen.add(unit.unitKey);
  }
  return units;
}
export function nativeEvaluationSelectionMetadata(evidence,source){
  const e=validateGoNativeEvaluationObservation(evidence),request=e.evaluationAcquisition.request;
  if(e.source!==source.revision)fail();
  const scope={tenantId:source.tenantId,repositoryId:source.repositoryId,sourceAccessRef:source.sourceAccessRef,...(source.grantGeneration===undefined?{}:{grantGeneration:source.grantGeneration}),sourcePath:e.sourcePath};
  if(![source.tenantId,source.repositoryId,source.sourceAccessRef,e.sourcePath].every(value=>typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=4096&&!/[\0\r\n]/u.test(value))||source.grantGeneration!==undefined&&(!Number.isSafeInteger(source.grantGeneration)||source.grantGeneration<1))fail();
  const identity={revision:e.source,image:e.image,compilerFactsDigest:validateGoNativeCompilerAuthority(e.compilerAuthority).inventoryDigest,buildDigest:request.buildDigest,sourceInventoryDigest:request.sourceInventoryDigest,policyDigest:request.policyDigest};
  // These describe requested work, including explicit unavailable outcomes.
  // They never represent successful semantic coverage.
  const units=validateUnits(['actual','summary'].flatMap(family=>request[family==='actual'?'actuals':'summaries'].map(descriptor=>({family,unitKey:digest({family,descriptor})})))).sort(compare);
  return {kind:'GoNativeEvaluationSelection',version:1,scope,identity,units};
}
export function nativeEvaluationSelectionStore(directory){
  return new GoEvidenceSelectionStore(directory,{file:'go-native-evaluation-selection.sqlite',lineageKind:'GoNativeEvaluationSelectionLineage',validateUnits});
}
export async function retainNativeEvaluationSelection({source,evidenceRetained,signal}){
  return retainEvidenceSelection({evidenceRetained,signal,prepareSelection:evidence=>{
    const derive=value=>nativeEvaluationSelectionMetadata(value,source),selection=derive(evidence);
    return {scope:selection.scope,selection,derive,store:nativeEvaluationSelectionStore(source.cacheDirectory)};
  }});
}
