import {parse} from 'smol-toml';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createHash} from 'node:crypto';
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;
const hash=value=>'sha256:'+createHash('sha256').update(typeof value==='string'?value:JSON.stringify(stable(value))).digest('hex');
const safePath=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!path.posix.isAbsolute(value)&&!/[\\\0\r\n]/.test(value)&&value.split('/').every(p=>p&&p!=='.'&&p!=='..');
const safeName=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function refuse(message){throw Error('RUST_WORKSPACE_SELECTION: '+message);}
/** Source-only proposal. Native Cargo metadata must corroborate membership and
 * target identity before a compiled binary may execute. It grants no external
 * service authority and never claims dependency or effect closure. */
export function deriveRustWorkspaceSelection({repository,revision,manifestPath,binary,profile='release'}){
 if(!safePath(manifestPath)||path.posix.basename(manifestPath)!=='Cargo.toml'||!safeName(binary)||!safeName(profile))refuse('literal committed manifest, binary and profile required');
 const run=args=>execFileSync('git',['-C',repository,...args],{maxBuffer:32*1024*1024,encoding:'utf8',stdio:['ignore','pipe','pipe']});
 const commit=run(['rev-parse',revision+'^{commit}']).trim(),tree=run(['rev-parse',commit+'^{tree}']).trim();
 const files=new Set(run(['ls-tree','-r','--name-only','-z',commit]).split('\0').filter(Boolean));
 const evidence=[];
 const read=file=>{if(!files.has(file))refuse('missing committed '+file);const s=run(['show',commit+':'+file]);if(Buffer.byteLength(s)>1024*1024)refuse('oversized manifest '+file);evidence.push({path:file,digest:hash(s)});return s;};
 const member=parse(read(manifestPath));if(!plain(member.package)||!safeName(member.package.name))refuse('selected manifest lacks a literal package name');
 const parentDirs=[];let dir=path.posix.dirname(manifestPath);while(true){parentDirs.push(dir);if(dir==='.')break;dir=path.posix.dirname(dir);}
 const roots=[];
 for(const root of parentDirs){const file=path.posix.join(root,'Cargo.toml');if(!files.has(file))continue;const value=file===manifestPath?member:parse(read(file));if(plain(value.workspace))roots.push({root,file,value});}
 if(roots.length!==1)refuse('one committed ancestor workspace required');
 const {root, file:workspaceManifest,value:workspace}=roots[0];
 if(member.package.workspace!==undefined){const explicit=path.posix.normalize(path.posix.join(path.posix.dirname(manifestPath),member.package.workspace));if(explicit!==root)refuse('explicit package.workspace differs from selected ancestor');}
 const lockfile=path.posix.join(root,'Cargo.lock');read(lockfile);
 if(['test','bench','doc'].includes(profile))refuse('test, bench and doc profiles are outside executable build admission');
 const profileValue=workspace.profile?.[profile];if(!['dev','release'].includes(profile)&&!plain(profileValue))refuse('profile is not declared by the committed workspace');
 let toolchain,toolchainFile;for(const name of ['rust-toolchain.toml','rust-toolchain']){const file=path.posix.join(root,name);if(!files.has(file))continue;if(toolchainFile)refuse('conflicting toolchain files');toolchainFile=file;const text=read(file);toolchain=name.endsWith('.toml')?parse(text).toolchain?.channel:text.trim();}
 if(typeof toolchain!=='string'||!/^\d+\.\d+\.\d+$/.test(toolchain))refuse('exact committed numeric Rust toolchain required');
 let msrv=member.package['rust-version'];if(plain(msrv)&&msrv.workspace===true)msrv=workspace.workspace.package?.['rust-version'];
 if(msrv!==undefined&&(typeof msrv!=='string'||!/^\d+\.\d+(?:\.\d+)?$/.test(msrv)))refuse('unsupported package rust-version');
 const tuple=v=>v.split('.').map(Number);if(msrv){const a=tuple(toolchain),b=tuple(msrv);for(let i=0;i<3;i++){if(a[i]>(b[i]??0))break;if(a[i]<(b[i]??0))refuse('declared compiler is older than package rust-version');}}
 const explicit=(member.bin??[]).filter(item=>item.name===binary);if(explicit.length>1)refuse('duplicate binary declaration');
 const packageRoot=path.posix.dirname(manifestPath);let sourcePath;
 if(explicit.length){const item=explicit[0];if(item['required-features']?.length)refuse('selected binary requires unselected features');if(item.path!==undefined&&!safePath(item.path))refuse('binary path must stay within the committed package');if(item.path)sourcePath=path.posix.join(packageRoot,item.path);else {const choices=[...(binary===member.package.name?[path.posix.join(packageRoot,'src/main.rs')]:[]),path.posix.join(packageRoot,'src/bin',binary+'.rs'),path.posix.join(packageRoot,'src/bin',binary,'main.rs')].filter(file=>files.has(file));if(choices.length!==1)refuse('explicit binary source must be unambiguous');sourcePath=choices[0];}}
 else if(member.package.autobins!==false){const choices=[...(binary===member.package.name?[path.posix.join(packageRoot,'src/main.rs')]:[]),path.posix.join(packageRoot,'src/bin',binary+'.rs'),path.posix.join(packageRoot,'src/bin',binary,'main.rs')].filter(file=>files.has(file));if(choices.length!==1)refuse('binary source must be unambiguous');sourcePath=choices[0];}
 if(!safePath(sourcePath)||!files.has(sourcePath))refuse('selected binary source is not committed');read(sourcePath);
 for(const dir of parentDirs){for(const file of [path.posix.join(dir,'.cargo/config'),path.posix.join(dir,'.cargo/config.toml')])if(files.has(file)){const config=parse(read(file));if(config.build?.target!==undefined)refuse('cross-target Cargo builds require an explicit platform adapter');}}
 const command=['cargo','build','--locked','--manifest-path',manifestPath,'--package',member.package.name,'--bin',binary,'--profile',profile,'--jobs','1'];
 const body={kind:'RustWorkspaceBuildSelection',version:1,revision:commit,tree,manifestPath,workspaceManifest,workspaceRoot:root,lockfile,packageName:member.package.name,binary,sourcePath,profile,profileDeclaration:profileValue??null,toolchain,toolchainFile,minimumRustVersion:msrv??null,command,sourcePolicy:'complete-pinned-tree',nativeMetadataRequired:true,evidence:[...new Map(evidence.map(x=>[x.path,x])).values()].sort((a,b)=>a.path.localeCompare(b.path))};return {...body,digest:hash(body)};
}
export {verifyRustWorkspaceMetadata} from '@thewrkr/worlds-worker/rust/rust-workspace-native-selection';
export function deriveRustWorkspaceAdmission(discovery,{repository,target,runtimeId}={}){
 if(discovery?.kind!=='RepositoryDiscovery'||discovery.status!=='proposed'||!plain(target)||Object.keys(target).some(k=>!['manifestPath','binary','profile'].includes(k)))refuse('reviewed Rust target and immutable discovery required');
 const selection=deriveRustWorkspaceSelection({repository,revision:discovery.capsule.source.commit,...target});
 if(selection.tree!==discovery.capsule.source.tree)refuse('tree differs from discovery');
 const id='rust:'+selection.manifestPath;
 if(runtimeId!==undefined&&runtimeId!==id)refuse('runtime differs from reviewed manifest');
 if(!discovery.runtimeCandidates.some(r=>r.id===id&&r.runtime==='rust'))refuse('selected runtime is absent from source discovery');
 const unresolved={states:discovery.stateCandidates.map(v=>v.id),boundaries:discovery.boundaryCandidates.map(v=>v.id),uncertainties:discovery.uncertainties.map(v=>v.code)};
 const declaration={runtimeId:id,buildCandidateIds:['rust-workspace-build:'+selection.digest],startCandidateId:'rust-workspace-bin:'+selection.digest,stateResolutions:[],boundaryResolutions:[]};
 const declarationDigest=hash({declaration,selection,unresolved});
 const body={kind:'ExecutionCapsule',version:1,executionStatus:'admitted',source:discovery.capsule.source,discoveryDigest:discovery.capsule.discoveryDigest,declarationDigest,runtime:{id,runtime:'rust'},build:[{id:declaration.buildCandidateIds[0],kind:'rust-workspace-locked-build',command:selection.command.join(' ')}],start:{id:declaration.startCandidateId,kind:'rust-workspace-binary',command:'/worlds-app'},state:[],boundaries:[],materializations:[]};
 const admission={kind:'RepositoryAdmission',version:1,status:'admitted',runnable:true,executionStatus:'admitted',declarationDigest,capsule:{...body,digest:hash(body)}};
 const result={kind:'RustWorkspaceAdmission',version:1,scope:'owned-deny-egress-command-observation',causalCompleteness:false,selection,unresolved,declaration,admission};return {...result,digest:hash(result)};
}
export function verifyRustWorkspaceAdmission(discovery,repository,value){
 const expected=deriveRustWorkspaceAdmission(discovery,{repository,target:{manifestPath:value?.selection?.manifestPath,binary:value?.selection?.binary,profile:value?.selection?.profile},runtimeId:value?.declaration?.runtimeId});
 if(hash(expected)!==hash(value))refuse('reviewed Rust admission changed');return expected.admission;
}
