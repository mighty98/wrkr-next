import {createHash} from 'node:crypto';

export const goPhysicalSourceCoordinates=Object.freeze({kind:'GoSourceCoordinates',version:1,scope:'physical-file-utf8-v1'});
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const text=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!/[\0\r\n]/u.test(value);
// A Go directive may intentionally erase its logical filename. This metadata
// must not invalidate the physical source catalog or become a filesystem path.
const logicalText=value=>typeof value==='string'&&value.length<=4096&&!/[\0\r\n]/u.test(value);
const path=value=>text(value)&&!value.startsWith('/')&&!value.includes('\\')&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
const sha=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const positive=value=>Number.isSafeInteger(value)&&value>0;
// Runtime names include instantiated type arguments in both functions and
// receivers. Erase balanced argument groups, preserving the method/closure
// suffix; truncation at '[' loses that owner. Physical spans still decide
// whether the resulting candidates are unique or ambiguous.
function declarationName(runtimeName){
  let depth=0,name='';
  for(const character of runtimeName){
    if(character==='['){depth++;continue;}
    if(character===']'){if(depth===0)return null;depth--;continue;}
    if(depth===0)name+=character;
  }
  return depth===0?name:null;
}
export const isGoPhysicalSourceCoordinates=value=>exact(value,['kind','version','scope'])&&Object.entries(goPhysicalSourceCoordinates).every(([key,expected])=>value[key]===expected);
export const goSourceInventoryDigest=sourceDigests=>'sha256:'+createHash('sha256').update(JSON.stringify(Object.entries(sourceDigests).sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b))))).digest('hex');
export function assertGoCoordinateParity(...authorities){
  const markers=authorities.map(value=>value?.sourceCoordinates);
  if(markers.every(value=>value===undefined))return false;
  if(markers.some(value=>!isGoPhysicalSourceCoordinates(value)))throw Error('Go source coordinate authorities differ');
  return true;
}

/** The catalog is read from the same checked image as the executable. Logical
 * filenames are lookup keys only, not source paths or filesystem permissions.
 * A runtime line without columns can have several physical origins. */
export function createGoTraceSourceMapper(catalog,sourceFiles){
  if(catalog?.kind!=='GoTraceSourceCatalog'||catalog.version!==2||!isGoPhysicalSourceCoordinates(catalog.sourceCoordinates)||!exact(catalog,['kind','version','sourceCoordinates','entries','files'])||!Array.isArray(catalog.files)||catalog.files.length>100000||!catalog.entries||typeof catalog.entries!=='object'||Array.isArray(catalog.entries)||Buffer.byteLength(JSON.stringify(catalog))>8*1024*1024)throw Error('Invalid Go physical source catalog');
  const selected=new Set(sourceFiles),files=new Map(),byLogical=new Map(),packages=new Set(),functions=new Map(),candidateCache=new Map();
  let functionCount=0;
  let segmentCount=0;
  for(const file of catalog.files){
    if(!exact(file,['path','sourceDigest','runtimePackage','segments','functions'])||!path(file.path)||!selected.has(file.path)||files.has(file.path)||!sha(file.sourceDigest)||!text(file.runtimePackage)||!Array.isArray(file.segments)||!file.segments.length||!Array.isArray(file.functions))throw Error('Invalid Go source mapping file');
    files.set(file.path,file);packages.add(file.runtimePackage+'.');
    for(const fn of file.functions){if(++functionCount>100000||!exact(fn,['name','startLine','endLine'])||!text(fn.name)||!fn.name.startsWith(file.runtimePackage+'.')||!positive(fn.startLine)||!positive(fn.endLine)||fn.endLine<fn.startLine)throw Error('Invalid Go source function mapping');const list=functions.get(fn.name)??[];list.push({file,fn});functions.set(fn.name,list);}
    let previous=0;
    for(const segment of file.segments){
      if(++segmentCount>100000||!exact(segment,['physicalStartLine','physicalEndLine','logicalPath','logicalStartLine'])||!positive(segment.physicalStartLine)||!positive(segment.physicalEndLine)||segment.physicalEndLine<segment.physicalStartLine||segment.physicalStartLine<previous||!positive(segment.logicalStartLine)||!logicalText(segment.logicalPath)||!Number.isSafeInteger(segment.logicalStartLine+segment.physicalEndLine-segment.physicalStartLine))throw Error('Invalid Go source mapping segment');
      previous=segment.physicalStartLine;
      const list=byLogical.get(segment.logicalPath)??[];list.push({file,segment});byLogical.set(segment.logicalPath,list);
    }
  }
  const candidates=(raw,entryToken=false)=>{
    const cacheKey=JSON.stringify([raw.function,raw.path,raw.line,entryToken]);
    if(candidateCache.has(cacheKey))return candidateCache.get(cacheKey);
    const found=new Map();
    const names=new Set([raw.function]);
    const declared=declarationName(raw.function);
    if(declared!==null){
      names.add(declared);
      // Strip generated suffixes from the end: a package or declared method
      // can itself be named func1. Only catalog-backed owners may map a frame.
      let owner=declared;
      while(/\.func\d+(?:\.\d+)*$/u.test(owner)){
        owner=owner.replace(/\.func\d+(?:\.\d+)*$/u,'');names.add(owner);
      }
    }
    const owners=[...names].flatMap(name=>functions.get(name)??[]);
    for(const {file,segment} of byLogical.get(raw.path)??[]){
      if(!raw.function.startsWith(file.runtimePackage+'.'))continue;
      const line=segment.physicalStartLine+raw.line-segment.logicalStartLine;
      if(line>=segment.physicalStartLine&&line<=segment.physicalEndLine&&(entryToken||owners.some(owner=>owner.file.path===file.path&&line>=owner.fn.startLine&&line<=owner.fn.endLine)))found.set(file.path+'\0'+line,{path:file.path,line,sourceDigest:file.sourceDigest});
    }
    const result=[...found.values()];
    if(candidateCache.size<100000)candidateCache.set(cacheKey,result);
    return result;
  };
  for(const [id,entry] of Object.entries(catalog.entries)){
    const file=files.get(entry?.path);
    if(!/^[a-f0-9]{64}$/u.test(id)||!exact(entry,['path','symbol','line','sourceDigest','logical'])||!file||!positive(entry.line)||!text(entry.symbol)||entry.sourceDigest!==file.sourceDigest||!exact(entry.logical,['path','line'])||!logicalText(entry.logical.path)||!positive(entry.logical.line)||!file.segments.some(segment=>segment.logicalPath===entry.logical.path&&entry.line>=segment.physicalStartLine&&entry.line<=segment.physicalEndLine&&segment.logicalStartLine+entry.line-segment.physicalStartLine===entry.logical.line))throw Error('Invalid Go instrumented entry mapping');
  }
  const used=new Map();
  const resolve=(raw,entry)=>{
    if(!text(raw.function)||!text(raw.path)||!Number.isSafeInteger(raw.line)||raw.line<0)throw Error('Invalid raw Go frame');
    const matches=candidates(raw,!!entry);
    let match,status='unique';
    if(entry&&raw.path===entry.logical.path&&raw.line===entry.logical.line){
      match=matches.find(value=>value.path===entry.path&&value.line===entry.line);status='entry-token';
    }else if(!entry&&matches.length===1)match=matches[0];
    if(match){used.set(match.path,match.sourceDigest);return {function:raw.function,path:match.path,line:match.line,scope:'repository',raw,mapping:{status,sourceDigest:match.sourceDigest}};}
    const repositoryFunction=[...packages].some(prefix=>raw.function.startsWith(prefix));
    if(entry||repositoryFunction)return {function:raw.function,path:raw.path,line:raw.line,scope:'unresolved',raw,mapping:{status:matches.length>1?'ambiguous':'unmapped'}};
    return {function:raw.function,path:raw.path,line:raw.line,scope:'external',raw};
  };
  return {
    entries:catalog.entries,resolve,
    entry:id=>{const entry=catalog.entries[id];if(!entry)throw Error('Unmapped Go instrumented entry');used.set(entry.path,entry.sourceDigest);return {path:entry.path,symbol:entry.symbol,line:entry.line,sourceDigest:entry.sourceDigest,entryId:id};},
    sourceDigests:()=>Object.fromEntries([...used].sort(([a],[b])=>a.localeCompare(b))),
    sourceInventoryDigest:goSourceInventoryDigest(Object.fromEntries([...files].map(([path,file])=>[path,file.sourceDigest]))),
    catalogDigest:'sha256:'+createHash('sha256').update(JSON.stringify(catalog)).digest('hex'),
  };
}
