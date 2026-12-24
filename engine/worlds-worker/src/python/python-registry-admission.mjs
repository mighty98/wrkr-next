import {extractPythonObservationFrame} from '@thewrkr/worlds-worker/python/python-observation-frame';
const fail=()=>{throw Error('Invalid Python finite registry observation');};
const exact=(x,keys,optional=[])=>{if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).some(key=>!keys.includes(key))||keys.some(key=>!optional.includes(key)&&!Object.hasOwn(x,key)))fail();};
const text=(value,max=1024)=>{if(typeof value!=='string'||!value||value.length>max||value.includes('\0'))fail();};
const digest=value=>{if(!/^sha256:[a-f0-9]{64}$/u.test(value??''))fail();};
const path=value=>{text(value,4096);if(value.startsWith('/')||value.includes('\\')||value.split('/').some(part=>!part||part==='.'||part==='..'))fail();};

/** A bounded observation only. It certifies neither registry completeness nor
 * loader behavior, so consumers must not use it as dynamic-frontier closure. */
export function validatePythonFiniteRegistryObservation(value,entrypointDigest){
 exact(value,['kind','version','entrypointDigest','authority','transitiveEffects','events','runtimeProfile','unknowns']);
 if(value.kind!=='PythonFiniteRegistryObservation'||value.version!==1||value.entrypointDigest!==entrypointDigest||value.authority!=='repository-influenced-selected-execution'||value.transitiveEffects!=='unproven')fail();
 digest(value.entrypointDigest);
 if(!Array.isArray(value.events)||value.events.length>128||!Array.isArray(value.unknowns)||value.unknowns.length>16||Buffer.byteLength(JSON.stringify(value))>1048576)fail();
 if(value.runtimeProfile!==null){exact(value.runtimeProfile,['interpreter','sysPathSha256','entryPointsSha256','entryPointCount','entryPoints']);text(value.runtimeProfile.interpreter);digest(value.runtimeProfile.sysPathSha256);digest(value.runtimeProfile.entryPointsSha256);if(!Number.isSafeInteger(value.runtimeProfile.entryPointCount)||value.runtimeProfile.entryPointCount<0||value.runtimeProfile.entryPointCount>512||!Array.isArray(value.runtimeProfile.entryPoints)||value.runtimeProfile.entryPoints.length!==value.runtimeProfile.entryPointCount)fail();const entries=new Set();for(const item of value.runtimeProfile.entryPoints){exact(item,['group','name','value','distribution']);text(item.group);text(item.name);text(item.value,4096);if(item.distribution!==null)text(item.distribution);const key=item.group+'\0'+item.name+'\0'+item.value+'\0'+String(item.distribution);if(entries.has(key))fail();entries.add(key);}}
 for(const unknown of value.unknowns)if(!['source-file-budget','source-byte-budget','registry-event-budget','registry-inspection-unavailable','lookup-shape-unavailable','lookup-invocation-unavailable','lookup-result-mismatch','lookup-result-budget','runtime-profile-unavailable','entry-point-budget','unverified-registry-loader-completeness','unobserved-native-extension-mutation-channel'].includes(unknown))fail();
 for(const event of value.events){
  exact(event,['site','entries','receiverType','lookupMethods','lookupResults','lifecycle'],['receiverType','lifecycle']);
  exact(event.site,['path','fileDigest','line','function']);path(event.site.path);digest(event.site.fileDigest);if(!Number.isSafeInteger(event.site.line)||event.site.line<1)fail();text(event.site.function);
  if(event.receiverType!==undefined&&event.receiverType!==null)text(event.receiverType);
  if(!Array.isArray(event.lookupMethods)||event.lookupMethods.length>16||new Set(event.lookupMethods).size!==event.lookupMethods.length)fail();for(const name of event.lookupMethods)text(name);
  if(!Array.isArray(event.lookupResults)||event.lookupResults.length>256)fail();const lookupKeys=new Set();for(const result of event.lookupResults){exact(result,['method','key','value']);text(result.method);text(result.key);text(result.value,4096);if(!event.lookupMethods.includes(result.method)||lookupKeys.has(result.method+'\0'+result.key))fail();lookupKeys.add(result.method+'\0'+result.key);}
  if(event.lifecycle!==undefined&&event.lifecycle!==null){exact(event.lifecycle,['membersSha256','mutationCountAtObservation','mutationCountAtExit','nativeCallCountAtObservation','nativeCallCountAtExit','unchangedAfterObservation']);digest(event.lifecycle.membersSha256);for(const key of ['mutationCountAtObservation','mutationCountAtExit','nativeCallCountAtObservation','nativeCallCountAtExit'])if(!Number.isSafeInteger(event.lifecycle[key])||event.lifecycle[key]<0||event.lifecycle[key]>4096)fail();if(typeof event.lifecycle.unchangedAfterObservation!=='boolean')fail();}
  if(!Array.isArray(event.entries)||event.entries.length<2||event.entries.length>64)fail();
  const keys=new Set();for(const entry of event.entries){exact(entry,['key','value']);text(entry.key);text(entry.value,4096);if(keys.has(entry.key))fail();keys.add(entry.key);}
 }
 return value;
}

export function admitPythonFiniteRegistryObservation(logs,entrypointDigest){
 if(typeof logs!=='string'||logs.length>16*1024*1024)fail();
 let frame;try{frame=extractPythonObservationFrame(logs,'WORLDS_REGISTRIES=');}catch{fail();}
 let observation;try{observation=validatePythonFiniteRegistryObservation(JSON.parse(frame.frame),entrypointDigest);}catch{fail();}
 return {observation,logs:frame.logs};
}
