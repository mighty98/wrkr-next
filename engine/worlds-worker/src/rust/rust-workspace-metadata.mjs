import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {runOwnedImageWrite,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-write-operation';
import {verifyRustWorkspaceMetadata,verifyRustWorkspaceSelectionDigest} from '@thewrkr/worlds-worker/rust/rust-workspace-native-selection';
import {archivePinnedSource} from '@thewrkr/worlds-worker/build/source-archive';
import {validatePinnedSourceTree,extractSourceArchive} from '@thewrkr/worlds-worker/build/source-build';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {validateRustObservedWorkspaceTargets,validateRustWorkspaceTargetPackages,validateRustBuiltWorkspaceSelection,validateRustBuiltWorkspaceObservation} from '../../../worlds-contracts/src/rust-workspace-targets.mjs';
const command=promisify(execFile);
const ownedObservations=new WeakSet();
const membershipBound=()=>Object.assign(Error('Cargo source membership exceeds the current capture page bound.'),{code:'RUST_MEMBERSHIP_CAPTURE_BOUND'});
export function isOwnedRustWorkspaceMetadata(value){return value!==null&&typeof value==='object'&&ownedObservations.has(value);}
/** Owned, deny-egress metadata observation. No build script or product command
 * is requested; all source is copied from exact Git blobs into an owned cell. */
export async function collectRustWorkspaceMetadata({source,selection,buildSelection,backend,stagingDirectory,allowBuildNetwork,storagePolicy,scheduler,schedulerOwner,signal}){
 source={...source};
 if(Boolean(selection)===Boolean(buildSelection))throw Error('Rust metadata needs exactly one owned selection');
 if(selection){selection=structuredClone(selection);verifyRustWorkspaceSelectionDigest(selection);}else buildSelection=validateRustBuiltWorkspaceSelection(structuredClone(buildSelection));
 if(source.revision!==(selection??buildSelection).revision)throw Error('Metadata source revision differs from selected pinned revision');
 const manifestPath=(selection??buildSelection).manifestPath;
 const imageName=selection?`rust:${selection.toolchain}-bookworm`:buildSelection.compilerImage;
 let image;
 try{image=JSON.parse(await backend.run(['image','inspect',imageName],{signal}))[0];signal?.throwIfAborted();}catch(error){signal?.throwIfAborted();if(!isMissingDockerImageError(error,imageName))throw Object.assign(Error('Rust compiler image engine inspection is unavailable',{cause:error}),{code:'SOURCE_IMAGE_ENGINE_UNAVAILABLE'});if(!allowBuildNetwork)throw Error('Rust compiler image acquisition requires explicit build network');if(storagePolicy)await runOwnedImageWrite({backend,operation:{kind:'pull',reference:imageName},storagePolicy,scheduler,schedulerOwner,signal,timeoutMs:1200000});else await backend.run(['pull',imageName],{signal,timeout:1200000,discardOutput:true});image=JSON.parse(await backend.run(['image','inspect',imageName],{signal}))[0];}
 const pinned=image.RepoDigests?.find(v=>/^rust@sha256:[a-f0-9]{64}$/.test(v));if(!pinned)throw Error('Rust compiler image lacks immutable registry identity');
 if(buildSelection&&pinned!==buildSelection.compilerImage)throw Error('Metadata compiler differs from materialized build');
 const toolchain=selection?.toolchain??image.Config?.Env?.find(value=>value.startsWith('RUST_VERSION='))?.slice('RUST_VERSION='.length);
 if(!/^\d+\.\d+\.\d+$/.test(toolchain??'')||!image.Config?.Env?.includes(`RUST_VERSION=${toolchain}`))throw Error('Compiler distribution version differs from selected toolchain');
 const root=await fs.mkdtemp(path.join(stagingDirectory,'rust-metadata-')),archive=path.join(root,'source.tar'),directory=path.join(root,'source');
 const run=(cmd,args,options={})=>command(cmd,args,{...options,signal,timeout:120000,maxBuffer:options.maxBuffer??32*1024*1024});
 let lease;
 try{
 await fs.mkdir(directory,{recursive:true,mode:0o700});
 await validatePinnedSourceTree({source:source.repository,revision:source.revision,run});
 const archived=await archivePinnedSource({source:source.repository,revision:source.revision,file:archive,maxBytes:512*1024*1024,signal});
 await extractSourceArchive({archive,destination:directory,maxBytes:512*1024*1024,run,removeOwnedDestinationOnFailure:true});
 const name='pw-assurance-rust-metadata-'+randomUUID();lease=await createAssuranceContainerLease({backend,source,name,ttlMs:180000});
  await backend.run(['create',...lease.createArguments,'--name',name,'--network','none','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','512m','--memory-swap','512m','--cpus','1','--pids-limit','128','--env',`RUSTUP_TOOLCHAIN=${toolchain}`,'--env','CARGO_TARGET_DIR=/worlds-target','--workdir','/src','--entrypoint','sh',image.Id,'-c','rustc --version && exec cargo metadata --offline --locked --no-deps --format-version 1 --manifest-path "$1"','rust-metadata',manifestPath],{signal});
  await backend.run(['cp',directory+'/.',name+':/src'],{signal,timeout:120000});
  const output=await backend.run(['start','--attach',name],{signal,timeout:60000,maxBuffer:8*1024*1024});
  const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal}));if(state.ExitCode!==0||state.OOMKilled)throw Error('Rust native metadata did not complete');
  const newline=output.indexOf('\n'),compilerVersion=output.slice(0,newline).trim();if(!compilerVersion.startsWith(`rustc ${toolchain} `))throw Error('Observed native compiler version differs');
  const metadata=JSON.parse(output.slice(newline+1)),native=selection?verifyRustWorkspaceMetadata(selection,metadata):null;
  if(buildSelection&&(metadata.target_directory!=='/worlds-target'||!metadata.packages?.some(pkg=>pkg.manifest_path==='/src/'+manifestPath&&metadata.workspace_members?.includes(pkg.id))))throw Error('Built manifest is absent from observed Cargo membership');
  const selectionDigest=selection?.digest??assuranceDigest(buildSelection),metadataDigest=native?.metadataDigest??assuranceDigest(metadata);
  let membership;
  try{membership={workspaceTargets:await collectRustWorkspaceTargets({metadata,directory,revision:source.revision,sourceArchiveDigest:archived.digest,selectionDigest,metadataDigest,compilerImage:pinned,signal})};}
  catch(error){signal?.throwIfAborted();if(error?.code!=='RUST_MEMBERSHIP_CAPTURE_BOUND')throw error;membership={workspaceTargetsUnavailable:{code:error.code,reason:'Workspace target membership needs paged capture; no source membership or effect closure is established.'}};}
  if(buildSelection){if(!membership.workspaceTargets)throw membershipBound();return Object.freeze(validateRustBuiltWorkspaceObservation({kind:'RustBuiltWorkspaceObservation',version:1,selection:buildSelection,workspaceTargets:membership.workspaceTargets}));}
  const result=Object.freeze({...native,...membership,compilerImage:pinned,compilerImageId:image.Id,compilerVersion,sourceRevision:source.revision,sourceArchiveDigest:archived.digest});ownedObservations.add(result);return result;
 }catch(error){if(!buildSelection||signal?.aborted)throw error;throw Object.assign(Error('Rust build metadata could not be observed',{cause:error}),{code:'RUST_BUILD_METADATA_UNAVAILABLE'});}
 finally{try{await lease?.close();}finally{await fs.rm(root,{recursive:true,force:true});}}
}

/** Reads only the exact archived checkout, never the host Cargo cache. */
export async function collectRustWorkspaceTargets({metadata,directory,revision,sourceArchiveDigest,selectionDigest,metadataDigest,compilerImage,signal,sourceRoot='/src'}){
 const packages=await collectRustWorkspaceTargetRows({metadata,directory,signal,sourceRoot});
 return validateRustObservedWorkspaceTargets({kind:'RustObservedWorkspaceTargets',version:1,revision,sourceArchiveDigest,selectionDigest,metadataDigest,compilerImage,packages,codeAuthority:'none',effectClosure:false,unknowns:['active-features-and-cfg','generated-source-membership','dependency-resolution']});
}
export async function collectRustWorkspaceTargetRows({metadata,directory,signal,sourceRoot='/src'}){
 const local=value=>{if(typeof value!=='string'||!value.startsWith(sourceRoot+'/'))throw Error('Cargo member path escapes archived source.');const relative=value.slice(sourceRoot.length+1);if(relative.includes('\\')||relative.split('/').some(p=>!p||p==='.'||p==='..'))throw Error('Cargo member path is not canonical.');return relative;};
 const featureSet=value=>{if(!Array.isArray(value)||value.some(item=>typeof item!=='string'))throw Error('Cargo feature set differs.');return [...new Set(value)].sort();};
 const root=await fs.realpath(directory);let total=0;const hashes=new Map();
 const read=async(relative)=>{if(hashes.has(relative))return hashes.get(relative);signal?.throwIfAborted();const expected=path.join(root,relative),actual=await fs.realpath(expected);if(actual!==expected)throw Error('Cargo target aliases archived source.');const handle=await fs.open(actual,'r');try{const before=await handle.stat();if(!before.isFile())throw Error('Cargo source is not a regular file.');if(before.size>16*1024*1024||total+before.size>64*1024*1024)throw membershipBound();const bytes=Buffer.alloc(before.size+1);let offset=0;while(offset<bytes.length){signal?.throwIfAborted();const part=await handle.read(bytes,offset,bytes.length-offset,offset);if(!part.bytesRead)break;offset+=part.bytesRead;}const after=await handle.stat();if(offset!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw Error('Cargo source changed during verification.');total+=before.size;const digest='sha256:'+createHash('sha256').update(bytes.subarray(0,offset)).digest('hex');hashes.set(relative,digest);return digest;}finally{await handle.close();}};
 if(!Array.isArray(metadata.packages)||metadata.packages.length>4096||!Array.isArray(metadata.workspace_members)||metadata.workspace_members.length>4096)throw Error('Cargo membership exceeds bound.');
 const members=new Set(metadata.workspace_members),packages=[];let targetCount=0;
 for(const pkg of metadata.packages){if(!members.has(pkg.id))continue;const manifestPath=local(pkg.manifest_path),targets=[];if(!Array.isArray(pkg.targets)||!Array.isArray(pkg.dependencies)||pkg.dependencies.length>4096)throw Error('Cargo target shape differs.');
 for(const target of pkg.targets){if(++targetCount>16384)throw membershipBound();const sourcePath=local(target.src_path);targets.push({name:target.name,kinds:target.kind,sourcePath,sourceDigest:await read(sourcePath),requiredFeatures:featureSet(target['required-features']??[])});}
 const dependencies=pkg.dependencies.map(dep=>({name:dep.name,rename:dep.rename??null,path:dep.path===undefined||dep.path===null?null:dep.path===sourceRoot?'.':local(dep.path),kind:dep.kind??null,target:dep.target??null,optional:dep.optional,usesDefaultFeatures:dep.uses_default_features,features:featureSet(dep.features)}));
 packages.push({id:pkg.id,name:pkg.name,manifestPath,manifestDigest:await read(manifestPath),targets,dependencies});}
 if(packages.length!==members.size)throw Error('Cargo workspace member is absent from native model.');
 validateRustWorkspaceTargetPackages(packages);return packages;
}
