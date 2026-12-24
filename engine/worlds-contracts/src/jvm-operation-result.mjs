const fail=()=>{throw Error('Invalid JVM operation result');};
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===keys;
/** Version 3 never publishes repository exception text. Legacy receipts are
 * admitted by their existing versioned reader, not weakened into this shape. */
export function validateJvmOperationResult(value,{stepIds}={}){
 if(!value||typeof value!=='object'||Array.isArray(value))fail();
 if(value.status==='returned'){
  if(!exact(value,'status,value')||!(value.value===null||typeof value.value==='boolean'||typeof value.value==='number'&&Number.isFinite(value.value)||typeof value.value==='string'&&value.value.length<=32768||exact(value.value,'class')&&typeof value.value.class==='string'&&value.value.class.length<=512))fail();
 }else if(value.status==='threw'){
  if(!exact(value,'class,messageDigest,messageDigestScope,status,step')||typeof value.class!=='string'||value.class.length>512||!/^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*[A-Za-z_$][A-Za-z0-9_$]*$/.test(value.class)||typeof value.step!=='string'||!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value.step)||stepIds&&!stepIds.includes(value.step)||typeof value.messageDigest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(value.messageDigest)||value.messageDigestScope!=='utf8-first-32768-utf16-code-units')fail();
 }else fail();return value;
}
