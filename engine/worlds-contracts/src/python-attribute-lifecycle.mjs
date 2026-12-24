/** Version-bound capability refusal, not an interpreter lifecycle certificate.
 * Positive authority requires a future native watcher and source-site protocol.
 */
export function validatePythonAttributeLifecycleCapability(value){
 const fail=()=>{throw Error('Invalid Python attribute lifecycle capability');};
 const exact=(v,keys)=>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k)))fail();};
 exact(value,['kind','version','status','reason','interpreter','nativeWatcher','sourceInstrumentation','coverage']);
 if(value.kind!=='PythonAttributeLifecycleCapability'||value.version!==1||value.status!=='unsupported'||value.nativeWatcher!=='not-installed'||value.sourceInstrumentation!=='not-installed'||value.coverage!=='none')fail();
 exact(value.interpreter,['implementation','version','cacheTag','abi']);
 const i=value.interpreter;
 for(const name of ['implementation','cacheTag','abi'])if(typeof i[name]!=='string'||i[name].length>256||i[name].includes('\0'))fail();
 if(!i.implementation||!Array.isArray(i.version)||i.version.length!==3||i.version.some(n=>!Number.isSafeInteger(n)||n<0||n>65535))fail();
 const eligible=i.implementation==='cpython'&&(i.version[0]>3||i.version[0]===3&&i.version[1]>=12);
 if(value.reason!==(eligible?'owned-native-watcher-unavailable':'interpreter-mutation-api-unavailable'))fail();
 return value;
}
