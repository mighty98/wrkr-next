import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createHash} from 'node:crypto';
/** These are the committed package/lock files admitted with the same immutable
 * repository source coordinate used by materialization, never host lock files. */
export function repositoryCompilerLockEvidence({repository,revision,entryPath}){
 const result=[];let directory=path.posix.dirname(entryPath);
 for(let depth=0;depth<64;depth++){
  for(const name of ['package.json','pnpm-lock.yaml','yarn.lock','package-lock.json','npm-shrinkwrap.json']){
   const file=directory==='.'?name:path.posix.join(directory,name);let bytes;
   try{bytes=execFileSync('git',['-C',repository,'show',`${revision}:${file}`],{maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']});}catch(error){if(error.status===128)continue;throw error;}
   result.push({path:file,digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')});
  }
  if(directory==='.')return result;directory=path.posix.dirname(directory);
 }
 throw Error('Compiler manifest ancestry exceeds bound');
}
/** Bounded scalar-map grammar for package lock identity, not a general YAML
 * evaluator. YAML tags/anchors/flow substitutions never authorize a compiler. */
export function provesRepositoryCompilerLock({kind,text,importer,declaration,version}){
 if(typeof text!=='string'||text.length>8*1024*1024||!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version))return false;
 const scalar=value=>{value=value.trim();if(value.startsWith('"')){try{return JSON.parse(value);}catch{return null;}}if(value.startsWith("'")){if(!value.endsWith("'"))return null;return value.slice(1,-1).replaceAll("''", "'");}if(!value||/[\[\]{}&*!#]/.test(value))return null;return value;};
 const nodes=[];const stack=[];
 for(const line of text.split(/\r?\n/)){
  if(!line.trim()||/^\s*#/.test(line))continue;
  const match=/^( *)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:]+):(?:\s+(.*)|\s*)$/.exec(line);if(!match)continue;
  const key=scalar(match[2]);if(key===null)continue;const indent=match[1].length;while(stack.length&&stack.at(-1).indent>=indent)stack.pop();const keys=[...stack.map(x=>x.key),key];nodes.push({keys,value:scalar(match[3]??'')});stack.push({indent,key});
 }
 const values=keys=>nodes.filter(x=>x.keys.length===keys.length&&x.keys.every((key,i)=>key===keys[i])).map(x=>x.value);
 const single=keys=>{const found=values(keys);return found.length===1?found[0]:null;};
 const resolved=value=>typeof value==='string'&&value.split('(')[0]===version;
 if(kind==='pnpm'){
  const importerName=importer||'.';let matched=false;
  for(const section of ['dependencies','devDependencies','optionalDependencies']){
   const parent=['importers',importerName,section,'typescript'];const specifier=single([...parent,'specifier']),selected=single([...parent,'version']);
   if(specifier===declaration&&resolved(selected))matched=true;
   if(single(['importers',importerName,'specifiers','typescript'])===declaration&&resolved(single(parent)))matched=true;
   if(importerName==='.'&&single(['specifiers','typescript'])===declaration&&resolved(single([section,'typescript'])))matched=true;
  }
  const packageKey=['typescript@'+version,'/typescript@'+version,'/typescript/'+version];
  return matched&&nodes.some(x=>x.keys.length===2&&x.keys[0]==='packages'&&packageKey.includes(x.keys[1].split('(')[0]));
 }
 if(kind==='yarn'){
  const candidates=[];let selected=false,current=null;
  for(const line of text.split(/\r?\n/)){
   if(line&&!/^\s|#/.test(line)){
    if(current)candidates.push(current);current=null;selected=false;
    if(!line.endsWith(':'))continue;const selectors=line.slice(0,-1).match(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+/g)?.map(scalar).flatMap(value=>typeof value==='string'?value.split(/,\s*/):[])??[];
    selected=selectors.some(x=>x==='typescript@'+declaration||x==='typescript@npm:'+declaration);if(selected)current={version:null};
   }else if(selected&&current){const value=/^  version(?:\s*:\s*|\s+)(.+)$/.exec(line);if(value){if(current.version!==null)return false;current.version=scalar(value[1]);}}
  }
  if(current)candidates.push(current);return candidates.length===1&&candidates[0].version===version;
 }
 return false;
}
