import {posix} from 'node:path';
import {rustLexicalCode,type TopologyImport} from './topology-packs.js';

interface Module {name:string; children:RustCrateSourceFacts|null; customPath:boolean}
interface PublicUse {path:string[];name:string|null;wildcard:boolean}
export interface RustCrateSourceFacts {names:string[]; publicNames:string[]; publicUses:PublicUse[]; uncertainNames:string[]; modules:Module[]; membershipIncomplete:boolean}

/** Retain source facts, not a second copy of repository source. Unsupported
 * macro-generated declarations and wildcard reexports do not create names. */
export function rustCrateSourceFacts(body:string):RustCrateSourceFacts {
 const tokens:string[]=[];let tokenBound=false;
 for(const match of rustLexicalCode(body).matchAll(/(?:r#)?[\p{ID_Start}_][\p{ID_Continue}]*|::|[^\s]/gu)){if(tokens.length>=100000){tokenBound=true;break;}tokens.push(match[0]);}
 if(tokenBound)return {names:[],publicNames:[],publicUses:[],uncertainNames:[],modules:[],membershipIncomplete:true};
 const identifier=(s:string|undefined)=>s!==undefined&&/^(?:r#)?[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(s);
 const name=(s:string)=>s.replace(/^r#/u,'');
 const close=(start:number,end:number)=>{const pairs:Record<string,string>={'{':'}','(':')','[':']'};const stack=[pairs[tokens[start]!]!];for(let i=start+1;i<end;i++){const t=tokens[i]!;if(pairs[t])stack.push(pairs[t]!);else if(t===stack.at(-1)){stack.pop();if(!stack.length)return i;}}return end;};
 const ordinaryAttributes=new Set(['cfg','allow','expect','warn','deny','forbid','doc','deprecated','must_use','derive','repr','non_exhaustive','test','ignore','inline','cold','track_caller','no_mangle','export_name','link_name','link_section']);
 const ordinaryAttribute=(attribute:string[],depth=0):boolean=>{
  if(ordinaryAttributes.has(attribute[0]??''))return true;
  if(depth>=64||attribute[0]!=='cfg_attr'||attribute[1]!=='('||attribute.at(-1)!==')')return false;
  let nesting=0,start=-1;const children:string[][]=[];
  for(let i=2;i<attribute.length-1;i++){const token=attribute[i]!;if(['(','[','{'].includes(token))nesting++;else if([')',']','}'].includes(token))nesting--;else if(token===','&&nesting===0){if(start>=0)children.push(attribute.slice(start,i));start=i+1;}}
  if(start>=0&&start<attribute.length-1)children.push(attribute.slice(start,-1));
  return children.length>0&&children.every(child=>ordinaryAttribute(child,depth+1));
 };
 let membershipIncomplete=false;
 const scope=(start:number,end:number,depth=0):RustCrateSourceFacts=>{
  if(depth>=128){membershipIncomplete=true;return {names:[],publicNames:[],publicUses:[],uncertainNames:[],modules:[],membershipIncomplete:true};}
  const names=new Set<string>(),publicNames=new Set<string>(),publicUses:PublicUse[]=[],uncertainNames=new Set<string>(),modules:Module[]=[];let customPath=false,eligible=true,customAttribute=false,visibility:'private'|'public'|'restricted'='private';
  for(let i=start;i<end;i++){
   const t=tokens[i]!;
   if(eligible&&t==='pub')visibility=tokens[i+1]==='('?(tokens[i+2]==='crate'&&tokens[i+3]===')'?'public':'restricted'):'public';
   if(t==='#'&&tokens[i+1]==='['){const stop=close(i+1,end);const attribute=tokens.slice(i+2,stop);if(attribute.includes('path'))customPath=true;if(!ordinaryAttribute(attribute))customAttribute=true;i=stop;continue;}
   if(eligible&&t==='mod'&&identifier(tokens[i+1])){const n=name(tokens[i+1]!);names.add(n);if(visibility==='public')publicNames.add(n);if(customAttribute)membershipIncomplete=true;if(tokens[i+2]==='{'){const stop=close(i+2,end);modules.push({name:n,children:scope(i+3,stop,depth+1),customPath});i=stop;}else if(tokens[i+2]===';'){modules.push({name:n,children:null,customPath});i+=2;}customPath=false;customAttribute=false;visibility='private';eligible=true;continue;}
   if(eligible&&['struct','enum','trait','union','type','fn','const','static'].includes(t)&&identifier(tokens[i+1])&&!['fn','mut','unsafe','extern'].includes(tokens[i+1]!)){names.add(name(tokens[i+1]!));if(visibility==='public')publicNames.add(name(tokens[i+1]!));if(customAttribute)uncertainNames.add(name(tokens[i+1]!));eligible=false;}
   // The root file is the binding site for an explicit reexport. Its source
   // module edges remain necessary; wildcard targets are resolved below.
   if(eligible&&t==='use'){
    let stop=i+1;while(stop<end&&tokens[stop]!==';')stop++;
    for(let j=i+1;j<stop;j++)if(identifier(tokens[j])&&[';',',','}'].includes(tokens[j+1]??';')&&tokens[j]!=='self'&&tokens[j]!=='super'&&tokens[j]!=='crate'){names.add(name(tokens[j]!));if(customAttribute)uncertainNames.add(name(tokens[j]!));}
    if(visibility==='public'){
     if(customAttribute)membershipIncomplete=true;
     const values=tokens.slice(i+1,stop),parsed:PublicUse[]=[];let at=0,valid=true;
     const useTree=(prefix:string[],depth=0):void=>{if(depth>64){valid=false;return;}const parts=[...prefix];
      while(at<values.length){const value=values[at];if(value==='{'){at++;while(at<values.length&&values[at]!=='}'){useTree(parts,depth+1);if(values[at]===',')at++;else if(values[at]!=='}'){valid=false;return;}}if(values[at++]!=='}')valid=false;return;}
       if(value==='*'){at++;parsed.push({path:parts,name:null,wildcard:true});return;}
       if(!identifier(value)){valid=false;return;}parts.push(name(value!));at++;
       if(values[at]==='::'){at++;continue;}
       let alias=parts.at(-1)!;if(values[at]==='as'){at++;if(!identifier(values[at])){valid=false;return;}alias=name(values[at++]!);}
       if(parts.at(-1)==='self'){parts.pop();if(alias==='self')alias=parts.at(-1)??'';}
       if(alias&&alias!=='_')parsed.push({path:parts,name:alias,wildcard:false});return;
      }valid=false;
     };
     useTree([]);if(at!==values.length)valid=false;
     if(valid)publicUses.push(...parsed);else membershipIncomplete=true;
    }
    i=stop;customPath=false;customAttribute=false;visibility='private';eligible=true;continue;
   }
   if(['{','(','['].includes(t)){const visibilityGroup=t==='('&&tokens[i-1]==='pub';i=close(i,end);if(t==='{'){customPath=false;customAttribute=false;visibility='private';eligible=true;}else if(!visibilityGroup)eligible=false;continue;}
   if(t===';'){customPath=false;customAttribute=false;visibility='private';eligible=true;}else if(!['pub','unsafe','async','extern','default'].includes(t)&&!(t==='const'&&tokens[i+1]==='fn'))eligible=false;
  }
  return {names:[...names].sort(),publicNames:[...publicNames].sort(),publicUses,uncertainNames:[...uncertainNames].sort(),modules,membershipIncomplete};
 };
 return scope(0,tokens.length);
}

/** Cargo supplies all target roots. Source module declarations establish
 * membership; directory proximity alone cannot put a file in a crate. */
export function resolveRustCrateRootImports(
 facts:ReadonlyMap<string,RustCrateSourceFacts>,
 roots:readonly {path:string;manifestPath:string}[],
 imports:Map<string,TopologyImport[]>,
):void {
 interface Scope {id:string;file:string;facts:RustCrateSourceFacts;parent:Scope|null;children:Map<string,Scope|null>;evidence:Set<string>}
 const membership=new Map<string,Map<string,{manifestPath:string;evidence:Set<string>}>>(),trees=new Map<string,Scope>();
 const fileScopes=new Map<string,Set<Scope>>();
 let unsupportedMembership=false,visits=0;
 for(const root of roots){
  const seen=new Set<string>();
  const build=(file:string,directory:string,f:RustCrateSourceFacts,parent:Scope|null,id:string,evidence:Set<string>,depth=0):Scope|null=>{
   if(depth>=128||++visits>65536){unsupportedMembership=true;return null;}
   if(f.membershipIncomplete)unsupportedMembership=true;
   const value:Scope={id,file,facts:f,parent,children:new Map(),evidence};
   const scopes=fileScopes.get(file)??new Set<Scope>();scopes.add(value);fileScopes.set(file,scopes);
   let entries=membership.get(file);if(!entries){entries=new Map();membership.set(file,entries);}
   entries.set(root.path,{manifestPath:root.manifestPath,evidence});
   for(const mod of f.modules){
    if(value.children.has(mod.name)){value.children.set(mod.name,null);unsupportedMembership=true;continue;}
    if(mod.customPath){value.children.set(mod.name,null);unsupportedMembership=true;continue;}
    const childDirectory=posix.join(directory,mod.name);let child:Scope|null=null;
    if(mod.children!==null)child=build(file,childDirectory,mod.children,value,id+'::'+mod.name,evidence,depth+1);
    else {
     const candidates=[childDirectory+'.rs',posix.join(childDirectory,'mod.rs')].filter(p=>facts.has(p));
     if(candidates.length===1){const source=candidates[0]!;
      if(seen.has(source))unsupportedMembership=true;
      else {seen.add(source);child=build(source,childDirectory,facts.get(source)!,value,id+'::'+mod.name,new Set([...evidence,source]),depth+1);}
     }
    }
    value.children.set(mod.name,child);
   }
   return value;
  };
  const f=facts.get(root.path);if(!f)continue;seen.add(root.path);
  const tree=build(root.path,posix.dirname(root.path),f,null,JSON.stringify([root.path]),new Set([root.path,root.manifestPath]));if(tree)trees.set(root.path,tree);
 }
 const descendant=(from:Scope,ancestor:Scope)=>{for(let scope:Scope|null=from;scope;scope=scope.parent)if(scope===ancestor)return true;return false;};
 const moduleFor=(origin:Scope,parts:readonly string[],root:Scope):Scope|null=>{
  let current=origin,index=0;if(parts[0]==='crate'){current=root;index++;}else if(parts[0]==='self')index++;
  while(parts[index]==='super'){if(!current.parent)return null;current=current.parent;index++;}
  for(;index<parts.length;index++){const part=parts[index]!;
   if(!current.facts.publicNames.includes(part)&&!descendant(origin,current))return null;
   const next=current.children.get(part);if(!next)return null;current=next;
  }
  return current;
 };
 interface ExportResult {origins:Map<string,Set<string>>;incomplete:boolean}
 const exportCache=new Map<string,ExportResult>();let exportWork=0;
 const exported=(scope:Scope,name:string,root:Scope,active:Set<string>,budget:{left:number}):ExportResult=>{
  const key=scope.id+'\0'+name,cached=exportCache.get(key);if(cached)return cached;
  if(active.has(key)||active.size>=128||--budget.left<0||++exportWork>100000)return {origins:new Map(),incomplete:true};
  active.add(key);const result:ExportResult={origins:new Map(),incomplete:scope.facts.membershipIncomplete||scope.facts.uncertainNames.includes(name)};
  if(scope.facts.publicNames.includes(name)){
   result.origins.set(scope.id+'#'+name,new Set(scope.evidence));active.delete(key);
   if(!result.incomplete&&exportCache.size<4096)exportCache.set(key,result);return result;
  }
  const explicit=scope.facts.publicUses.filter(use=>!use.wildcard&&use.name===name);
  // Rust explicit bindings shadow glob imports, including private bindings.
  if(!explicit.length&&scope.facts.names.includes(name)){active.delete(key);return result;}
  for(const use of explicit.length?explicit:scope.facts.publicUses){
   if(++exportWork>100000){result.incomplete=true;break;}
   if(!use.wildcard&&use.name!==name)continue;
   const parts=use.wildcard?use.path:use.path.slice(0,-1),targetName=use.wildcard?name:use.path.at(-1);
   const target=moduleFor(scope,parts,root);if(!target||!targetName){result.incomplete=true;continue;}
   const next=exported(target,targetName,root,active,budget);result.incomplete ||= next.incomplete;
   for(const [identity,evidence]of next.origins){const retained=result.origins.get(identity)??new Set<string>();for(const file of [...scope.evidence,...evidence])retained.add(file);result.origins.set(identity,retained);}
  }
  active.delete(key);
  // Do not persist a cycle/budget-dependent partial result as complete evidence.
  if(!result.incomplete&&exportCache.size<4096)exportCache.set(key,result);
  return result;
 };
 for(const [path,rows]of imports){
  const contexts=membership.get(path);if(contexts?.size!==1)continue;const [root,context]=[...contexts][0]!,tree=trees.get(root);if(!tree)continue;
  const names=new Set(tree.facts.names);
  for(const row of rows){
   const match=/^crate::((?:r#)?[A-Za-z_]\w*)$/u.exec(row.specifier);
   let target:string|undefined,evidence=new Set(context.evidence),uncertain=unsupportedMembership;
   // A plain module import is local only when the authenticated Cargo tree
   // identifies one lexical scope for this file and its exact declared child.
   // Inline scopes sharing a file remain ambiguous without source coordinates.
   const scopes=fileScopes.get(path),localScope=scopes?.size===1?[...scopes][0]:undefined;
   if(/^(?:r#)?[A-Za-z_]\w*$/u.test(row.specifier)&&localScope?.children.has(row.specifier.replace(/^r#/u,''))){
    const child=localScope.children.get(row.specifier.replace(/^r#/u,''));
    if(child){target=child.file;for(const file of child.evidence)evidence.add(file);uncertain ||= localScope.facts.membershipIncomplete||child.facts.membershipIncomplete;}
    else row.resolutionDiagnostics=[...(row.resolutionDiagnostics??[]),'A declared Rust child module has an ambiguous, custom-path, or unavailable source binding.'];
   } else if(match){const name=match[1]!.replace(/^r#/u,'');
    if(names.has(name)){target=root;uncertain ||= tree.facts.uncertainNames.includes(name);}
    else {const result=exported(tree,name,tree,new Set(),{left:4096});
     if(result.origins.size===1){target=root;for(const files of result.origins.values())for(const file of files)evidence.add(file);uncertain ||= result.incomplete;}
     else if(result.incomplete||result.origins.size>1)row.resolutionDiagnostics=[...(row.resolutionDiagnostics??[]),'Rust wildcard reexport binding is ambiguous, cyclic, private, or outside the observed source module closure.'];
    }
   } else if(/^crate::(?:(?:r#)?[A-Za-z_]\w*::)+$/u.test(row.specifier)){
    const parts=row.specifier.slice(7,-2).split('::').map(part=>part.replace(/^r#/u,'')),module=moduleFor(tree,parts,tree);
    if(module){target=module.file;for(const file of module.evidence)evidence.add(file);uncertain ||= module.facts.membershipIncomplete;}
   }
   if(!target)continue;
   row.candidates=[target];row.internal=true;
   if(uncertain)row.resolutionDiagnostics=[...(row.resolutionDiagnostics??[]),'An observed crate has custom attributes, unresolved exports, or bounded module syntax whose binding or crate membership remains unproven.'];
   row.resolutionEvidencePaths=[...new Set([...(row.resolutionEvidencePaths??[]),...evidence])].sort();
  }
 }
}
