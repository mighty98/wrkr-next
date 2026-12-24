import {compileStructuralSchema} from './structural-schema.mjs';
const own=(value,key)=>Object.hasOwn(value,key);
const scalarTypes=['string','number','integer','boolean'];
const fail=()=>{throw new Error('HTTP parameter value is missing, ambiguous or invalid');};
function scalar(value,type){
 if(typeof value!=='string')return fail();
 if(type==='string')return value;
 if(type==='boolean'){if(value==='true')return true;if(value==='false')return false;return fail();}
 if(!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(value))return fail();
 const number=Number(value);if(!Number.isFinite(number)||type==='integer'&&!Number.isSafeInteger(number))return fail();return number;
}
/** Transport decoding is explicit; JSON schema validation itself never coerces. */
export function compileHttpParameters(input){
 // Validate plain JSON without evaluating accessors before cloning declarations.
 compileStructuralSchema(true).check(input);
 if(!Array.isArray(input)||input.length>64)throw new Error('HTTP parameter declaration bound exceeded');
 const names=new Set(),parameters=structuredClone(input).map(parameter=>{
  if(!parameter||typeof parameter!=='object'||Array.isArray(parameter)||Object.keys(parameter).some(k=>!['in','name','required','schema','style','explode','allowEmptyValue'].includes(k)))throw new Error('Invalid HTTP parameter declaration');
  const {name,schema}=parameter,location=parameter.in;
  if(!['query','header','path'].includes(location)||typeof name!=='string'||!name.length||name.length>256||['__proto__','prototype','constructor'].includes(name)||typeof parameter.required!=='boolean'||location==='path'&&!parameter.required)throw new Error('Invalid HTTP parameter identity or requirement');
  if(location==='header'&&!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name))throw new Error('Invalid HTTP header name');
  const key=location+':'+(location==='header'?name.toLowerCase():name);if(names.has(key))throw new Error('Duplicate HTTP parameter');names.add(key);
  const style=parameter.style??(location==='query'?'form':'simple'),explode=parameter.explode??(style==='form');
  if(typeof explode!=='boolean'||parameter.allowEmptyValue!==undefined&&typeof parameter.allowEmptyValue!=='boolean'||parameter.allowEmptyValue!==undefined&&location!=='query')throw new Error('Invalid HTTP serialization flags');
  if(style!==(location==='query'?'form':'simple'))throw new Error('Unsupported HTTP parameter style');
  const validate=compileStructuralSchema(schema),array=schema?.type==='array',type=array?schema.items?.type:schema?.type;
  if(!scalarTypes.includes(type)||array&&(location==='path'||location==='query'&&!explode))throw new Error('Unsupported HTTP parameter shape or serialization');
  return {...parameter,style,explode,array,type,validate};
 });
 return Object.freeze({decode({searchParams=new URLSearchParams(),headers={},rawHeaders,params={}}={}){
  const output={query:{},headers:{},params:{}};let bytes=0;
  for(const p of parameters){
   let values;
   if(p.in==='query')values=searchParams.getAll(p.name);
   else if(p.in==='path')values=own(params,p.name)?[params[p.name]]:[];
   else {
    const key=p.name.toLowerCase();
    if(rawHeaders!==undefined){if(!Array.isArray(rawHeaders)||rawHeaders.length%2)fail();let count=0;for(let i=0;i<rawHeaders.length;i+=2)if(String(rawHeaders[i]).toLowerCase()===key)count++;if(count>1)fail();}
    values=own(headers,key)?[headers[key]]:[];
   }
   if(!values.length){if(p.required)fail();continue;}
   if(values.length>1024)fail();
   for(const value of values){if(typeof value!=='string')fail();bytes+=Buffer.byteLength(value);if(bytes>65536)fail();if(p.in==='query'&&!p.allowEmptyValue&&value==='')fail();}
   let value;
   if(p.array){const parts=p.in==='header'?values[0].split(',').map(v=>v.trim()):values;if(parts.length>1024)fail();value=parts.map(v=>scalar(v,p.type));}
   else {if(values.length!==1)fail();value=scalar(values[0],p.type);}
   if(!p.validate.check(value))fail();
   const target=p.in==='path'?'params':p.in==='header'?'headers':'query',name=p.in==='header'?p.name.toLowerCase():p.name;
   Object.defineProperty(output[target],name,{value,enumerable:true});
  }
  return output;
 }});
}
