import {createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {hostBaseEnv} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs/promises';
import path from 'node:path';

const run=promisify(execFile), hex=/^[a-f0-9]{40,64}$/i;
const digest=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)])):value;
const canonical=value=>JSON.stringify(stable(value));

/**
 * The sole source-output repair lane. It is intentionally smaller than a build
 * runner: only declared workspace TypeScript packages whose literal build
 * script is `tsc --build` can be materialized. No package manager, shell,
 * install, lifecycle hook, or arbitrary package script is ever invoked.
 */
export async function materializeDeclaredWorkspaceOutputs({repository,commit,compiler,targets}={}) {
  if(typeof repository!=='string'||!path.isAbsolute(repository)||!hex.test(commit??'')) throw refusal('INVALID_PINNED_SOURCE','Absolute repository and full pinned commit required');
  if(!compiler||typeof compiler.path!=='string'||!path.isAbsolute(compiler.path)||!/^[a-f0-9]{64}$/i.test(compiler.sha256??'')) throw refusal('INVALID_PINNED_COMPILER','An absolute compiler path and exact SHA-256 are required');
  if(!Array.isArray(targets)||!targets.length||targets.some(item=>typeof item!=='object'||typeof item.packageName!=='string'||!item.packageName||!Array.isArray(item.expectedExports)||item.expectedExports.some(value=>typeof value!=='string'||!value))) throw refusal('INVALID_TARGETS','Targets need a declared workspace package and expected exports');
  const root=path.resolve(repository), head=await git(root,['rev-parse','HEAD']);
  if(head!==commit.toLowerCase()) throw refusal('SOURCE_REVISION_MISMATCH','Checkout HEAD does not equal the requested source revision');
  if(await git(root,['status','--porcelain','--untracked-files=no'])) throw refusal('SOURCE_WORKTREE_DIRTY','Workspace-output materialization refuses a tracked-dirty checkout');
  const tree=await git(root,['rev-parse',`${commit}^{tree}`]);
  const compilerBytes=await fs.readFile(compiler.path); if(digest(compilerBytes)!==compiler.sha256.toLowerCase()) throw refusal('COMPILER_IDENTITY_MISMATCH','Pinned compiler bytes differ from the admitted identity');
  const packages=await workspacePackages(root), byName=new Map(packages.map(item=>[item.manifest.name,item]));
  const needed=new Set();
  const visit=name=>{const item=byName.get(name);if(!item)throw refusal('UNKNOWN_WORKSPACE_PACKAGE',`Workspace package '${name}' is not declared by this repository`);if(needed.has(name))return;needed.add(name);for(const [dependency,version] of Object.entries(item.manifest.dependencies??{}))if(version==='workspace:*')visit(dependency);};
  for(const target of targets)visit(target.packageName);
  const ordered=topological([...needed],byName), admitted=[];
  for(const name of ordered){const item=byName.get(name), tsconfig=await readJson(path.join(item.directory,'tsconfig.json'),`tsconfig for ${name}`);const output=tsconfig.compilerOptions?.outDir;
    if(item.manifest.scripts?.build!=='tsc --build'||typeof output!=='string'||!output||path.isAbsolute(output)||tsconfig.compilerOptions?.plugins!==undefined||tsconfig.extends!==undefined) throw refusal('UNSUPPORTED_WORKSPACE_MATERIALIZATION',`'${name}' is not a literal local TypeScript build with a local output directory`);
    admitted.push({name,directory:item.directory,tsconfig:path.join(item.directory,'tsconfig.json'),output:path.resolve(item.directory,output)});
  }
  const before=await treeSnapshot(root), executions=[];
  for(const item of admitted){const result=await run(compiler.path,['--build',item.tsconfig],{cwd:root,env:{...hostBaseEnv(),HOME:process.env.HOME??'',NO_PROXY:'*',no_proxy:'*'},maxBuffer:1024*1024});executions.push({packageName:item.name,command:[compiler.path,'--build',item.tsconfig],stdoutSha256:digest(result.stdout),stderrSha256:digest(result.stderr)});}
  const after=await treeSnapshot(root), allowed=new Set(admitted.flatMap(item=>[path.relative(root,item.output),path.relative(root,item.tsconfig).replace(/\.json$/u,'.tsbuildinfo')]));const changed=[...new Set([...Object.keys(before),...Object.keys(after)])].filter(file=>before[file]!==after[file]);
  if(changed.some(file=>!allowedPath(file,allowed))) throw refusal('SOURCE_EDIT_DETECTED','Compiler changed a source path outside the admitted generated output directories',{changed});
  if(await git(root,['status','--porcelain','--untracked-files=no'])) throw refusal('SOURCE_EDIT_DETECTED','Compiler changed tracked source content');
  const outputs=[];for(const target of targets){const item=admitted.find(candidate=>candidate.name===target.packageName);for(const entry of target.expectedExports){const declared=item && exportPath(byName.get(target.packageName).manifest.exports,entry);if(!declared)throw refusal('UNKNOWN_DECLARED_EXPORT',`'${target.packageName}' does not declare export '${entry}'`);const file=path.resolve(item.directory,declared);if(!file.startsWith(`${item.output}${path.sep}`)||!await isFile(file))throw refusal('EXPECTED_EXPORT_MISSING',`Materialization did not create '${target.packageName}' export '${entry}'`);outputs.push({packageName:target.packageName,exportName:entry,file:path.relative(root,file),sha256:digest(await fs.readFile(file))});}}
  const body={kind:'WorldsWorkspaceOutputMaterialization',version:1,status:'materialized',repository:root,commit:commit.toLowerCase(),tree,compiler:{path:compiler.path,sha256:compiler.sha256.toLowerCase()},policy:{packageManager:'forbidden',dependencyInstallation:'forbidden',network:'forbidden',sourceEdits:'forbidden',allowedBuild:'literal-tsc-project-build',generatedMetadata:'adjacent-tsbuildinfo-only'},packages:admitted.map(({name,directory,tsconfig,output})=>({name,directory:path.relative(root,directory),tsconfig:path.relative(root,tsconfig),output:path.relative(root,output)})),executions,outputs,changedGeneratedPaths:changed.sort()};
  return Object.freeze({...body,digest:digest(canonical(body))});
}

async function workspacePackages(root){const manifest=await readJson(path.join(root,'package.json'),'root package.json'), patterns=Array.isArray(manifest.workspaces)?manifest.workspaces:manifest.workspaces?.packages;if(!Array.isArray(patterns)||patterns.some(item=>typeof item!=='string'||!item.endsWith('/*')))throw refusal('UNSUPPORTED_WORKSPACE_LAYOUT','Only explicit one-directory workspace patterns are admitted');const result=[];for(const pattern of patterns){const base=path.join(root,pattern.slice(0,-2));for(const entry of await fs.readdir(base,{withFileTypes:true}).catch(()=>[])){if(!entry.isDirectory())continue;const directory=path.join(base,entry.name), file=path.join(directory,'package.json');if(await isFile(file)){const manifest=await readJson(file,`package ${entry.name}`);if(typeof manifest.name!=='string'||!manifest.name)throw refusal('INVALID_WORKSPACE_PACKAGE','Workspace package has no name');result.push({directory,manifest});}}}return result;}
function topological(names,byName){const seen=new Set(), active=new Set(), ordered=[];const visit=name=>{if(seen.has(name))return;if(active.has(name))throw refusal('WORKSPACE_DEPENDENCY_CYCLE',`Workspace dependency cycle includes '${name}'`);active.add(name);for(const [dep,v] of Object.entries(byName.get(name).manifest.dependencies??{}))if(v==='workspace:*'&&names.includes(dep))visit(dep);active.delete(name);seen.add(name);ordered.push(name);};names.sort().forEach(visit);return ordered;}
function exportPath(exports,name){const entry=exports?.[name];return typeof entry==='string'?entry:typeof entry?.default==='string'?entry.default:null;}
async function treeSnapshot(root){const result={};async function visit(directory){for(const entry of await fs.readdir(directory,{withFileTypes:true})){if(['.git','node_modules'].includes(entry.name))continue;const file=path.join(directory,entry.name), relative=path.relative(root,file);if(entry.isDirectory())await visit(file);else if(entry.isFile())result[relative]=digest(await fs.readFile(file));}}await visit(root);return result;}
function allowedPath(file,allowed){return [...allowed].some(output=>file===output||file.startsWith(`${output}${path.sep}`));}
async function readJson(file,label){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch{throw refusal('INVALID_REPOSITORY_METADATA',`Invalid ${label}`);}}
async function isFile(file){return (await fs.stat(file).catch(()=>null))?.isFile()===true;}
async function git(cwd,args){try{return (await run('git',args,{cwd,maxBuffer:1024*1024})).stdout.trim();}catch{throw refusal('PINNED_GIT_SOURCE_REQUIRED','Repository must provide readable pinned Git source metadata');}}
function refusal(code,message,details){const error=Object.assign(new Error(message),{name:'WorkspaceOutputMaterializationRefusal',code,...(details?{details}:{})});return error;}
