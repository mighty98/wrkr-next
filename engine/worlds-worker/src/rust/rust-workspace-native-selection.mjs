import path from 'node:path';
import {createHash} from 'node:crypto';
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;
const hash=value=>'sha256:'+createHash('sha256').update(typeof value==='string'?value:JSON.stringify(stable(value))).digest('hex');
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function refuse(message){throw Error('RUST_WORKSPACE_SELECTION: '+message);}
export function verifyRustWorkspaceSelectionDigest(selection){
 if(!plain(selection)||selection.kind!=='RustWorkspaceBuildSelection'||selection.version!==1||!/^\d+\.\d+\.\d+$/.test(selection.toolchain??''))refuse('invalid selected workspace identity');
 const {digest,...body}=selection;if(hash(body)!==digest)refuse('selected workspace identity changed');
}
export function verifyRustWorkspaceMetadata(selection,metadata,{sourceRoot='/src'}={}){
 if(!plain(metadata)||metadata.version!==1||!Array.isArray(metadata.packages)||!Array.isArray(metadata.workspace_members))refuse('invalid native Cargo metadata');
 const expectedManifest=path.posix.join(sourceRoot,selection.manifestPath),expectedRoot=path.posix.join(sourceRoot,selection.workspaceRoot);
 if(metadata.target_directory!=='/worlds-target')refuse('native target directory differs from owned build output');
 if(metadata.workspace_root!==expectedRoot)refuse('native workspace root differs');
 const matches=metadata.packages.filter(p=>p.manifest_path===expectedManifest&&p.name===selection.packageName&&metadata.workspace_members.includes(p.id));if(matches.length!==1)refuse('selected package is not a native workspace member');
 const pkg=matches[0],targets=pkg.targets.filter(t=>t.name===selection.binary&&Array.isArray(t.kind)&&t.kind.includes('bin'));
 if(targets.length!==1||targets[0].src_path!==path.posix.join(sourceRoot,selection.sourcePath)||(targets[0]['required-features']??[]).length)refuse('native binary identity differs');
 for(const p of metadata.packages)if(typeof p.manifest_path!=='string'||!p.manifest_path.startsWith(sourceRoot+'/'))refuse('package escapes pinned source root');
 return {kind:'RustWorkspaceNativeSelection',version:1,selectionDigest:selection.digest,metadataDigest:hash(metadata),packageId:pkg.id,binary:selection.binary,sourcePath:selection.sourcePath,profile:selection.profile,toolchain:selection.toolchain,executionAuthority:'none',effectClosure:false};
}
