import {validateJvmCompiledCallBinding} from './jvm-compiled-calls.mjs';
import {createHash} from 'node:crypto';
const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const stable=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(stable).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';
const hash=v=>/^sha256:[a-f0-9]{64}$/.test(v??'');
const requireFact=(ok,message)=>{if(!ok)throw Error(message);};
const relativePath=p=>typeof p==='string'&&p.length<=1024&&!p.includes('\\')&&!p.includes('\0')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..');
const javaPath=p=>typeof p==='string'&&p.length<=1024&&p.endsWith('.java')&&!p.includes('\\')&&!p.includes('\0')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..');
export function validateJvmSourceFactsRequest(v){requireFact(v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>['tenantId','repositoryId','sourceAccessRef','revision','sourcePaths','jvmTarget'].includes(k))&&[v.tenantId,v.repositoryId,v.sourceAccessRef].every(s=>typeof s==='string'&&s.length>0&&s.length<=512)&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.revision)&&Array.isArray(v.sourcePaths)&&v.sourcePaths.length>0&&v.sourcePaths.length<=16&&v.sourcePaths.every(javaPath)&&new Set(v.sourcePaths).size===v.sourcePaths.length,'Invalid Java authoring request');if(v.jvmTarget!==undefined)requireFact(v.jvmTarget&&Object.keys(v.jvmTarget).every(k=>['buildFile','projectPath','root'].includes(k))&&relativePath(v.jvmTarget.buildFile)&&/\.gradle(?:\.kts)?$/.test(v.jvmTarget.buildFile)&&typeof v.jvmTarget.projectPath==='string'&&v.jvmTarget.projectPath.startsWith(':')&&v.jvmTarget.projectPath.length<=1024&&!v.jvmTarget.projectPath.includes('\0')&&(v.jvmTarget.root===undefined||v.jvmTarget.root==='.'||relativePath(v.jvmTarget.root)),'Invalid committed Gradle selection');return v;}
export function validateJvmSourceFacts(v,expected){
 requireFact(v&&v.kind==='JvmSourceAuthoringFacts'&&v.version===1&&v.repositoryId===expected.repositoryId&&v.revision===expected.revision&&JSON.stringify(v.sourcePaths)===JSON.stringify(expected.sourcePaths)&&JSON.stringify(v.jvmTarget)===JSON.stringify(expected.jvmTarget)&&v.scope==='authoring-only'&&v.executionAuthority==='none'&&v.causalCompleteness===false&&v.spanEncoding==='utf16-code-units','Java authoring authority differs');
 const {digest,...body}=v;requireFact(hash(digest)&&sha(stable(body))===digest,'Java authoring digest differs');
 requireFact(JSON.stringify(v).length<=4*1024*1024&&Array.isArray(v.sources)&&v.sources.length===v.sourcePaths.length&&v.sources.every((s,i)=>s.path===v.sourcePaths[i]&&hash(s.digest)&&Number.isSafeInteger(s.utf16Length)&&s.utf16Length>=0&&s.utf16Length<=1024*1024),'Invalid Java source inventory');
 const t=v.toolchain;requireFact(t&&hash(t.image)&&typeof t.reference==='string'&&/@sha256:[a-f0-9]{64}$/.test(t.reference)&&hash(t.collectorDigest)&&typeof t.javaVersion==='string'&&t.javaVersion.length<256&&t.annotationProcessing===false&&t.plugins===false,'Invalid compiler authority');
 const cp=v.classpath;requireFact(cp&&Array.isArray(cp.artifacts)&&cp.artifacts.length<=512&&cp.artifacts.every(e=>typeof e.path==='string'&&e.path.length<=1024&&hash(e.digest)&&Number.isSafeInteger(e.bytes)&&e.bytes>=0&&e.bytes<=256*1024*1024)&&cp.artifacts.reduce((n,e)=>n+e.bytes,0)<=256*1024*1024&&sha(stable(cp.artifacts))===cp.artifactDigest&&['measured-gradle-runtime-classpath','boot-classpath-index','boot-archive-order','plain-jar'].includes(cp.order)&&cp.scope==='materialized-runtime-artifact'&&hash(cp.image)&&hash(cp.sourceReceiptDigest)&&hash(cp.artifactDigest)&&Array.isArray(cp.entries)&&cp.entries.length<=512&&cp.entries.every(e=>typeof e.path==='string'&&e.path.length<=1024&&hash(e.digest)&&Number.isSafeInteger(e.bytes)&&e.bytes>=0&&e.bytes<=256*1024*1024)&&new Set(cp.entries.map(e=>e.path)).size===cp.entries.length&&cp.entries.reduce((n,e)=>n+e.bytes,0)<=256*1024*1024,'Invalid measured classpath');
 const source=new Map(v.sources.map(s=>[s.path,s]));for(const rows of [v.facts,v.symbols]){requireFact(Array.isArray(rows)&&rows.length<=4096,'Compiler fact bound exceeded');for(const row of rows){const s=source.get(row.path);requireFact(s&&s.digest===row.sourceDigest&&Number.isSafeInteger(row.start)&&Number.isSafeInteger(row.end)&&row.start>=0&&row.end>=row.start&&row.end<=s.utf16Length&&typeof row.raw==='string'&&row.raw.length===row.end-row.start&&Number.isSafeInteger(row.byteStart)&&Number.isSafeInteger(row.byteEnd)&&row.byteStart>=0&&row.byteEnd>=row.byteStart,'Invalid raw compiler span');}}
 requireFact(v.facts.every(f=>['CLASS','INTERFACE','ENUM','ANNOTATION_TYPE','RECORD','METHOD','VARIABLE','METHOD_INVOCATION','NEW_CLASS','IMPORT'].includes(f.kind)&&typeof f.name==='string'&&f.name.length<=65536)&&v.symbols.every(s=>typeof s.owner==='string'&&typeof s.signature==='string'&&s.owner.length<=65536&&s.signature.length<=65536&&Number.isSafeInteger(s.line)&&s.line>=1&&s.line<=1048576&&typeof s.binaryOwner==='string'&&/^[A-Za-z_$][A-Za-z0-9_$/]*$/.test(s.binaryOwner)&&s.binaryOwner.length<=2048&&typeof s.methodName==='string'&&/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s.methodName)&&typeof s.descriptor==='string'&&s.descriptor.length<=8192&&/^\((?:\[*[ZBSCIJFD]|\[*L[A-Za-z0-9_$/]+;)*\)(?:V|\[*[ZBSCIJFD]|\[*L[A-Za-z0-9_$/]+;)$/.test(s.descriptor)),'Invalid compiler declaration');
 requireFact(Array.isArray(v.diagnostics)&&v.diagnostics.length<=128&&v.diagnostics.every(d=>['ERROR','WARNING','MANDATORY_WARNING','NOTE','OTHER'].includes(d.kind)&&typeof d.code==='string'&&d.code.length<=512),'Invalid compiler diagnostics');return v;
}
/** Resolve and QA independently bind every supplied raw span to their authorized immutable Git bytes. */
export function verifyJvmSourceBytes(value,files){for(const s of value.sources){const text=files.get(s.path);requireFact(typeof text==='string'&&sha(text)===s.digest&&text.length===s.utf16Length,'Compiler source bytes differ');}for(const row of [...value.facts,...value.symbols])requireFact(files.get(row.path).slice(row.start,row.end)===row.raw&&Buffer.byteLength(files.get(row.path).slice(0,row.start))===row.byteStart&&Buffer.byteLength(files.get(row.path).slice(0,row.end))===row.byteEnd,'Compiler raw span differs');for(const symbol of value.symbols)requireFact(files.get(symbol.path).slice(0,symbol.start).split('\n').length===symbol.line,'Compiler source line differs');return value;}

/** Exact call selectors for controlled Java operations, never source execution credit. */
export function jvmModuleCompilerSelectors(facts,cuts){
 requireFact(Array.isArray(cuts)&&cuts.length>0&&cuts.length<=32,'Invalid Java compiler cuts');
 return cuts.map(cut=>{
  const matches=facts.symbols.filter(symbol=>symbol.path===cut.coordinate.importer&&symbol.owner===cut.coordinate.specifier&&cut.operations.includes(symbol.methodName)&&cut.anchors.some(anchor=>anchor.path===symbol.path&&symbol.line>=anchor.startLine&&symbol.line<=anchor.endLine));
  requireFact(cut.operations.every(operation=>matches.some(symbol=>symbol.methodName===operation))&&cut.anchors.every(anchor=>matches.some(symbol=>symbol.path===anchor.path&&symbol.line>=anchor.startLine&&symbol.line<=anchor.endLine)),'Java control lacks a compiler-resolved operation or anchor');
  const invocations=matches.map(symbol=>({owner:symbol.binaryOwner,name:symbol.methodName,descriptor:symbol.descriptor,line:symbol.line}));
  requireFact(new Set(invocations.map(stable)).size===invocations.length,'Java invocations share an ambiguous bytecode selector');
  return {candidateId:cut.candidateId,invocations};
 });
}
export function createJvmModuleCompilerBinding(facts,cuts){
 const body={kind:'JvmModuleCompilerBinding',version:1,facts,selectors:jvmModuleCompilerSelectors(facts,cuts)};
 return {...body,digest:sha(stable(body))};
}
export function validateJvmModuleCompilerBinding(value,{repositoryId,revision,image,cuts}){
 if(value?.kind==='JvmCompiledCallBinding')return validateJvmCompiledCallBinding(value,{repositoryId,revision,image,cuts});
 requireFact(value&&Object.keys(value).sort().join(',')==='digest,facts,kind,selectors,version'&&value.kind==='JvmModuleCompilerBinding'&&value.version===1,'Java controlled execution lacks compiler binding');
 const sourcePaths=[...new Set(cuts.map(cut=>cut.coordinate.importer))].sort();
 const facts=validateJvmSourceFacts(value.facts,{repositoryId,revision,sourcePaths});
 requireFact(facts.classpath.image===image&&!facts.diagnostics.some(row=>row.kind==='ERROR'),'Java controlled compiler image or diagnostics differ');
 const expected=createJvmModuleCompilerBinding(facts,cuts);
 requireFact(stable(expected)===stable(value),'Java controlled compiler selectors differ');
 return value;
}
