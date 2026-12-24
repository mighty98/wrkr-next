import {provesRepositoryCompilerLock} from '@thewrkr/worlds-worker/build/compiler-lock-proof';
import { readFileSync } from 'node:fs';

const controlsSource = readFileSync(new URL(import.meta.resolve('@thewrkr/worlds-contracts/controls')), 'utf8').replace('import { createHash } from "node:crypto";', '').replace('export function createControls', 'function createControls');

/** A portable guest runner. Bindings apply only to the reviewed importer edge;
 * unrelated imports and the product entrypoint execute from the real image. */
export function buildControlledModuleInvocation(input) {
  if (!input || !Array.isArray(input.arguments) || !Array.isArray(input.boundaryBindings) || !input.controls || !Array.isArray(input.controls.ports)) throw new Error('Controlled module invocation is incomplete');
  return ['node', '-e', `const {createHash}=require("node:crypto");\n${controlsSource}\n${provesRepositoryCompilerLock.toString()}\n${createRepositoryHooks.toString()}\n${installCommonJsBridge.toString()}\n(${runControlledModule.toString()})(${JSON.stringify(input)}).catch(error=>{console.error(error);process.exitCode=1});`];
}

async function runControlledModule(input) {
  const { createHash } = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const { fileURLToPath, pathToFileURL } = require('node:url');
  const moduleApi = require('node:module');
  const {registerHooks,register}=moduleApi;
  const root = fs.realpathSync(process.cwd());
  const checked = (relative, expected) => {
    if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(/[\\/]/u).includes('..') || relative.includes('\0')) throw new Error('Invalid controlled module path');
    const resolved = fs.realpathSync(path.resolve(root, relative));
    if (!resolved.startsWith(root + path.sep)) throw new Error('Controlled module escapes repository root');
    const actual = 'sha256:' + createHash('sha256').update(fs.readFileSync(resolved)).digest('hex');
    if (actual !== (String(expected).startsWith('sha256:') ? expected : 'sha256:' + expected)) throw new Error('Controlled module source differs from reviewed source');
    return resolved;
  };
  const entrypoint = checked(input.path, input.entrypointDigest);
  const controls = createControls(input.controls);
  const groups = new Map();
  const portIds = new Set(input.controls.ports.map(port => port.id));
  for (const binding of input.boundaryBindings) {
    if (!binding || Object.keys(binding).some(key => !['importerPath','moduleSpecifier','exportName','controlId','sourceDigest'].includes(key)) || typeof binding.moduleSpecifier !== 'string' || !binding.moduleSpecifier || binding.moduleSpecifier.includes('\0') || !/^(?:default|[A-Za-z_$][\w$]*)$/u.test(binding.exportName) || !portIds.has(binding.controlId)) throw new Error('Invalid reviewed boundary binding');
    const importer = checked(binding.importerPath, binding.sourceDigest);
    const key = importer + '\0' + binding.moduleSpecifier;
    const group = groups.get(key) ?? { url: `worlds-control:${groups.size}`, bindings: [] };
    if (group.bindings.some(item => item.exportName === binding.exportName)) throw new Error('Duplicate reviewed boundary export');
    group.bindings.push(binding); groups.set(key, group);
  }
  const symbol = Symbol.for('worlds.controlled-module.controls');
  Object.defineProperty(globalThis, symbol, { value: controls, configurable: true });
  const virtual = new Map([...groups.values()].map(group => [group.url, group]));
  const needsHooks=groups.size>0||/\.[cm]?ts$/.test(input.path);
  let hooks,restoreCommonJs,legacyImplementation,activeImplementation;
  if(needsHooks){
    const data={root,entrypoint,typeScriptPolicy:input.typeScriptPolicy??'repository-compiler',sourceBuild:input.sourceBuild,compilerLockEvidence:input.compilerLockEvidence??[],groups:[...groups],virtual:[...virtual]};
    if(typeof registerHooks==='function'){
      const implementation=activeImplementation=createRepositoryHooks(data,require('node:module'),require('node:fs'),require('node:path'),require('node:url'));
      hooks=registerHooks({resolve(specifier,context,next){const selected=implementation.select(specifier,context);if(selected)return selected;try{return implementation.resolveEmitted?.(specifier,context,next)??next(specifier,context);}catch(error){return implementation.fallback(specifier,context,next,error);}},load(url,context,next){return implementation.load(url,context)??next(url,context);}});
    }else if(typeof register==='function'){
      legacyImplementation=createRepositoryHooks(data,moduleApi,fs,path,require('node:url'));
      restoreCommonJs=installCommonJsBridge(data,legacyImplementation,moduleApi,fs,path,require('node:url'),controls);
      const source=`import * as mod from 'node:module';import * as fs from 'node:fs';import * as path from 'node:path';import * as url from 'node:url';${provesRepositoryCompilerLock.toString()}const implementation=(${createRepositoryHooks.toString()})(${JSON.stringify(data)},mod,fs,path,url);export async function resolve(specifier,context,next){const selected=implementation.select(specifier,context);if(selected)return selected;try{return await next(specifier,context);}catch(error){return implementation.fallback(specifier,context,next,error);}}export async function load(url,context,next){return implementation.load(url,context)??await next(url,context);}`;
      register('data:text/javascript,'+encodeURIComponent(source),pathToFileURL(entrypoint).href);
    }else throw Error('Reviewed module requires compatible runtime loader hooks; use repository-owned build output on this Node version');
  }
  let completed = false, value = null, error = null;
  try {
    const entryUrl=pathToFileURL(entrypoint).href;
    let commonJs=false;
    if(legacyImplementation&&/\.[cm]?ts$/.test(entrypoint)){commonJs=entrypoint.endsWith('.cts');if(!entrypoint.endsWith('.mts')&&!commonJs){let directory=path.dirname(entrypoint);commonJs=true;while(directory===root||directory.startsWith(root+path.sep)){const manifest=path.join(directory,'package.json');if(fs.existsSync(manifest)){commonJs=JSON.parse(fs.readFileSync(manifest,'utf8')).type!=='module';break;}if(directory===root)break;directory=path.dirname(directory);}}}
    const product = commonJs ? moduleApi.createRequire(entrypoint)(entrypoint) : await import(entryUrl);
    if (typeof product[input.exportName] !== 'function') throw new Error('Reviewed module has no callable export');
    value = await product[input.exportName](...controls.hydrate(input.arguments));
    if (value === undefined) throw new Error('Controlled module result is not JSON');
    // Reject values JSON would silently erase or convert before evidence is sealed.
    JSON.stringify(value, (_key, item) => { if (typeof item === 'undefined' || typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint' || (typeof item === 'number' && !Number.isFinite(item))) throw new Error('Controlled module result is not JSON'); return item; });
    completed = true;
  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); value = null; }
  finally { try{hooks?.deregister();}finally{restoreCommonJs?.();delete globalThis[symbol];} }
  const audit = controls.audit();
  if (audit.pending.length) {
    completed = false;
    error = 'Product returned with unfinished controlled operations';
  }
  const result = { completed, value, error, control: audit };
  if(activeImplementation)process.stdout.write('\nWORLDS_COMPILATION='+JSON.stringify(activeImplementation.compilationEvidence())+'\n');
  process.stdout.write('\nWORLDS_RESULT=' + JSON.stringify(result) + '\n');
}

/** Same loader semantics for modern in-thread hooks and older asynchronous ESM
 * hooks. Virtual modules execute in the product realm, where controls live. */
function createRepositoryHooks(data,moduleApi,fs,path,urlApi){
 const {root,entrypoint}=data,groups=new Map(data.groups),virtual=new Map(data.virtual),{fileURLToPath,pathToFileURL}=urlApi;
 const importer=context=>{try{const file=context.parentURL?.startsWith('file:')?fs.realpathSync(fileURLToPath(context.parentURL)):null;return emittedSources.get(file)??file;}catch{return null;}};
 const evidence=new Map((data.compilerLockEvidence??[]).map(item=>[item.path,item.digest]));
 const readPinned=file=>{const relative=path.relative(root,file).split(path.sep).join('/'),expected=evidence.get(relative);if(!expected)return null;const bytes=fs.readFileSync(file),actual='sha256:'+moduleApi.createRequire(entrypoint)('node:crypto').createHash('sha256').update(bytes).digest('hex');if(actual!==expected)throw Error('Materialized compiler manifest or lock differs from admitted repository source');return bytes.toString('utf8');};
 const emissionRecords=new Map(),emittedSources=new Map(),indexedPackages=new Set(),nativeTransforms=new Map();
 const hash=bytes=>'sha256:'+moduleApi.createRequire(entrypoint)('node:crypto').createHash('sha256').update(bytes).digest('hex');
 const owned=file=>file===root||file.startsWith(root+path.sep);
 const emittedOutput=file=>{
  if(!data.sourceBuild||!/^sha256:[a-f0-9]{64}$/.test(data.sourceBuild.receiptDigest??'')||!/^sha256:[a-f0-9]{64}$/.test(data.sourceBuild.image??''))throw Error('API-less compiler requires an attested source-built image');
  let directory=path.dirname(file);while(directory!==root&&!fs.existsSync(path.join(directory,'package.json')))directory=path.dirname(directory);
  if(!indexedPackages.has(directory)){
   let entries=0,mapBytes=0;const walk=dir=>{for(const item of fs.readdirSync(dir,{withFileTypes:true})){if(++entries>100000)throw Error('Emitted source-map discovery exceeds owned package bound');if(item.isSymbolicLink()||['node_modules','.git'].includes(item.name))continue;const candidate=path.join(dir,item.name);if(item.isDirectory()){walk(candidate);continue;}if(!item.isFile()||!/(?<!\.d)\.[cm]?js\.map$/.test(item.name))continue;const size=fs.statSync(candidate).size;if(size>4*1024*1024||(mapBytes+=size)>64*1024*1024)throw Error('Emitted source-map bytes exceed owned package bound');let map;try{map=JSON.parse(fs.readFileSync(candidate,'utf8'));}catch{continue;}if(map.version!==3||!Array.isArray(map.sources)||map.sources.length!==1||typeof map.sources[0]!=='string'||typeof map.mappings!=='string'||map.sourceRoot&&typeof map.sourceRoot!=='string')continue;if(/^[a-z]+:/i.test(map.sources[0])||path.isAbsolute(map.sources[0])||/^[a-z]+:/i.test(map.sourceRoot??'')||path.isAbsolute(map.sourceRoot??''))continue;const sourcePath=path.resolve(path.dirname(candidate),map.sourceRoot??'',map.sources[0]),outputPath=candidate.slice(0,-4);if(!owned(sourcePath)||!fs.existsSync(sourcePath)||!fs.existsSync(outputPath))continue;const actualSource=fs.realpathSync(sourcePath),actualOutput=fs.realpathSync(outputPath),actualMap=fs.realpathSync(candidate);if(!owned(actualSource)||!owned(actualOutput)||!owned(actualMap))throw Error('Emitted source mapping escapes source-built image root');if(map.file&&path.resolve(path.dirname(candidate),map.file)!==actualOutput)continue;const sourceBytes=fs.readFileSync(actualSource),outputBytes=fs.readFileSync(actualOutput),mapContent=fs.readFileSync(actualMap);if(map.sourcesContent&&(map.sourcesContent.length!==1||map.sourcesContent[0]!==sourceBytes.toString('utf8')))throw Error('Emitted source-map content differs from retained source');const links=[...outputBytes.toString('utf8').matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s]+)/g)];if(links.length!==1||path.resolve(path.dirname(actualOutput),links[0][1])!==actualMap)continue;const record={sourcePath:actualSource,outputPath:actualOutput,mapPath:actualMap,sourceDigest:hash(sourceBytes),outputDigest:hash(outputBytes),mapDigest:hash(mapContent)};const previous=emissionRecords.get(actualSource);if(previous&&previous.outputPath!==actualOutput)emissionRecords.set(actualSource,{ambiguous:true});else emissionRecords.set(actualSource,record);emittedSources.set(actualOutput,actualSource);}};walk(directory);indexedPackages.add(directory);
  }
  const record=emissionRecords.get(fs.realpathSync(file));if(!record||record.ambiguous)throw Error('Source-built compiler output has no unique source-map ownership');
  const sourceBytes=fs.readFileSync(record.sourcePath),outputBytes=fs.readFileSync(record.outputPath),mapBytes=fs.readFileSync(record.mapPath);if(hash(sourceBytes)!==record.sourceDigest||hash(outputBytes)!==record.outputDigest||hash(mapBytes)!==record.mapDigest)throw Error('Attested emitted module changed during execution');record.used=true;return outputBytes.toString('utf8');
 };
 // TypeScript 7 intentionally exposes only a small stable module surface.  Its
 // repository-pinned `tsc` binary remains the supported synchronous compiler,
 // so use it rather than treating a missing legacy JS API as a source-map-only
 // repository.  The emitted tree is private to this invocation and every
 // module still needs an exact source-map binding before the loader may use it.
 const emittedOutputFromCompilerCli=(file,compiler)=>{
  const source=fs.realpathSync(file),existing=emissionRecords.get(source);if(existing&&!existing.ambiguous)return fs.readFileSync(existing.outputPath,'utf8');
  const key=compiler.configPath??source;if(!cliEmissionRoots.has(key)){
   const childProcess=moduleApi.createRequire(entrypoint)('node:child_process'),os=moduleApi.createRequire(entrypoint)('node:os');
   const outputDirectory=fs.mkdtempSync(path.join(os.tmpdir(),'worlds-tsc-'));
   const compilerRoot=path.dirname(moduleApi.createRequire(entrypoint).resolve('typescript/package.json'));
   const compilerBin=path.join(compilerRoot,'bin','tsc');
   const args=[compilerBin];
   if(compiler.configPath)args.push('--project',compiler.configPath);else args.push('--ignoreConfig',source,'--target','esnext','--module','nodenext','--moduleResolution','nodenext');
   args.push('--outDir',outputDirectory,'--declaration','false','--declarationMap','false','--emitDeclarationOnly','false','--noEmit','false','--noEmitOnError','true','--incremental','false','--composite','false','--sourceMap','true','--inlineSourceMap','false','--inlineSources','true','--pretty','false');
   const run=childProcess.spawnSync(process.execPath,args,{cwd:manifestDirectory??root,encoding:'utf8',timeout:60000,maxBuffer:1024*1024,windowsHide:true});
   if(run.error)throw Error('Repository-pinned TypeScript compiler could not start: '+run.error.message);
   if(run.signal||run.status!==0)throw Error('Repository-pinned TypeScript compiler rejected bounded source emission');
   let entries=0,mapBytes=0,outputBytes=0;const walk=dir=>{for(const item of fs.readdirSync(dir,{withFileTypes:true})){if(++entries>100000)throw Error('Repository compiler output exceeds runtime file bound');if(item.isSymbolicLink())throw Error('Repository compiler emitted symbolic link');const candidate=path.join(dir,item.name);if(item.isDirectory()){walk(candidate);continue;}if(!item.isFile()||!/(?<!\.d)\.[cm]?js\.map$/.test(item.name))continue;const size=fs.statSync(candidate).size;if(size>4*1024*1024||(mapBytes+=size)>64*1024*1024)throw Error('Repository compiler source maps exceed runtime bound');let map;try{map=JSON.parse(fs.readFileSync(candidate,'utf8'));}catch{continue;}if(map.version!==3||!Array.isArray(map.sources)||map.sources.length!==1||typeof map.sources[0]!=='string'||typeof map.mappings!=='string'||map.sourceRoot&&typeof map.sourceRoot!=='string')continue;if(/^[a-z]+:/i.test(map.sources[0])||path.isAbsolute(map.sources[0])||/^[a-z]+:/i.test(map.sourceRoot??'')||path.isAbsolute(map.sourceRoot??''))continue;const sourcePath=path.resolve(path.dirname(candidate),map.sourceRoot??'',map.sources[0]),outputPath=candidate.slice(0,-4);if(!owned(sourcePath)||!fs.existsSync(sourcePath)||!fs.existsSync(outputPath))continue;const actualSource=fs.realpathSync(sourcePath),actualOutput=fs.realpathSync(outputPath),actualMap=fs.realpathSync(candidate);if(!owned(actualSource)||!actualOutput.startsWith(outputDirectory+path.sep)||!actualMap.startsWith(outputDirectory+path.sep))throw Error('Repository compiler output escapes its private emission directory');if(map.file&&path.resolve(path.dirname(candidate),map.file)!==actualOutput)continue;const sourceBytes=fs.readFileSync(actualSource),outputBytesValue=fs.readFileSync(actualOutput),mapContent=fs.readFileSync(actualMap);if((outputBytes+=outputBytesValue.length)>32*1024*1024)throw Error('Repository compiler output bytes exceed runtime bound');if(map.sourcesContent&&(map.sourcesContent.length!==1||map.sourcesContent[0]!==sourceBytes.toString('utf8')))throw Error('Repository compiler source map differs from retained source');const links=[...outputBytesValue.toString('utf8').matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s]+)/g)];if(links.length!==1||path.resolve(path.dirname(actualOutput),links[0][1])!==actualMap)continue;const record={sourcePath:actualSource,outputPath:actualOutput,mapPath:actualMap,sourceDigest:hash(sourceBytes),outputDigest:hash(outputBytesValue),mapDigest:hash(mapContent)};const previous=emissionRecords.get(actualSource);if(previous&&previous.outputPath!==actualOutput)emissionRecords.set(actualSource,{ambiguous:true});else emissionRecords.set(actualSource,record);emittedSources.set(actualOutput,actualSource);}};walk(outputDirectory);cliEmissionRoots.set(key,outputDirectory);
  }
  const record=emissionRecords.get(source);if(!record||record.ambiguous)throw Error('Repository-pinned TypeScript compiler produced no unique source-map ownership');const sourceBytes=fs.readFileSync(record.sourcePath),outputBytes=fs.readFileSync(record.outputPath),mapBytes=fs.readFileSync(record.mapPath);if(hash(sourceBytes)!==record.sourceDigest||hash(outputBytes)!==record.outputDigest||hash(mapBytes)!==record.mapDigest)throw Error('Repository compiler output changed during execution');record.used=true;return outputBytes.toString('utf8');
 };

 let compiler;const compilers=new Map();
 const configurationFor=file=>{let directory=path.dirname(file);while(directory===root||directory.startsWith(root+path.sep)){const candidate=path.join(directory,'tsconfig.json');if(fs.existsSync(candidate))return candidate;if(directory===root)break;directory=path.dirname(directory);}return null;};
 const transform=(file,source)=>{
  if((data.typeScriptPolicy==='admitted-native'||data.typeScriptPolicy==='native-when-supported')&&typeof moduleApi.stripTypeScriptTypes==='function'){
   try{const output=moduleApi.stripTypeScriptTypes(source,{mode:'transform',sourceUrl:file}),actual=fs.realpathSync(file);nativeTransforms.set(actual,{sourcePath:actual,sourceDigest:hash(fs.readFileSync(actual)),outputDigest:hash(Buffer.from(output))});return output;}catch(error){if(data.typeScriptPolicy==='admitted-native')throw error;}
  }
  const configKey=configurationFor(file)??path.dirname(file);compiler=compilers.get(configKey);
  if(!compiler){
   const require=moduleApi.createRequire(file);let resolved;
   try{resolved=require.resolve('typescript');}catch{throw Error('TypeScript source requires the repository-pinned TypeScript compiler on this Node runtime');}
   const ts=require(resolved),compilerPackage=require('typescript/package.json');const hasCompilerApi=['findConfigFile','readConfigFile','parseJsonConfigFileContent','transpileModule'].every(name=>typeof ts[name]==='function');let directory=path.dirname(file),declaration,manifestDirectory;
   while(directory===root||directory.startsWith(root+path.sep)){const manifest=path.join(directory,'package.json');if(fs.existsSync(manifest)){const packageJson=JSON.parse(fs.readFileSync(manifest,'utf8'));const version=packageJson.devDependencies?.typescript??packageJson.dependencies?.typescript;if(version){declaration=version;manifestDirectory=directory;break;}}if(directory===root)break;directory=path.dirname(directory);}
   if(evidence.size&&manifestDirectory&&!readPinned(path.join(manifestDirectory,'package.json')))throw Error('Compiler declaration has no admitted source evidence');
   let pinned=declaration===compilerPackage.version,lockKind=null;directory=manifestDirectory;
   if(!pinned){const kinds=new Set();let cursor=manifestDirectory;while(cursor&&(cursor===root||cursor.startsWith(root+path.sep))){const manifest=path.join(cursor,'package.json');if(fs.existsSync(manifest)){const text=evidence.size?readPinned(manifest):fs.readFileSync(manifest,'utf8');if(text){const declared=JSON.parse(text).packageManager;if(declared&&!lockKind){const match=/^(npm|pnpm|yarn)@/.exec(declared);if(!match)throw Error('Repository package manager lock format is outside compiler proof support');lockKind=match[1];}}}for(const [name,kind]of [['pnpm-lock.yaml','pnpm'],['yarn.lock','yarn'],['package-lock.json','npm'],['npm-shrinkwrap.json','npm']])if(fs.existsSync(path.join(cursor,name))&&(!evidence.size||evidence.has(path.relative(root,path.join(cursor,name)).split(path.sep).join('/'))))kinds.add(kind);if(cursor===root)break;cursor=path.dirname(cursor);}if(!lockKind){if(kinds.size!==1)throw Error('Compiler requires one unambiguous admitted package-manager lock');lockKind=[...kinds][0];}}

   while(!pinned&&directory&&(directory===root||directory.startsWith(root+path.sep))){for(const [name,kind]of [['pnpm-lock.yaml','pnpm'],['yarn.lock','yarn'],['npm-shrinkwrap.json','npm'],['package-lock.json','npm']]){if(kind!==lockKind||name==='package-lock.json'&&fs.existsSync(path.join(directory,'npm-shrinkwrap.json')))continue;const lock=path.join(directory,name);if(!fs.existsSync(lock))continue;const text=evidence.size?readPinned(lock):fs.readFileSync(lock,'utf8');if(text===null)continue;if(kind==='npm'){const json=JSON.parse(text),relative=path.relative(directory,path.dirname(require.resolve('typescript/package.json'))).split(path.sep).join('/');pinned=json.packages?.[relative]?.version===compilerPackage.version||json.dependencies?.typescript?.version===compilerPackage.version;}else pinned=provesRepositoryCompilerLock({kind,text,importer:path.relative(directory,manifestDirectory).split(path.sep).join('/')||'.',declaration,version:compilerPackage.version});if(pinned)break;}if(directory===root)break;directory=path.dirname(directory);}
   if(!declaration||!pinned)throw Error('Installed TypeScript compiler is not bound to an exact repository declaration or admitted package lock entry');
   if(!hasCompilerApi){if(typeof moduleApi.registerHooks!=='function')throw Error('Attested emitted modules require source-aware synchronous runtime hooks');compiler={ts,options:{},apiLess:true,version:compilerPackage.version};compilers.set(configKey,compiler);return emittedOutput(file);}
   const configPath=ts.findConfigFile(path.dirname(file),fs.existsSync);let options={},fileNames=[file],projectReferences;
   if(configPath){if(configPath!==root&&!configPath.startsWith(root+path.sep))throw Error('TypeScript config escapes repository');const parsed=ts.readConfigFile(configPath,ts.sys.readFile);if(parsed.error)throw Error('Repository TypeScript config cannot be read');const converted=ts.parseJsonConfigFileContent(parsed.config,ts.sys,path.dirname(configPath));if(converted.errors.some(e=>e.code!==18003))throw Error('Repository TypeScript config has unsupported diagnostics');options=converted.options;fileNames=converted.fileNames;projectReferences=converted.projectReferences;}
   if(options.plugins?.length||options.jsx===ts.JsxEmit.Preserve)throw Error('Repository compiler plugins or preserved JSX require the declared runtime loader');
   compiler={ts,options,fileNames,projectReferences,outputs:null};compilers.set(configKey,compiler);
  }
  if(compiler.apiLess)return emittedOutput(file);
  const {ts,options}=compiler;
  if(options.paths||options.baseUrl||options.emitDecoratorMetadata||(options.experimentalDecorators&&!options.isolatedModules)||options.module===ts.ModuleKind.CommonJS||options.jsx||/\.cts$/.test(file)){emitRepositoryProgram();const output=compiler.outputs.get(fs.realpathSync(file));if(!output)throw Error('Pinned compiler did not emit a verified output for requested source');return output.source;}
  const result=ts.transpileModule(source,{fileName:file,compilerOptions:{...options,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,declaration:false,declarationMap:false,emitDeclarationOnly:false,composite:false,incremental:false,sourceMap:false,inlineSourceMap:false},reportDiagnostics:true});
  if(result.diagnostics?.some(e=>e.category===ts.DiagnosticCategory.Error))throw Error('Repository compiler could not independently transform this source module');return result.outputText;
 };
 const emitRepositoryProgram=()=>{
  if(compiler.outputs)return;
  const {ts,options,fileNames,projectReferences}=compiler;if(typeof ts.createProgram!=='function'||typeof ts.createCompilerHost!=='function')throw Error('Pinned compiler has no supported program emitter');
  if(fileNames.length>2048)throw Error('Repository compiler input count exceeds runtime bound');
  const configured={...options,outDir:path.join(root,'.worlds-runtime-emission'),outFile:undefined,noEmit:false,noEmitOnError:true,declaration:false,declarationMap:false,emitDeclarationOnly:false,incremental:false,composite:false,sourceMap:true,inlineSourceMap:false,inlineSources:true,sourceRoot:undefined};
  const host=ts.createCompilerHost(configured),emitted=new Map(),maps=new Map();let inputBytes=0,outputBytes=0;const originalRead=host.readFile;
  host.readFile=file=>{const value=originalRead(file);if(value!==undefined){inputBytes+=Buffer.byteLength(value);if(inputBytes>64*1024*1024)throw Error('Repository compiler input bytes exceed runtime bound');}return value;};
  host.writeFile=(name,text,_bom,_error,sources)=>{outputBytes+=Buffer.byteLength(text);if(outputBytes>32*1024*1024)throw Error('Repository compiler output bytes exceed runtime bound');if(name.endsWith('.map'))maps.set(name.slice(0,-4),JSON.parse(text));else if(/\.[cm]?js$/.test(name)){if(sources?.length!==1)throw Error('Compiler output has ambiguous source provenance');const source=fs.realpathSync(sources[0].fileName);if(!source.startsWith(root+path.sep)||sources[0].text!==fs.readFileSync(source,'utf8'))throw Error('Compiler output source differs from retained source');emitted.set(name,{path:source,source:text,format:sources[0].impliedNodeFormat===ts.ModuleKind.CommonJS||configured.module===ts.ModuleKind.CommonJS||source.endsWith('.cts')?'commonjs':'module'});}};
  const program=ts.createProgram({rootNames:fileNames,options:configured,projectReferences,host}),diagnostics=ts.getPreEmitDiagnostics(program);if(diagnostics.some(item=>item.category===ts.DiagnosticCategory.Error))throw Error('Repository compiler rejected project: '+diagnostics.filter(item=>item.category===ts.DiagnosticCategory.Error).slice(0,4).map(item=>item.code+': '+ts.flattenDiagnosticMessageText(item.messageText,' ')).join('; '));
  const result=program.emit();if(result.emitSkipped||result.diagnostics.some(item=>item.category===ts.DiagnosticCategory.Error))throw Error('Repository compiler did not complete output emission');
  const outputs=new Map();for(const [name,item]of emitted){const map=maps.get(name);if(map?.sources?.length!==1||map?.sourcesContent?.length!==1||map.sourcesContent[0]!==fs.readFileSync(item.path,'utf8'))throw Error('Compiler source map does not bind exact retained source');outputs.set(item.path,item);}compiler.outputs=outputs;
 };
 return {
  compilationEvidence(){return {kind:'SourceBuildAttestedModuleEmissions',sourceBuild:data.sourceBuild,modules:[...emissionRecords.values()].filter(record=>record.used).map(record=>({sourcePath:path.relative(root,record.sourcePath),outputPath:path.relative(root,record.outputPath),mapPath:path.relative(root,record.mapPath),sourceDigest:record.sourceDigest,outputDigest:record.outputDigest,mapDigest:record.mapDigest})),nativeModules:[...nativeTransforms.values()].map(record=>({sourcePath:path.relative(root,record.sourcePath),sourceDigest:record.sourceDigest,outputDigest:record.outputDigest}))};},
  resolveEmitted(specifier,context,next){if(!data.sourceBuild)return null;const resolved=next(specifier,context);if(!resolved.url?.startsWith('file:'))return resolved;const file=fileURLToPath(resolved.url);if(/\.[cm]?ts$/.test(file)&&owned(file)){let ts;try{ts=moduleApi.createRequire(file)('typescript');}catch{return resolved;}if(typeof ts.transpileModule!=='function'){transform(file,fs.readFileSync(file,'utf8'));const record=emissionRecords.get(fs.realpathSync(file));if(record?.used)return next(pathToFileURL(record.outputPath).href,context);}}return resolved;},
  select(specifier,context){const parent=importer(context),group=parent&&groups.get(parent+'\0'+specifier);return group?{url:group.url,shortCircuit:true}:null;},
  fallback(specifier,context,next,error){const parent=importer(context);if(parent&&!specifier.startsWith('.')&&!specifier.startsWith('node:')&&['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error?.code)){if(!compiler&&/\.[cm]?ts$/.test(parent)){try{transform(parent,fs.readFileSync(parent,'utf8'));}catch{}}if(compiler&&(compiler.options.paths||compiler.options.baseUrl)){const found=compiler.ts.resolveModuleName(specifier,parent,compiler.options,compiler.ts.sys).resolvedModule?.resolvedFileName;if(found&&!/\.d\.[cm]?ts$/.test(found)&&found.startsWith(root+path.sep)){emitRepositoryProgram();if(compiler.outputs.has(fs.realpathSync(found)))return next(pathToFileURL(found).href,context);}}}const extension={'.js':'.ts','.mjs':'.mts','.cjs':'.cts'}[path.extname(specifier)];if(!['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error?.code)||!parent||!extension||!specifier.startsWith('.'))throw error;const candidate=path.resolve(path.dirname(parent),specifier.slice(0,-path.extname(specifier).length)+extension);if(!candidate.startsWith(root+path.sep)||!fs.existsSync(candidate))throw error;return next(pathToFileURL(candidate).href,context);},
  load(url,context){const group=virtual.get(url);if(group){const source=group.bindings.map((binding,index)=>`const b${index}=globalThis[Symbol.for('worlds.controlled-module.controls')].hydrate({$control:${JSON.stringify(binding.controlId)}});export {b${index} as ${binding.exportName}};`).join('\n');return {format:'module',source,shortCircuit:true};}if(!url.startsWith('file:'))return null;const file=fileURLToPath(url);if(emittedSources.has(file)){emittedOutput(emittedSources.get(file));return null;}if(!/\.[cm]?ts$/.test(file))return null;if(!file.startsWith(root+path.sep))throw Error('TypeScript source escapes repository');const stat=fs.statSync(file);if(stat.size>4*1024*1024)throw Error('TypeScript source exceeds runtime transform bound');const source=transform(file,fs.readFileSync(file,'utf8'));return {format:compiler?.outputs?.get(fs.realpathSync(file))?.format??(file.endsWith('.cts')||(compiler&&compiler.options.module===compiler.ts.ModuleKind.CommonJS)?'commonjs':'module'),source,shortCircuit:true};}
 };
}

/** Older Node synchronous require() bypasses asynchronous ESM loaders. Scope
 * the compatibility bridge to the exact retained source tree and restore it. */
function installCommonJsBridge(data,implementation,Module,fs,path,urlApi,controls){
 const groups=new Map(data.groups),{root}=data,{pathToFileURL,fileURLToPath}=urlApi;
 const realParent=parent=>{try{const name=fs.realpathSync(parent?.filename??'');return name.startsWith(root+path.sep)?name:null;}catch{return null;}};
 const originalLoad=Module._load,originalResolve=Module._resolveFilename,extensions=new Map(['.ts','.cts'].map(extension=>[extension,Module._extensions[extension]]));
 const load=function(specifier,parent,...rest){const file=realParent(parent),group=file&&groups.get(file+'\0'+specifier);if(group){const result={};for(const binding of group.bindings)Object.defineProperty(result,binding.exportName,{value:controls.hydrate({$control:binding.controlId}),enumerable:true});return Object.freeze(result);}return originalLoad.call(this,specifier,parent,...rest);};
 const resolve=function(specifier,parent,...rest){try{return originalResolve.call(this,specifier,parent,...rest);}catch(error){const file=realParent(parent);if(!file||typeof specifier!=='string'||specifier.startsWith('node:'))throw error;const resolved=implementation.fallback(specifier,{parentURL:pathToFileURL(file).href},value=>fileURLToPath(value),error);if(typeof resolved!=='string'||!resolved.startsWith(root+path.sep))throw error;return resolved;}};
 const handlers=new Map();for(const [extension,previous]of extensions){const handler=(product,file)=>{const actual=fs.realpathSync(file);if(!actual.startsWith(root+path.sep)){if(previous)return previous(product,file);throw Error('Unowned TypeScript require is outside repository compiler scope');}const result=implementation.load(pathToFileURL(actual).href,{});if(result?.format!=='commonjs')throw Error('CommonJS require cannot substitute an ESM source module');product._compile(result.source,file);};handlers.set(extension,handler);Module._extensions[extension]=handler;}
 Module._load=load;Module._resolveFilename=resolve;
 return ()=>{if(Module._load===load)Module._load=originalLoad;if(Module._resolveFilename===resolve)Module._resolveFilename=originalResolve;for(const [extension,previous]of extensions)if(Module._extensions[extension]===handlers.get(extension)){if(previous)Module._extensions[extension]=previous;else delete Module._extensions[extension];}};
}
