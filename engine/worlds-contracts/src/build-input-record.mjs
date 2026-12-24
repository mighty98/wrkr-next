import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';

/** The complete set of repository inputs one build read or could have read.
 * It is stack-neutral: a stack contributes named directory selectors (which
 * names its toolchain would consider) and its collector lists exact files,
 * selections and complete trees. Another source tree presents the same build
 * inputs only when every recorded file has the same bytes, every selection
 * the same names and every tree the same content. Anything a collector cannot
 * bound is `unresolved`, and an unresolved record never admits equivalence. */
const fail=reason=>{throw Error(`Invalid build input record: ${reason}`);};
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const order=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const relative=value=>typeof value==='string'&&Buffer.byteLength(value)<=4096&&!/[\\\0\r\n]/u.test(value)&&!value.startsWith('/')&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
const directory=value=>value==='.'||relative(value);
const join=(base,name)=>base==='.'?name:`${base}/${name}`;
const limit=65536;

const goSourceExtensions=new Set(['.go','.c','.cc','.cxx','.cpp','.m','.h','.hh','.hpp','.hxx','.f','.F','.for','.f90','.s','.S','.sx','.swig','.swigcxx','.syso']);
const goBoundaryNames=new Set(['go.mod','go.sum','go.work','go.work.sum','vendor','.gitattributes']);
const extension=name=>{const dot=name.lastIndexOf('.');return dot<0?'':name.slice(dot);};
/** Names reserved by the collecting build itself; never repository inputs. */
export const buildInputReservedName=name=>name==='.git'||name.startsWith('zz_worlds_')||name.startsWith('.worlds');
export const buildInputSelectors=Object.freeze({
 'go-build-v1':name=>goBoundaryNames.has(name)||goSourceExtensions.has(extension(name)),
 'container-recipe-v1':name=>['Dockerfile','Containerfile','.dockerignore'].includes(name)||name.startsWith('Dockerfile.')||name.startsWith('Containerfile.')||name.endsWith('.Dockerfile')||name.endsWith('.dockerfile'),
});
const stacks=Object.freeze({go:{scope:'go-selected-build-inputs-v1',selectors:['go-build-v1','container-recipe-v1']}});

function sortedUnique(values,key,label){for(let i=1;i<values.length;i++)if(order(key(values[i-1]),key(values[i]))>=0)fail(`${label} are not sorted and unique`);}
function validateBody(v){
 if(!stacks[v.stack]||v.scope!==stacks[v.stack].scope)fail('unknown stack scope');
 if(!Array.isArray(v.files)||v.files.length>limit||v.files.some(f=>!exact(f,['path','digest'])||!relative(f.path)||!hash(f.digest)))fail('files');
 sortedUnique(v.files,f=>f.path,'files');
 if(!Array.isArray(v.selections)||v.selections.length>limit)fail('selections');
 for(const s of v.selections){
  if(!exact(s,['directory','selector','recursive','entries'])||!directory(s.directory)||!stacks[v.stack].selectors.includes(s.selector)||typeof s.recursive!=='boolean'||!Array.isArray(s.entries)||s.entries.length>limit)fail('selection');
  for(const entry of s.entries){const name=entry.slice(entry.lastIndexOf('/')+1);if(!relative(entry)||!s.recursive&&entry.includes('/')||!buildInputSelectors[s.selector](name)||entry.split('/').some(buildInputReservedName))fail('selection entry');}
  sortedUnique(s.entries,e=>e,'selection entries');
 }
 sortedUnique(v.selections,s=>`${s.directory}\0${s.selector}`,'selections');
 if(!Array.isArray(v.trees)||v.trees.length>limit)fail('trees');
 for(const t of v.trees){if(!exact(t,['directory','entries'])||!directory(t.directory)||!Array.isArray(t.entries)||t.entries.length>limit||t.entries.some(f=>!exact(f,['path','digest'])||!relative(f.path)||!hash(f.digest)))fail('tree');sortedUnique(t.entries,f=>f.path,'tree entries');}
 sortedUnique(v.trees,t=>t.directory,'trees');
 if(!Array.isArray(v.unresolved)||v.unresolved.length>4096||v.unresolved.some(r=>typeof r!=='string'||!r||Buffer.byteLength(r)>4352||/[\0\r\n]/u.test(r)))fail('unresolved');
 sortedUnique(v.unresolved,r=>r,'unresolved reasons');
}
const recordKeys=['kind','version','stack','scope','revision','buildDigest','files','selections','trees','unresolved','digest'];
export function validateBuildInputRecord(value){
 if(!exact(value,recordKeys)||value.kind!=='BuildInputRecord'||value.version!==1||!/^([a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.revision??'')||!hash(value.buildDigest))fail('identity');
 validateBody(value);
 const {digest,...body}=value;if(digest!==assuranceDigest(body))fail('digest');
 return value;
}
/** Bind one collector output to the exact build it observed. */
export function createGoBuildInputRecord(collection,{revision,buildDigest}){
 if(!exact(collection,['kind','version','target','files','selections','trees','unresolved'])||collection.kind!=='GoBuildInputCollection'||collection.version!==1||typeof collection.target!=='string'||!collection.target)fail('collection');
 const body={kind:'BuildInputRecord',version:1,stack:'go',scope:stacks.go.scope,revision,buildDigest,files:collection.files,selections:collection.selections,trees:collection.trees,unresolved:collection.unresolved};
 return validateBuildInputRecord({...body,digest:assuranceDigest(body)});
}
/** Every compiler-selected source in a compiler inventory is a recorded input
 * with the same bytes; a record that omits one cannot describe that build. */
export function requireBuildInputSources(record,sourceDigests){
 const files=new Map(record.files.map(file=>[file.path,file.digest]));
 for(const [path,digest] of Object.entries(sourceDigests??{}))if(files.get(path)!==digest)fail('compiler source is not a recorded input');
}

/** Compare a record with another source tree. `tree.read(path)` returns the
 * file bytes, null when absent, and throws for a non-regular entry; and
 * `tree.list(directory)` returns its entries as {name,kind} with kind 'file',
 * 'directory' or 'other', or null when the directory is absent. Every failure,
 * including a reader error, refuses equivalence. Never consults git history. */
export async function compareBuildInputRecord(record,tree){
 const reasons=[];
 try{
  validateBuildInputRecord(record);
  for(const reason of record.unresolved)reasons.push(`unresolved:${reason}`);
  if(reasons.length)return {equivalent:false,reasons};
  const digestOf=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
  for(const file of record.files){const bytes=await tree.read(file.path);if(!bytes||digestOf(bytes)!==file.digest)reasons.push(`file:${file.path}`);}
  const walk=async(base,recursive,visit)=>{
   let visited=0;const pending=[[base,'']];
   while(pending.length){
    const [dir,prefix]=pending.pop(),entries=await tree.list(dir);if(entries===null)return false;
    if((visited+=entries.length)>4*limit)throw Error('Build input listing exceeds its bound');
    for(const entry of entries){
     if(buildInputReservedName(entry.name))continue;
     const name=prefix+entry.name;
     if(entry.kind==='other'){reasons.push(`entry:${join(base,name)}`);continue;}
     await visit(entry,name);
     if(recursive&&entry.kind==='directory')pending.push([join(dir,entry.name),name+'/']);
    }
   }
   return true;
  };
  for(const selection of record.selections){
   const selected=buildInputSelectors[selection.selector],names=[];
   if(!await walk(selection.directory,selection.recursive,(entry,name)=>{if(selected(entry.name))names.push(name);})){reasons.push(`selection:${selection.directory}`);continue;}
   names.sort(order);if(canonicalAssuranceJson(names)!==canonicalAssuranceJson(selection.entries))reasons.push(`selection:${selection.directory}:${selection.selector}`);
  }
  for(const recorded of record.trees){
   const entries=[];
   if(!await walk(recorded.directory,true,async(entry,name)=>{if(entry.kind==='file'){const bytes=await tree.read(join(recorded.directory,name));if(!bytes)throw Error('Build input tree entry vanished');entries.push({path:name,digest:digestOf(bytes)});}})){reasons.push(`tree:${recorded.directory}`);continue;}
   entries.sort((a,b)=>order(a.path,b.path));if(canonicalAssuranceJson(entries)!==canonicalAssuranceJson(recorded.entries))reasons.push(`tree:${recorded.directory}`);
  }
 }catch(error){reasons.push(`unreadable:${error instanceof Error?error.message.slice(0,200):'reader failure'}`);}
 return {equivalent:!reasons.length,reasons:reasons.slice(0,64)};
}
