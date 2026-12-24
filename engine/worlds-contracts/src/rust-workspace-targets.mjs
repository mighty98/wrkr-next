import {assuranceDigest} from './assurance-json.mjs';
const fail=()=>{throw Error('Rust observed workspace target membership differs.');};
const digest=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const text=v=>typeof v==='string'&&v.length>0&&v.length<=4096&&!v.includes('\0');
const path=v=>text(v)&&!v.startsWith('/')&&!v.includes('\\')&&v.split('/').every(p=>p&&p!=='.'&&p!=='..');
const keys=(v,expected)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join('|')===[...expected].sort().join('|');
const strings=v=>Array.isArray(v)&&v.length<=128&&v.every(text)&&new Set(v).size===v.length;
export function validateRustBuiltWorkspaceSelection(value){
 if(!keys(value,['kind','version','revision','tree','manifestPath','compilerImage','executionImage','capsuleDigest','sourceReceiptDigest'])||value.kind!=='RustBuiltWorkspaceSelection'||value.version!==1||!['revision','tree'].every(k=>typeof value[k]==='string'&&/^[a-f0-9]{40,64}$/u.test(value[k]))||!path(value.manifestPath)||!/(?:^|\/)Cargo\.toml$/u.test(value.manifestPath)||!/^rust@sha256:[a-f0-9]{64}$/u.test(value.compilerImage??'')||![value.executionImage,value.capsuleDigest,value.sourceReceiptDigest].every(digest))fail();
 return value;
}
export function validateRustBuiltWorkspaceObservation(value){
 if(!keys(value,['kind','version','selection','workspaceTargets'])||value.kind!=='RustBuiltWorkspaceObservation'||value.version!==1)fail();
 const selection=validateRustBuiltWorkspaceSelection(value.selection),packet=validateRustObservedWorkspaceTargets(value.workspaceTargets);
 if(packet.revision!==selection.revision||packet.compilerImage!==selection.compilerImage||packet.selectionDigest!==assuranceDigest(selection)||!packet.packages.some(p=>p.manifestPath===selection.manifestPath))fail();
 return value;
}
export function validateRustObservedWorkspaceTargets(value){
 if(!keys(value,['kind','version','revision','sourceArchiveDigest','selectionDigest','metadataDigest','compilerImage','packages','codeAuthority','effectClosure','unknowns'])||value.kind!=='RustObservedWorkspaceTargets'||value.version!==1||!text(value.revision)||![value.sourceArchiveDigest,value.selectionDigest,value.metadataDigest].every(digest)||!/^rust@sha256:[a-f0-9]{64}$/u.test(value.compilerImage??'')||value.codeAuthority!=='none'||value.effectClosure!==false||!strings(value.unknowns)||!['active-features-and-cfg','generated-source-membership','dependency-resolution'].every(v=>value.unknowns.includes(v))||!Array.isArray(value.packages)||value.packages.length>4096||Buffer.byteLength(JSON.stringify(value))>8*1024*1024)fail();
 validateRustWorkspaceTargetPackages(value.packages);return value;
}
export function validateRustWorkspaceTargetPackages(packages){
 if(!Array.isArray(packages)||packages.length>4096)fail();
 const ids=new Set(),manifests=new Set();let total=0;
 for(const p of packages){if(!keys(p,['id','name','manifestPath','manifestDigest','targets','dependencies'])||!text(p.id)||!text(p.name)||!path(p.manifestPath)||!digest(p.manifestDigest)||ids.has(p.id)||manifests.has(p.manifestPath)||!Array.isArray(p.targets)||!Array.isArray(p.dependencies)||p.dependencies.length>4096)fail();ids.add(p.id);manifests.add(p.manifestPath);for(const d of p.dependencies){if(!keys(d,['name','rename','path','kind','target','optional','usesDefaultFeatures','features'])||!text(d.name)||(d.rename!==null&&!text(d.rename))||(d.path!==null&&d.path!=='.'&&!path(d.path))||![null,'normal','dev','build'].includes(d.kind)||(d.target!==null&&!text(d.target))||typeof d.optional!=='boolean'||typeof d.usesDefaultFeatures!=='boolean'||!strings(d.features))fail();}const targets=new Set();for(const t of p.targets){if(++total>16384||!keys(t,['name','kinds','sourcePath','sourceDigest','requiredFeatures'])||!text(t.name)||!strings(t.kinds)||!t.kinds.length||!path(t.sourcePath)||!digest(t.sourceDigest)||!strings(t.requiredFeatures))fail();const key=JSON.stringify([t.name,t.kinds,t.sourcePath]);if(targets.has(key))fail();targets.add(key);}}
 return packages;
}
