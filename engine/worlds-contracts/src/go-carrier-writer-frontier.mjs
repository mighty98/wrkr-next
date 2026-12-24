import {createHash} from 'node:crypto';
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const digest=value=>'sha256:'+createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const orderedNames=value=>Array.isArray(value)&&value.every((name,i)=>typeof name==='string'&&name.length>0&&!/[\0\r\n]/u.test(name)&&(i===0||compare(value[i-1],name)<0));
const names=value=>Array.isArray(value)&&value.length>0&&value.every((name,i)=>typeof name==='string'&&name.length>0&&!/[\0\r\n]/u.test(name)&&(i===0||compare(value[i-1],name)<0));
const fail=()=>{throw Error('Invalid source-bound carrier writer search frontier');};
/** A missing native analysis remains a search obligation. This receipt neither
 * identifies a write nor certifies that the candidate search is exhaustive. */
export function validateGoCarrierWriterFrontier(value){
 const keys=['kind','version','nativeCompilerDigest','policyDigest','capabilityVersion','missingOwnerCount','missingOwnersDigest','activeVariables','candidateOwners','complete'];
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k))||value.kind!=='GoCarrierWriterSearchFrontier'||value.version!==1||value.complete!==false||!hash(value.nativeCompilerDigest)||!hash(value.policyDigest)||![1,2,3,4,5,6,7,8].includes(value.capabilityVersion)||!Number.isSafeInteger(value.missingOwnerCount)||value.missingOwnerCount<0||!hash(value.missingOwnersDigest)||!names(value.activeVariables)||!orderedNames(value.candidateOwners)||value.missingOwnerCount===0&&value.candidateOwners.length===0||value.missingOwnerCount===0&&value.missingOwnersDigest!==digest([]))fail();
 return value;
}
export function createGoCarrierWriterSearchFrontier({missingOwners,candidateOwners=[],activeVariables,nativeCompilerDigest,policyDigest,capabilityVersion}){
 const owners=[...new Set(missingOwners)].sort(compare),variables=[...new Set(activeVariables)].sort(compare),candidates=[...new Set(candidateOwners)].sort(compare);
 if((!owners.length&&!candidates.length)||!variables.length)return undefined;
 if(!orderedNames(owners))fail();
 return validateGoCarrierWriterFrontier({kind:'GoCarrierWriterSearchFrontier',version:1,nativeCompilerDigest,policyDigest,capabilityVersion,missingOwnerCount:owners.length,missingOwnersDigest:digest(owners),activeVariables:variables,candidateOwners:candidates,complete:false});
}
