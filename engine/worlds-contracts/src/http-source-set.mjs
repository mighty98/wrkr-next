import {assuranceDigest} from './assurance-json.mjs';
const identity=/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u;
const revision=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const record=value=>Boolean(value&&typeof value==='object'&&!Array.isArray(value));
const keys=(value,names)=>record(value)&&Object.keys(value).sort().join(',')===names.split(',').sort().join(',');
/** A reviewed live HTTP dependency. It is not a source grant, causal proof, or stand-in. */
export function validateHttpSourceSet(value,consumer){
 if(!keys(value,'kind,version,producer,binding')||value.kind!=='WorldsHttpSourceSet'||value.version!==1
   ||!keys(value.producer,'repositoryId,revision,sourceAccessRef,grantGeneration,sourcePath,port,scenarioId,analysisUnits,bookDigest,impactDigest,approvalDigest,origin')
   ||!keys(value.producer.origin,'sourceAccessRef,grantGeneration')
   ||!keys(value.binding,'environment'))throw Error('Invalid two-repository HTTP source set');
 const p=value.producer;
 if(typeof p.origin.sourceAccessRef!=='string'||!identity.test(p.origin.sourceAccessRef)||!Number.isSafeInteger(p.origin.grantGeneration)||p.origin.grantGeneration<1)throw Error('Invalid producer original source authority');
 if(typeof p.repositoryId!=='string'||!identity.test(p.repositoryId)||typeof p.sourceAccessRef!=='string'||!identity.test(p.sourceAccessRef)||typeof p.revision!=='string'||!revision.test(p.revision)
   ||!Number.isSafeInteger(p.analysisUnits)||p.analysisUnits<1
   ||typeof p.scenarioId!=='string'||!identity.test(p.scenarioId)
   ||[p.bookDigest,p.impactDigest,p.approvalDigest].some(value=>typeof value!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(value))
   ||!Number.isSafeInteger(p.grantGeneration)||p.grantGeneration<1
   ||typeof p.sourcePath!=='string'||!p.sourcePath||p.sourcePath.length>1024||p.sourcePath.startsWith('/')||p.sourcePath.includes('\\')||/[\u0000-\u001f\u007f]/u.test(p.sourcePath)||p.sourcePath.split('/').some(part=>!part||part==='.'||part==='..'||part==='.git')
   ||!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(p.sourcePath)
   ||!Number.isSafeInteger(p.port)||p.port<1||p.port>65535
   ||typeof value.binding.environment!=='string'||!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(value.binding.environment))throw Error('Invalid live HTTP dependency coordinate or binding');
 if(consumer&&(typeof consumer.repositoryId!=='string'||!identity.test(consumer.repositoryId)||typeof consumer.tenantId!=='string'||!identity.test(consumer.tenantId)||typeof consumer.revision!=='string'||!revision.test(consumer.revision)||p.repositoryId===consumer.repositoryId))throw Error('HTTP source set requires two distinct repositories under one tenant');
 return structuredClone(value);
}
/** Extract only the one explicitly reviewed source set from an ordinary proof intent. */
export function requestHttpSourceSet(request){
 const nodes=request?.proofIntent?.nodes;
 if(!Array.isArray(nodes))return null;
 const selected=nodes.filter(node=>node?.input?.httpSourceSet!==undefined);
 if(!selected.length)return null;
 if(selected.length!==1||selected[0].driverId!=='http-service'||selected[0].role!=='trigger')throw Error('A source-set proof requires one HTTP trigger');
 return validateHttpSourceSet(selected[0].input.httpSourceSet,request);
}
export function httpSourceSetScopes(request){
 const set=requestHttpSourceSet(request);
 return [{tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,...request.sourceAuthority},...(set?[{tenantId:request.tenantId,repositoryId:set.producer.repositoryId,revision:set.producer.revision,sourceAccessRef:set.producer.sourceAccessRef,grantGeneration:set.producer.grantGeneration}]:[])];
}
export function httpSourceSetDigest(value,consumer){return assuranceDigest({consumer:{tenantId:consumer.tenantId,repositoryId:consumer.repositoryId,revision:consumer.revision,sourceAccessRef:consumer.sourceAccessRef,grantGeneration:consumer.grantGeneration},plan:validateHttpSourceSet(value,consumer)});}
