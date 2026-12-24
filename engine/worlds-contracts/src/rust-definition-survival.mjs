import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
const fail=()=>{throw Object.assign(Error('Rust definition survival authority differs'),{code:'RUST_DEFINITION_SURVIVAL_INVALID'});};
const keys=(v,ks)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const text=v=>typeof v==='string'&&v.length>0&&v.length<=4096&&!v.includes('\0');
const digest=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const relative=v=>text(v)&&!v.startsWith('/')&&!v.includes('\\')&&v.split('/').every(p=>p&&p!=='.'&&p!=='..');
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const strings=v=>Array.isArray(v)&&v.length<=128&&v.every(text)&&new Set(v).size===v.length;
export function validateRustDefinitionSurvival(value){
 if(!keys(value,['kind','version','compiler','source','target','context','contextDigest','sourceCoordinates','files','definitions','exports','omittedExports','codeAuthority','effectClosure','unknowns','packetDigest'])||value.kind!=='RustDefinitionSurvival'||value.version!==1||value.sourceCoordinates!=='original-file-bytes'||value.codeAuthority!=='declaration-survival'||value.effectClosure!==false||!strings(value.unknowns)||!['macro-effects','other-cfg-configurations','unrecorded-proc-macro-io'].every(x=>value.unknowns.includes(x)))fail();
 const c=value.compiler,s=value.source,t=value.target,x=value.context;
 if(!keys(c,['version','commit','host','image','developmentDigest','collectorDigest'])||![c.version,c.host].every(text)||!/^[a-f0-9]{40}$/u.test(c.commit??'')||!/^rust@sha256:[a-f0-9]{64}$/u.test(c.image??'')||![c.developmentDigest,c.collectorDigest].every(digest))fail();
 if(!keys(s,['revision','tree','archiveDigest'])||!text(s.revision)||!text(s.tree)||!digest(s.archiveDigest)||!keys(t,['manifestPath','packageName','crateName','profile'])||!relative(t.manifestPath)||![t.packageName,t.crateName,t.profile].every(text))fail();
 if(!keys(x,['argumentsDigest','environmentDigest','cfg','externs','procMacros','buildScriptsDigest','compilerFilesDigest'])||![x.argumentsDigest,x.environmentDigest,x.buildScriptsDigest,x.compilerFilesDigest,value.contextDigest,value.packetDigest].every(digest)||assuranceDigest(x)!==value.contextDigest||!Array.isArray(x.cfg)||x.cfg.length>4096)fail();
 const cfg=new Set();for(const row of x.cfg){if(!keys(row,['name','value'])||!text(row.name)||(row.value!==null&&(typeof row.value!=='string'||row.value.length>4096||row.value.includes('\0'))))fail();const k=canonicalAssuranceJson(row);if(cfg.has(k))fail();cfg.add(k);}
 for(const rows of [x.externs,x.procMacros]){if(!Array.isArray(rows)||rows.length>4096)fail();const seen=new Set();for(const row of rows){if(!keys(row,['name','digest'])||!text(row.name)||!digest(row.digest)||seen.has(row.name))fail();seen.add(row.name);}}
 if(!Array.isArray(value.files)||value.files.length>16384||!Array.isArray(value.definitions)||value.definitions.length>32768||!Array.isArray(value.exports)||value.exports.length>32768||!Array.isArray(value.omittedExports)||value.omittedExports.length>32768)fail();
 const files=new Map();for(const f of value.files){if(!keys(f,['path','byteLength','digest'])||!relative(f.path)||!integer(f.byteLength)||f.byteLength>16777216||!digest(f.digest)||files.has(f.path))fail();files.set(f.path,f);}
 const definitions=new Map();for(const d of value.definitions){if(!keys(d,['id','definition','kind','visibility','source','expanded','expansion'])||![d.id,d.definition,d.kind].every(text)||!['public','restricted'].includes(d.visibility)||typeof d.expanded!=='boolean'||definitions.has(d.id)||!keys(d.source,['path','start','end'])||!files.has(d.source.path)||!integer(d.source.start)||!integer(d.source.end)||d.source.end<=d.source.start||d.source.end>files.get(d.source.path).byteLength||!keys(d.expansion,['kind','macroDefinition'])||!text(d.expansion.kind)||(d.expansion.macroDefinition!==null&&!text(d.expansion.macroDefinition)))fail();definitions.set(d.id,d);}
 const names=new Set();for(const e of value.exports){if(!keys(e,['name','definitionId'])||!text(e.name)||!definitions.has(e.definitionId)||definitions.get(e.definitionId).visibility!=='public'||names.has(e.name))fail();names.add(e.name);}
 for(const e of value.omittedExports){if(!keys(e,['name','reason'])||!text(e.name)||!text(e.reason)||names.has(e.name))fail();names.add(e.name);}
 if(Buffer.byteLength(canonicalAssuranceJson(value))>8388608)fail();
 const {packetDigest,...payload}=value;if(assuranceDigest(payload)!==packetDigest)fail();return value;
}

/** This capability deliberately selects a Cargo library, never arbitrary
 * commands or compiler flags. Toolchain selection belongs to the operator. */
export function validateRustDefinitionSurvivalInput(v){
 const keys=['manifestPath','packageName','crateName','profile','features','defaultFeatures'];
 const name=s=>typeof s==='string'&&/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/u.test(s);
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k))||typeof v.manifestPath!=='string'||v.manifestPath.length>4096||v.manifestPath.startsWith('/')||(/[\x00-\x1f\\]/u.test(v.manifestPath))||v.manifestPath.split('/').some(p=>!p||p==='.'||p==='..')||!v.manifestPath.endsWith('Cargo.toml')||!name(v.packageName)||!name(v.crateName)||!['dev','release'].includes(v.profile)||typeof v.defaultFeatures!=='boolean'||!Array.isArray(v.features)||v.features.length>128||v.features.some(f=>typeof f!=='string'||!/^([A-Za-z_][A-Za-z0-9_-]*\/)?[A-Za-z_][A-Za-z0-9_-]*$/u.test(f))||new Set(v.features).size!==v.features.length)throw Object.assign(Error('Rust definition survival input differs'),{code:'RUST_DEFINITION_SURVIVAL_INPUT_INVALID'});
 return v;
}
