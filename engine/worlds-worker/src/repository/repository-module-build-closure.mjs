import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {parse,parseExpression} from '@babel/parser';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {assertControlledImportEdges} from '@thewrkr/worlds-worker/core/controlled-imports';

const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
function configuration(text) {
  const value=parseExpression(`(${text})`);
  function decode(node){
    if(node.type==='ObjectExpression')return Object.fromEntries(node.properties.map(p=>{if(p.type!=='ObjectProperty'||p.computed)throw Error('Nonliteral configuration');return [p.key.name??p.key.value,decode(p.value)];}));
    if(node.type==='ArrayExpression')return node.elements.map(decode);
    if(['StringLiteral','NumericLiteral','BooleanLiteral'].includes(node.type))return node.value;
    if(node.type==='NullLiteral')return null;
    throw Error('Nonliteral configuration');
  }
  return decode(value);
}
/** Optional source-invocation optimization. Unknown import/build semantics keep
 * the existing complete repository build; this policy never invents substitutes. */
const closureCache=new Map();
export function compileRepositoryModuleBuildClosure(input) {
  const boundaryBindings=(input.boundaryBindings??[]).map(({importerPath,moduleSpecifier,exportName,sourceDigest})=>({importerPath,moduleSpecifier,exportName,sourceDigest})).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  input={repository:input.repository,revision:input.revision,entryPath:input.entryPath,boundaryBindings};
  const immutable=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.revision??'');
  const key=immutable?digest({...input,repository:path.resolve(input.repository)}):null;
  if(key&&closureCache.has(key))return structuredClone(closureCache.get(key));
  const result=compileClosure(input);
  if(key){if(closureCache.size>=4)closureCache.delete(closureCache.keys().next().value);closureCache.set(key,structuredClone(result));}
  return result;
}
function compileClosure({repository,revision,entryPath,boundaryBindings=[]}) {
  try {
    const tracked=new Set(execFileSync('git',['-C',repository,'ls-tree','-r','--name-only','-z',revision],{encoding:'utf8',maxBuffer:32*1024**2}).split('\0').filter(Boolean));
    const contents=new Map(),evidence=new Map();let sourceBytes=0;
    // One committed source file may exceed 1 MiB while the entire reviewed
    // closure still fits the existing 16 MiB aggregate source budget.
    const read=file=>{if(!tracked.has(file))throw Error(`Uncommitted source ${file}`);if(!contents.has(file)){let loaded;try{loaded=execFileSync('git',['-C',repository,'show',`${revision}:${file}`],{encoding:'utf8',maxBuffer:16*1024**2});}catch(error){if(error.code==='ENOBUFS')throw Error(`Git source read bound exceeded: ${file}`);throw error;}sourceBytes+=Buffer.byteLength(loaded);if(sourceBytes>16*1024**2)throw Error('Source closure byte bound exceeded');contents.set(file,loaded);}const text=contents.get(file);evidence.set(file,sha(text));return text;};
    const manifests=[...tracked].filter(file=>/(^|\/)package\.json$/.test(file)&&!file.includes('node_modules/'));
    if(manifests.length>1500)throw Error('Workspace manifest bound exceeded');
    const packages=new Map();
    for(const file of manifests){let json;try{json=JSON.parse(read(file));}catch{continue;}if(typeof json.name!=='string')continue;const list=packages.get(json.name)??[];list.push({file,root:path.posix.dirname(file),json});packages.set(json.name,list);}
    // Only manifests actually used to resolve source become proof evidence.
    evidence.clear();
    const owners=[...packages.values()].flat().filter(p=>p.root==='.'||entryPath.startsWith(p.root+'/')).sort((a,b)=>b.root.length-a.root.length);
    const owner=owners[0];if(!owner)throw Error('No source package');read(owner.file);
    const selected=new Set(),externalImports=new Set(),visited=new Set(),queue=[entryPath],excluded=[];
    const local=file=>{const candidates=[file,...(/\.js$/.test(file)?[file.slice(0,-3)+'.ts']:[]),...(/\.mjs$/.test(file)?[file.slice(0,-4)+'.mts']:[]),...(/\.cjs$/.test(file)?[file.slice(0,-4)+'.cts']:[])];return candidates.find(candidate=>tracked.has(candidate));};
    function exported(pkg,specifier){
      const suffix=specifier===pkg.json.name?'.':'./'+specifier.slice(pkg.json.name.length+1);
      let target=pkg.json.exports;
      let capture=null;
      if(target&&typeof target==='object'&&Object.keys(target).some(key=>key.startsWith('.'))){
        if(Object.hasOwn(target,suffix))target=target[suffix];
        else {
          const matches=Object.keys(target).filter(key=>key.startsWith('./')&&key.indexOf('*')===key.lastIndexOf('*')&&key.includes('*')).map(key=>{
            const [prefix,ending]=key.split('*');
            return suffix.startsWith(prefix)&&suffix.endsWith(ending)&&suffix.length>=prefix.length+ending.length?{key,capture:suffix.slice(prefix.length,suffix.length-ending.length)}:null;
          }).filter(Boolean);
          // A single literal substitution is provable. Competing wildcard
          // patterns have Node-specific precedence and keep the full build.
          if(matches.length!==1)throw Error(`Ambiguous package export ${pkg.json.name}:${specifier}`);
          capture=matches[0].capture;
          if(capture.split('/').some(segment=>!segment||segment==='.'||segment==='..')||capture.includes('\\'))throw Error('Package export wildcard has unsafe path segments');
          target=target[matches[0].key];
        }
      }
      if(target&&typeof target==='object'&&!Array.isArray(target))target=target.node??target.import??target.default;
      if(target&&typeof target==='object'&&!Array.isArray(target))target=target.import??target.default;
      if(target===undefined&&!pkg.json.exports)target=suffix==='.'?pkg.json.main:suffix;
      if(typeof target!=='string'||!target.startsWith('./')||target.split('*').length!==(capture===null?1:2))throw Error(`Ambiguous package export ${pkg.json.name}:${specifier}`);
      if(capture!==null)target=target.replace('*',capture);
      const output=path.posix.normalize(path.posix.join(pkg.root,target));
      if(pkg.root!=='.'&&!output.startsWith(pkg.root+'/'))throw Error('Package export escapes its workspace root');
      if(tracked.has(output))return output;
      const configPath=path.posix.join(pkg.root,'tsconfig.json');
      const config=configuration(read(configPath));const {rootDir,outDir}=config.compilerOptions??{};
      if(typeof rootDir!=='string'||typeof outDir!=='string')throw Error('No explicit source/output mapping');
      const prefix=path.posix.normalize(path.posix.join(pkg.root,outDir))+'/';
      if(!output.startsWith(prefix))throw Error('Package export outside compiler output');
      const source=path.posix.join(pkg.root,rootDir,output.slice(prefix.length));
      return local(source); // Missing source is generated by the retained package build.
    }
    while(queue.length){
      const file=queue.shift();if(visited.has(file))continue;if(visited.size>=1024)throw Error('Source import closure bound exceeded');visited.add(file);
      const text=read(file);if(file.endsWith('.json'))continue;
      if(!/\.[cm]?[jt]s$/.test(file))throw Error('Non-JavaScript source dependency');
      const ast=parse(text,{sourceType:'unambiguous',createImportExpressions:true,plugins:['typescript']});
      const bindings=boundaryBindings.filter(b=>b.importerPath===file);
      for(const binding of bindings)if(binding.sourceDigest!==sha(text))throw Error('Boundary source drift');
      assertControlledImportEdges(text,file,bindings);
      const imports=[];
      function visit(node){if(!node||typeof node!=='object')return;
        if(node.type==='Decorator')throw Error('Compiler-specific decorator semantics');
        if(['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration'].includes(node.type)&&node.source&&node.importKind!=='type'&&node.exportKind!=='type'){
          if(node.type!=='ImportDeclaration'||!node.specifiers.length||node.specifiers.some(s=>s.importKind!=='type'))imports.push(node.source.value);
        }
        if(node.type==='ImportExpression'||node.type==='CallExpression'&&node.callee?.type==='Import'){
          const source=node.type==='ImportExpression'?node.source:node.arguments?.[0];
          if(source?.type!=='StringLiteral')throw Error(`Nonliteral dynamic import needs full build: ${file}:${node.loc?.start.line??'?'}`);
          imports.push(source.value);
        }
        if(node.type==='CallExpression'&&node.callee?.type==='Identifier'&&node.callee.name==='require')throw Error(`CommonJS source closure needs full build: ${file}:${node.loc?.start.line??'?'}`);
        for(const child of Object.values(node))if(Array.isArray(child))child.forEach(visit);else if(child&&typeof child==='object')visit(child);
      }
      visit(ast.program);
      for(const specifier of new Set(imports)){
        if(bindings.some(b=>b.moduleSpecifier===specifier)){excluded.push({importerPath:file,moduleSpecifier:specifier,sourceDigest:sha(text)});continue;}
        if(specifier.startsWith('.')){const resolved=local(path.posix.normalize(path.posix.join(path.posix.dirname(file),specifier)));if(!resolved)throw Error('Unresolved local source dependency');queue.push(resolved);continue;}
        if(specifier.startsWith('node:'))continue;
        const name=specifier.startsWith('@')?specifier.split('/').slice(0,2).join('/'):specifier.split('/')[0];
        const matches=packages.get(name);if(!matches){externalImports.add(specifier);continue;}if(matches.length!==1)throw Error('Ambiguous workspace package');
        const pkg=matches[0];read(pkg.file);const importerOwner=[...packages.values()].flat().filter(p=>p.root==='.'||file.startsWith(p.root+'/')).sort((a,b)=>b.root.length-a.root.length)[0];if(!importerOwner)throw Error('Importer package ownership unavailable');read(importerOwner.file);const dependency={...importerOwner.json.devDependencies,...importerOwner.json.peerDependencies,...importerOwner.json.optionalDependencies,...importerOwner.json.dependencies}[name];if(typeof dependency!=='string'||!dependency.startsWith('workspace:'))throw Error('Workspace dependency is not explicitly linked');if(pkg.root===owner.root)throw Error('Entrypoint package self-import requires full build');
        if(!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name)||typeof pkg.json.scripts?.build!=='string')throw Error('Workspace build prerequisite unavailable');
        selected.add(name);const mapped=exported(pkg,specifier);if(mapped)queue.push(mapped);
      }
    }
    const body={kind:'RepositoryModuleBuildClosure',version:3,sourceCommit:revision,entryPath,reviewedBuildEdges:boundaryBindings,entryPackage:owner.json.name,externalImports:[...externalImports].sort(),packages:[...selected].sort(),sourceEvidence:[...evidence].map(([path,digest])=>({path,digest})).sort((a,b)=>a.path.localeCompare(b.path)),excludedEdges:excluded.sort((a,b)=>(a.importerPath+a.moduleSpecifier).localeCompare(b.importerPath+b.moduleSpecifier)),policy:'declared-workspace-build-prerequisites-v2'};
    return {...body,digest:digest(body)};
  }catch(error){return {kind:'RepositoryModuleBuildClosureFallback',reason:error.message};}
}
