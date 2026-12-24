import {contentDigest} from '@thewrkr/worlds-core/state/state';
import {verifyProviderPlan} from '@thewrkr/worlds-contracts/provider-contract';
const sha=/^sha256:[a-f0-9]{64}$/;
/** Bind a reported unknown request to an owned provider report, never to a bare caller digest. */
function verifyReport({report,contract,worldId,serviceId}) {
 verifyProviderPlan(contract);
 const pending=[{value:report,depth:0}],seen=new Set();let nodes=0,bytes=0;
 while(pending.length){const {value,depth}=pending.pop();if(++nodes>100000||depth>48)throw new Error('Provider observation structure exceeds bound');
  if(typeof value==='string'){bytes+=Buffer.byteLength(value);}
  else if(value!==null&&typeof value==='object'){
   if(seen.has(value)||Object.getOwnPropertySymbols(value).length||Object.getPrototypeOf(value)!==(Array.isArray(value)?Array.prototype:Object.prototype))throw new Error('Provider observations require plain JSON');seen.add(value);
   const descriptors=Object.getOwnPropertyDescriptors(value);
   if(Array.isArray(value)&&Object.keys(descriptors).length!==value.length+1)throw new Error('Provider observations require dense arrays');
   for(const [key,d] of Object.entries(descriptors)){if(Array.isArray(value)&&key==='length')continue;if(!d.enumerable||!Object.hasOwn(d,'value'))throw new Error('Provider observations require JSON fields');bytes+=Buffer.byteLength(key);pending.push({value:d.value,depth:depth+1});}
  }else if(value!==null&&typeof value!=='boolean'&&!(typeof value==='number'&&Number.isFinite(value)))throw new Error('Provider observations require JSON values');
  if(bytes>1048576)throw new Error('Provider observation report exceeds bound');
 }
 const value=report;
 if(Buffer.byteLength(JSON.stringify(value))>1048576)throw new Error('Provider observation report exceeds bound');
 if(value.worldId!==worldId||value.contractDigest!==contract.digest||!contract.providers.some(p=>p.id===serviceId))throw new Error('Provider observation scope mismatch');
 const {coverage,observations}=value;
 if(!Array.isArray(observations)||observations.length>contract.maxObservations||coverage?.worldId!==worldId||coverage?.contractDigest!==contract.digest||coverage?.observationDigest!==contentDigest(observations))throw new Error('Provider observation integrity mismatch');
 return {coverage,observations};
}
export function verifyMissingServiceObservation({report,contract,worldId,serviceId,requestDigest}) {
 const {coverage,observations}=verifyReport({report,contract,worldId,serviceId});
 if(coverage.complete!==false||!Number.isSafeInteger(coverage.unknownCount)||coverage.unknownCount<1||typeof requestDigest!=='string'||!sha.test(requestDigest))throw new Error('Missing-operation coverage required');
 const unknown=observations.find(o=>o.providerId===serviceId&&o.outcome==='unknown'&&o.status===501&&o.operation===null&&o.requestDigest===requestDigest);
 if(!unknown)throw new Error('Missing operation is not bound to requested service');
 return {worldId,serviceId,requestDigest,contractDigest:contract.digest,observationDigest:coverage.observationDigest,sequence:unknown.sequence};
}

export function verifyResolvedServiceObservation({report,contract,worldId,serviceId,requestDigest}) {
 const {coverage,observations}=verifyReport({report,contract,worldId,serviceId});
 if(typeof requestDigest!=='string'||!sha.test(requestDigest))throw new Error('Source route digest required');
 const accepted=observations.find(o=>o.providerId===serviceId&&o.outcome==='accepted'&&o.routeDigest===requestDigest&&contract.selectedOperations.includes(o.operation));
 if(!accepted)throw new Error('Previously unknown route has no accepted destination observation');
 return {worldId,serviceId,requestDigest,contractDigest:contract.digest,observationDigest:coverage.observationDigest,operation:accepted.operation,sequence:accepted.sequence};
}
