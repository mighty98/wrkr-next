const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=()=>{throw Error('Invalid typed Go variadic pack binding');};
/** One synthetic slice formal; source actuals remain individually witnessed. */
export function validateGoVariadicPack(site){
 const p=site.variadicPack;if(p===undefined)return;
 if(!exact(p,['kind','version','formal','sliceType','elementType','allocation','length','elements',...(p.sliceTypeKey===undefined&&p.elementTypeKey===undefined?[]:['sliceTypeKey','elementTypeKey'])])||p.kind!=='GoVariadicPack'||p.version!==1||!exact(p.formal,['kind','index'])||p.formal.kind!=='argument'||!Number.isSafeInteger(p.formal.index)||p.formal.index<0||typeof p.elementType!=='string'||!p.elementType.length||p.elementType.length>2048||p.sliceType!=='[]'+p.elementType||!Number.isSafeInteger(p.length)||p.length<0||p.length>64||p.allocation!==(p.length?'fresh':'nil')||!Array.isArray(p.elements)||p.elements.length!==p.length||!Array.isArray(site.actuals)||!Array.isArray(site.inputs)||site.inputs.length+p.length!==site.actuals.length)fail();
 if(p.sliceTypeKey!==undefined&&(!/^sha256:[a-f0-9]{64}$/u.test(p.sliceTypeKey)||!/^sha256:[a-f0-9]{64}$/u.test(p.elementTypeKey)))fail();
 const receiver=site.inputs.some(input=>input.formal.kind==='receiver');
 if(p.formal.index!==site.inputs.length-Number(receiver)||site.inputs.some((input,i)=>input.actualIndex!==i||input.formal.kind==='argument'&&input.formal.index>=p.formal.index))fail();
 for(let i=0;i<p.elements.length;i++){
  const e=p.elements[i];if(!exact(e,['actualIndex','passing','storage','root','packageRoots','unknowns','resultOrigins','conversion'])||e.actualIndex!==site.inputs.length+i||e.passing!=='value'||!['value-only','reference-bearing','unknown'].includes(e.storage)||!['identity','assignable'].includes(e.conversion)||!Array.isArray(e.packageRoots)||!Array.isArray(e.unknowns)||!Array.isArray(e.resultOrigins)||!e.root||e.conversion==='identity'&&site.actuals[e.actualIndex]?.type!==p.elementType)fail();
 }
 return p;
}
/** Private traversal view only: public ordinary inputs never repeat a formal. */
export function goBindingActualInputs(site){const p=site.variadicPack;return p?[...site.inputs,...p.elements.map(({conversion:_conversion,...element})=>({...element,formal:p.formal}))]:site.inputs;}
export function goBindingFormalInputs(site,formal){return goBindingActualInputs(site).filter(input=>input.formal.kind===formal.kind&&(formal.kind!=='argument'||input.formal.index===formal.index));}
export function isGoVariadicElement(site,input){return Boolean(site.variadicPack&&input.actualIndex>=site.inputs.length);}
/** Fresh pack slots cannot alias a caller variable. Cross the synthetic slice
 * element before following a mutable reference retained inside its value copy. */
export function goVariadicInputSteps(site,input,steps,reachable=false){
 // A projected receiver is not the outer actual. Retain the explicit transfer
 // frontier until effect paths carry the typed embedded-field projection.
 if(site.receiverAdjustment&&input.formal?.kind==='receiver')return null;
 if(!isGoVariadicElement(site,input))return steps;
 if(input.storage!=='reference-bearing')return null;
 if(!steps.length)return reachable?[]:null;
 if(steps[0].kind!=='element'||steps[0].container!=='slice')return null;
 const tail=steps.slice(1);
 return tail.some(step=>step.kind==='deref'||step.kind==='element'&&['slice','map'].includes(step.container))||reachable?tail:null;
}
