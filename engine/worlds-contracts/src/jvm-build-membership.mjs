import {createHash} from 'node:crypto';
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const digest=value=>'sha256:'+createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const fail=()=>{throw Error('Invalid observed JVM build membership');};
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const revision=value=>typeof value==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
const relative=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!value.startsWith('/')&&!/[\\\0\r\n]/u.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exact=(value,keys)=>plain(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const selfDigest=value=>{if(!plain(value)||!hash(value.digest))fail();const {digest:expected,...body}=value;if(digest(body)!==expected)fail();};
/** This proves packet consistency, never the authenticity or completeness of
 * repository-controlled Gradle reporting. Signed node admission is separate. */
export function validateJvmObservedBuildMembership(value){
 if(!exact(value,['kind','version','selection','modelReceipt','sourceBuildReceipt'])||value.kind!=='JvmObservedBuildMembership'||value.version!==1)fail();
 if(Buffer.byteLength(JSON.stringify(value))>8*1024*1024)throw Object.assign(Error('Observed JVM build membership exceeds transport budget'),{code:'JVM_MEMBERSHIP_PACKET_TOO_LARGE'});
 const {selection:s,modelReceipt:r,sourceBuildReceipt:b}=value;selfDigest(s);selfDigest(r);
 if(s.kind!=='JvmGradleBuildSelection'||s.version!==1||!revision(s.revision)||!revision(s.tree)||!relative(s.buildFile)||!/^:(?:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*)?$/u.test(s.projectPath)||s.sourceSet!=='main'||s.causalCompleteness!==false||s.executionAuthority!=='none'||s.sourcePolicy!=='exact-git-blobs-v2')fail();
 if(r.kind!=='JvmGradleModelReceipt'||r.version!==1||r.selectionDigest!==s.digest||r.source?.revision!==s.revision||r.source?.tree!==s.tree||!hash(r.source?.archiveDigest)||!hash(r.image)||r.causalCompleteness!==false||r.cleanupVerified!==true||r.modelAuthority!=='repository-build-reported-with-independent-file-corroboration'||!Array.isArray(r.unknowns)||!r.unknowns.includes('actual-compiler-invocation-and-model-authenticity')||!r.unknowns.includes('generated-source-provenance'))fail();
 if(!plain(b)||digest(b)!==r.sourceBuildReceiptDigest||b.image!==r.image||b.revision!==s.revision||b.sourceDigest!==r.source.archiveDigest||b.sourceArchive?.sourcePolicy!=='exact-git-blobs-v2'||b.buildResources?.enforced!==true||b.buildResources?.cleanup?.verified!==true)fail();
 const m=r.model;if(!plain(m)||m.kind!=='JvmGradleNativeModel'||![1,2].includes(m.version)||m.selectionDigest!==s.digest||m.projectPath!==s.projectPath||m.buildFile!=='/src/'+s.buildFile||m.sourceSet!=='main'||m.causalCompleteness!==false||!Array.isArray(m.sources)||m.sources.length>4096||!Array.isArray(r.corroboration?.sources)||r.corroboration.sources.length!==m.sources.length)fail();
 const rows=new Map();for(const row of m.sources){if(!exact(row,['path','digest'])||!row.path.startsWith('/src/')||!relative(row.path.slice(5))||!hash(row.digest)||rows.has(row.path))fail();rows.set(row.path,row.digest);}
 const seen=new Set();for(const row of r.corroboration.sources){if(!exact(row,['path','digest','origin'])||!['committed','generated-or-unmapped'].includes(row.origin)||rows.get(row.path)!==row.digest||seen.has(row.path))fail();seen.add(row.path);}
 return value;
}
export function createJvmObservedBuildMembership({selection,modelReceipt,sourceBuildReceipt}){return validateJvmObservedBuildMembership(structuredClone({kind:'JvmObservedBuildMembership',version:1,selection,modelReceipt,sourceBuildReceipt}));}
