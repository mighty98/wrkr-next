import {validatePythonAttributeLifecycleCapability} from './python-attribute-lifecycle.mjs';
const fail=()=>{throw Error('Invalid Python attribute resolution observation');};
const exact=(x,keys,optional=[])=>{if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).some(k=>!keys.includes(k))||keys.some(k=>!optional.includes(k)&&!Object.hasOwn(x,k)))fail();};
const text=(s,max=1024)=>{if(typeof s!=='string'||!s.length||s.length>max||s.includes('\0'))fail();};
const digest=s=>{if(!/^sha256:[a-f0-9]{64}$/.test(s??''))fail();};
function symbol(x){exact(x,['type','codeDigest','definition'],['codeDigest','definition']);text(x.type);if(x.codeDigest!==undefined){digest(x.codeDigest);if(!Array.isArray(x.definition)||x.definition.length!==3)fail();text(x.definition[0],4096);if(!Number.isSafeInteger(x.definition[1])||x.definition[1]<1)fail();text(x.definition[2]);}else if(x.definition!==undefined)fail();}
/** This contract cannot discharge static or transitive effects; stdout is repository influenced. */
export function validatePythonAttributeResolution(value,entrypointDigest){
 exact(value,['kind','version','entrypointDigest','authority','transitiveEffects','events','unknowns',...(value?.version>=2?['lifecycle']:[])]);
 if(value.kind!=='PythonAttributeResolutionObservation'||![1,2,3].includes(value.version)||value.entrypointDigest!==entrypointDigest||value.authority!=='repository-influenced-selected-execution'||value.transitiveEffects!=='unproven')fail();digest(value.entrypointDigest);
 if(value.version>=2)validatePythonAttributeLifecycleCapability(value.lifecycle);
 if(!Array.isArray(value.events)||value.events.length>256||!Array.isArray(value.unknowns)||value.unknowns.length>16||Buffer.byteLength(JSON.stringify(value))>1048576)fail();
 for(const reason of value.unknowns)if(!['source-file-budget','source-byte-budget','ambiguous-source-call','observation-unavailable','event-budget'].includes(reason))fail();
 for(const e of value.events){exact(e,['site','attribute','receiverType','mro','descriptor','hooks','module','moduleGetattr','outcome',...(value.version>=3?['presence']:[])],['module','moduleGetattr','presence']);text(e.attribute);text(e.receiverType);if(e.presence!==undefined&&typeof e.presence!=='boolean')fail();exact(e.site,['path','fileDigest','span','selectorCandidates','selectorAuthority']);text(e.site.path);if(e.site.path.startsWith('/')||e.site.path.includes('\\')||e.site.path.split('/').some(x=>!x||x==='.'||x==='..'))fail();digest(e.site.fileDigest);const s=e.site.span;if(!Array.isArray(s)||s.length!==4||s.some(n=>!Number.isSafeInteger(n)||n<0)||s[0]<1||s[2]<s[0]||(s[2]===s[0]&&s[3]<=s[1]))fail();if(e.site.selectorAuthority!=='syntax-only-mutation-and-binding-unproven')fail();if(e.site.selectorCandidates!==null){if(!Array.isArray(e.site.selectorCandidates)||e.site.selectorCandidates.length<1||e.site.selectorCandidates.length>64||new Set(e.site.selectorCandidates).size!==e.site.selectorCandidates.length)fail();for(const v of e.site.selectorCandidates)text(v);}
 if(!Array.isArray(e.mro)||e.mro.length<1||e.mro.length>32||e.mro[0]!==e.receiverType)fail();for(const m of e.mro)text(m);symbol(e.descriptor);exact(e.hooks,['__getattribute__','__getattr__']);for(const h of Object.values(e.hooks)){if(h===null)continue;exact(h,['owner','type','codeDigest','definition'],['codeDigest','definition']);text(h.owner);symbol(Object.fromEntries(Object.entries(h).filter(([k])=>k!=='owner')));}
 if(e.module!==undefined){text(e.module);if(e.moduleGetattr!==null)symbol(e.moduleGetattr);}else if(e.moduleGetattr!==undefined)fail();exact(e.outcome,['kind','type']);if(!['returned','raised'].includes(e.outcome.kind))fail();text(e.outcome.type);
 }
 return value;
}
