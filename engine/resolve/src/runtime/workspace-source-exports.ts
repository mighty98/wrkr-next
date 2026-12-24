import {readFile} from 'node:fs/promises';
import {dirname,join,posix} from 'node:path';
import ts from 'typescript';

/** Compiler-declared source candidates, never runtime resolution. Both the
 * package-manager link and explicit output/source roots must agree. */
export function createWorkspaceSourceExportResolver(root:string, paths:readonly string[]) {
 const inventory=new Set(paths), cache=new Map<string,Promise<{path:string;manifest:Record<string,unknown>}[]>>();
 const compiledIncludes = new Map<string, Set<string> | null>();
 const read=(path:string)=>readFile(join(root,path),'utf8');
 async function packages(name:string){let found=cache.get(name);if(!found){found=(async()=>{const result=[];for(const path of paths.filter(p=>p==='package.json'||p.endsWith('/package.json'))){try{const manifest=JSON.parse(await read(path));if(manifest.name===name)result.push({path,manifest});}catch{}}return result;})();cache.set(name,found);}return found;}
 const unquote=(value:string)=>{const v=value.trim();return /^(['"]).*\1$/u.test(v)?v.slice(1,-1):v;};
 async function locked(importer:string,name:string,target:string,evidence:Set<string>){
   if(!inventory.has('pnpm-lock.yaml'))return false;
   let inImporters=false,current='',dependency='',versions:string[]=[];
   for(const line of (await read('pnpm-lock.yaml')).split(/\r?\n/u)){
     if(/^\S/u.test(line)){inImporters=line==='importers:';continue;}if(!inImporters)continue;
     const owner=/^  (\S.*):$/u.exec(line);if(owner){current=unquote(owner[1]!);dependency='';continue;}
     if(current!==importer)continue;
     const dep=/^      (\S.*):$/u.exec(line);if(dep){dependency=unquote(dep[1]!);continue;}
     if(dependency!==name)continue;const version=/^        version: (.+)$/u.exec(line);if(version)versions.push(unquote(version[1]!));
   }
   const unique=[...new Set(versions)];if(unique.length!==1||!unique[0]!.startsWith('link:'))return false;
   if(posix.normalize(posix.join(importer,unique[0]!.slice(5)))!==target)return false;
   evidence.add('pnpm-lock.yaml');return true;
 }
 return {async resolve(importerPath:string,specifier:string):Promise<{candidate:string;evidence:string[]}|null>{
   const name=specifier.startsWith('@')?specifier.split('/').slice(0,2).join('/'):specifier.split('/')[0]!;
   const matches=await packages(name);if(matches.length!==1)return null;const target=matches[0]!,targetDir=dirname(target.path);
   let directory=dirname(importerPath), importerManifest:string|null=null;
   while(true){const path=directory==='.'?'package.json':`${directory}/package.json`;if(inventory.has(path)){importerManifest=path;break;}if(directory==='.')break;directory=dirname(directory);}
   if(!importerManifest)return null;const caller=JSON.parse(await read(importerManifest));
   const declared=caller.dependencies?.[name]??caller.optionalDependencies?.[name]??caller.devDependencies?.[name];
   if(typeof declared!=='string'||!declared.startsWith('workspace:'))return null;
   const evidence=new Set([target.path,importerManifest]);if(!await locked(directory,name,targetDir,evidence))return null;
   const subpath=specifier===name?'.':`.${specifier.slice(name.length)}`;const exports=target.manifest.exports;
   let selection:unknown;
   if(exports!==undefined){selection=typeof exports==='object'&&exports!==null&&!Array.isArray(exports)&&Object.keys(exports).some(k=>k.startsWith('.'))?(exports as Record<string,unknown>)[subpath]:subpath==='.'?exports:undefined;}
   else if(subpath==='.')selection=[target.manifest.types,target.manifest.main].filter(Boolean);
   const values:string[]=[];const collect=(v:unknown)=>{if(typeof v==='string')values.push(v);else if(Array.isArray(v))v.forEach(collect);else if(v&&typeof v==='object')Object.values(v).forEach(collect);};collect(selection);if(!values.length)return null;
   const configPath=posix.join(targetDir,'tsconfig.json');if(!inventory.has(configPath))return null;const parsed=ts.parseConfigFileTextToJson(configPath,await read(configPath));if(parsed.error)return null;
   const options=parsed.config?.compilerOptions;if(typeof options?.rootDir!=='string'||typeof options?.outDir!=='string'||posix.isAbsolute(options.rootDir)||posix.isAbsolute(options.outDir)||(!Array.isArray(parsed.config.include)&&!Array.isArray(parsed.config.files)))return null;evidence.add(configPath);
   const {extends: ignoredExtends,...localConfig}=parsed.config;
   // The pinned source/config inventory is immutable for this resolver. A
   // package may serve hundreds of imports; do not rescan its source tree for
   // every caller/export subpath.
   if(!compiledIncludes.has(configPath)) {
     const compiled=ts.parseJsonConfigFileContent(localConfig,ts.sys,join(root,targetDir));
     compiledIncludes.set(configPath,compiled.errors.length?null:new Set(compiled.fileNames));
   }
   const included=compiledIncludes.get(configPath);if(!included)return null;
   const sourceRoot=posix.normalize(posix.join(targetDir,options.rootDir)),outputRoot=posix.normalize(posix.join(targetDir,options.outDir));
   if(sourceRoot.startsWith('../')||outputRoot.startsWith('../')||options.outFile)return null;
   const candidates=new Set<string>();
   for(const value of values){if(!value.startsWith('./')&&value.startsWith('/'))return null;const output=posix.normalize(posix.join(targetDir,value));if(!output.startsWith(`${outputRoot}/`))return null;const suffix=output.slice(outputRoot.length+1).replace(/(?:\.d)?\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/u,'');if(suffix===output.slice(outputRoot.length+1))return null;
     const possible=['.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs'].map(ext=>posix.join(sourceRoot,`${suffix}${ext}`)).filter(p=>inventory.has(p)&&included.has(join(root,p)));if(possible.length!==1)return null;candidates.add(possible[0]!);
   }
   return candidates.size===1?{candidate:[...candidates][0]!,evidence:[...evidence]}:null;
 }};
}
