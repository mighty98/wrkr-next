import path from 'node:path';
import {createHash} from 'node:crypto';
export const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
export const digest=value=>'sha256:'+createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const bytesDigest=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
export const relativePath=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!path.posix.isAbsolute(value)&&!/[\\\0\r\n]/u.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
export const HASH=/^sha256:[a-f0-9]{64}$/u;
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const requireFact=(fact,message)=>{if(!fact)throw Object.assign(Error(message),{code:'JVM_MODEL_INVALID'});};
const exact=(value,keys)=>plain(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
export const ownedPath=value=>typeof value==='string'&&(value.startsWith('/src/')||value.startsWith('/worlds-gradle-cache/'))&&relativePath(value.slice(1));
export function verifyJvmGradleSelectionShape(value){
 requireFact(plain(value)&&value.kind==='JvmGradleBuildSelection'&&value.version===1&&HASH.test(value.digest)&&digest((({digest:ignored,...body})=>body)(value))===value.digest&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.revision)&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.tree)&&(value.root==='.'||relativePath(value.root))&&relativePath(value.buildFile)&&/\.gradle(?:\.kts)?$/u.test(value.buildFile)&&/^:(?:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*)?$/u.test(value.projectPath)&&value.sourceSet==='main'&&/^\d+\.\d+(?:\.\d+)?$/u.test(value.gradle?.version)&&value.gradle.url==='https://services.gradle.org/distributions/gradle-'+value.gradle.version+'-bin.zip'&&/^[a-f0-9]{64}$/u.test(value.gradle.sha256)&&value.jdk?.vendor==='temurin'&&/^\d+\.\d+\.\d+(?:\.\d+)?$/u.test(value.jdk.version)&&Number(value.jdk.version.split('.')[0])>=17&&value.executionAuthority==='none'&&value.causalCompleteness===false&&value.sourcePolicy==='exact-git-blobs-v2','Invalid source-bound JVM selection');return value;
}
/** The native producer reports its effective model; image scanning corroborates
 * every output byte separately. Neither establishes effect/source completeness. */
export function verifyJvmGradleNativeModel(selection,value){
 verifyJvmGradleSelectionShape(selection);
 requireFact(exact(value,['kind','version','selectionDigest','gradleVersion','javaVersion','javaVendor','projectPath','buildFile','sourceSet','classTask','javaCompilers','otherCompileTasks','missingClasspath','outputs','classpath','sources','causalCompleteness',...(value?.version===2?['classpathCount','emptyClasspathOutputs']:[])]),'Unexpected native JVM model fields');
 requireFact(value.kind==='JvmGradleNativeModel'&&[1,2].includes(value.version)&&value.selectionDigest===selection.digest&&value.gradleVersion===selection.gradle.version&&value.javaVersion===selection.jdk.version&&/Adoptium|Temurin/u.test(value.javaVendor)&&value.projectPath===selection.projectPath&&value.buildFile==='/src/'+selection.buildFile&&value.sourceSet==='main'&&value.causalCompleteness===false&&/^[A-Za-z][A-Za-z0-9_]*$/u.test(value.classTask),'Native JVM selection or toolchain differs');
 requireFact(Array.isArray(value.javaCompilers)&&value.javaCompilers.length<=4096&&value.javaCompilers.every(item=>exact(item,['task','version','vendor','installation'])&&typeof item.task==='string'&&item.task.startsWith(':')&&(item.version===selection.jdk.version||item.version.startsWith(selection.jdk.version+'+'))&&/Adoptium|Temurin/u.test(item.vendor)&&item.installation==='/opt/java/openjdk'),'Native Java compiler differs from owned JDK');
 requireFact(Array.isArray(value.otherCompileTasks)&&value.otherCompileTasks.length<=4096&&value.otherCompileTasks.every(item=>exact(item,['task','type'])&&typeof item.task==='string'&&typeof item.type==='string'),'Invalid additional compiler inventory');
 requireFact(Array.isArray(value.missingClasspath)&&value.missingClasspath.length<=4096&&value.missingClasspath.every(ownedPath),'Invalid missing classpath inventory');
 const all=new Map();
 for(const entries of [value.outputs,value.classpath]){
  requireFact(Array.isArray(entries)&&entries.length>0&&entries.length<=4096,'Empty or excessive JVM artifact roots');const seen=new Set();
  for(const entry of entries){requireFact(exact(entry,['path','kind','files'])&&ownedPath(entry.path)&&!seen.has(entry.path)&&['file','directory'].includes(entry.kind)&&Array.isArray(entry.files)&&entry.files.length<=100000,'Invalid JVM artifact root');seen.add(entry.path);const paths=new Set();
   if(entry.kind==='file')requireFact(entry.files.length===1&&entry.files[0].path===entry.path,'File artifact identity differs');
   for(const file of entry.files){requireFact(exact(file,['path','size','digest'])&&ownedPath(file.path)&&(entry.kind==='file'||file.path.startsWith(entry.path+'/'))&&!paths.has(file.path)&&Number.isSafeInteger(file.size)&&file.size>=0&&HASH.test(file.digest),'Invalid JVM artifact file');paths.add(file.path);const prior=all.get(file.path);requireFact(!prior||(prior.digest===file.digest&&prior.size===file.size),'Conflicting classpath bytes');all.set(file.path,file);}
  }
 }
 if(value.version===2){
  requireFact(Number.isSafeInteger(value.classpathCount)&&value.classpathCount>0&&value.classpathCount<=4096&&value.classpathCount===value.classpath.length+value.missingClasspath.length,'Invalid complete classpath count');
  const missing=new Set(value.missingClasspath),present=new Set(value.classpath.map(row=>row.path)),indexes=new Set(),paths=new Set();
  requireFact(missing.size===value.missingClasspath.length&&[...missing].every(p=>!present.has(p)),'Conflicting missing classpath paths');
  requireFact(Array.isArray(value.emptyClasspathOutputs)&&value.emptyClasspathOutputs.length<=value.missingClasspath.length,'Invalid empty classpath output inventory');
  for(const row of value.emptyClasspathOutputs){
   requireFact(exact(row,['path','index','task','taskType','destination','executed','noSource','sourceCount'])&&ownedPath(row.path)&&row.path.startsWith('/src/')&&row.destination===row.path&&missing.has(row.path)&&!paths.has(row.path)&&Number.isSafeInteger(row.index)&&row.index>=0&&row.index<value.classpathCount&&!indexes.has(row.index)&&row.task===(value.projectPath===':'?'':value.projectPath)+':processResources'&&row.taskType==='org.gradle.language.jvm.tasks.ProcessResources'&&row.executed===true&&row.noSource===true&&row.sourceCount===0,'Invalid declared empty resource output');
   paths.add(row.path);indexes.add(row.index);
  }
 }
 requireFact(all.size<=100000&&value.outputs.some(root=>root.files.some(file=>file.path.endsWith('.class'))),'No compiled class output or inventory bound exceeded');
 requireFact(Array.isArray(value.sources)&&value.sources.length<=100000,'Invalid source inventory');const sources=new Set();for(const source of value.sources){requireFact(exact(source,['path','digest'])&&source.path.startsWith('/src/')&&ownedPath(source.path)&&HASH.test(source.digest)&&!sources.has(source.path),'Invalid native source identity');sources.add(source.path);}
 return structuredClone(value);
}
/** Preserve declared absent resource URLs only after their native task witnesses
 * and final-image absence have been admitted by the owned materializer. */
export function deriveJvmRuntimeClasspath(model){
 const empty=model.emptyClasspathOutputs??[],missing=new Set(model.missingClasspath);
 requireFact(empty.length===missing.size&&empty.every(row=>missing.has(row.path)),'JVM operation classpath contains unresolved missing entries');
 if(!empty.length)return model.classpath.map(row=>row.path);
 const positions=new Map(empty.map(row=>[row.index,row.path]));let next=0;
 const result=Array.from({length:model.classpathCount},(_,index)=>positions.has(index)?positions.get(index):model.classpath[next++]?.path);
 requireFact(next===model.classpath.length&&result.every(ownedPath),'Incomplete runtime classpath order');return result;
}
/** Reviewed reflection operation plan. This is deliberately not a JUnit task,
 * source snippet, arbitrary classpath, service launcher or execution receipt. */
export function compileJvmOperationPlan(modelReceipt,input){
 requireFact(modelReceipt?.kind==='JvmGradleModelReceipt'&&HASH.test(modelReceipt.digest)&&modelReceipt.causalCompleteness===false&&digest((({digest:ignored,...body})=>body)(modelReceipt))===modelReceipt.digest,'Owned model receipt required');
 validateJvmOperationInput(input);
 const body={kind:'JvmReflectionOperationPlan',version:1,modelReceiptDigest:modelReceipt.digest,source:modelReceipt.source,image:modelReceipt.image,classpathDigest:digest(modelReceipt.model.version===2?{classpath:modelReceipt.model.classpath,classpathCount:modelReceipt.model.classpathCount,missingClasspath:modelReceipt.model.missingClasspath,emptyClasspathOutputs:modelReceipt.model.emptyClasspathOutputs}:modelReceipt.model.classpath),steps:structuredClone(input.steps),result:input.result,executionAuthority:'none',status:'reviewable-not-executable',requiredCapabilities:['owned-jvm-operation-runner','artifact-class-membership','verified-runtime-classpath'],codeCoverage:'not-established',effectClosure:false};return Object.freeze({...body,digest:digest(body)});
}

export function validateJvmOperationInput(input){
 requireFact(exact(input,['steps','result'])&&Array.isArray(input.steps)&&input.steps.length>0&&input.steps.length<=64,'Bounded reflection steps required');
 const className=value=>typeof value==='string'&&value.length<=512&&/^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*[A-Za-z_$][A-Za-z0-9_$]*(?:\[\])*$/u.test(value);
 const refs=new Set();let literalBytes=0;
 for(const step of input.steps){requireFact(exact(step,['id','kind','className','member','parameterTypes','arguments','receiver'])&&/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(step.id)&&!refs.has(step.id)&&['construct','static','invoke','static-field'].includes(step.kind)&&className(step.className)&&Array.isArray(step.parameterTypes)&&step.parameterTypes.length<=16&&step.parameterTypes.every(className)&&Array.isArray(step.arguments)&&step.arguments.length===step.parameterTypes.length,'Invalid reflection signature');
  requireFact(step.kind==='construct'?step.member===null&&step.receiver===null:step.kind==='static-field'?/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/u.test(step.member)&&step.receiver===null&&step.parameterTypes.length===0:/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/u.test(step.member)&& (step.kind==='static'?step.receiver===null:refs.has(step.receiver)),'Invalid reflection target');
  for(const arg of step.arguments){requireFact(plain(arg),'Invalid reflection argument');if(Object.hasOwn(arg,'ref'))requireFact(exact(arg,['ref'])&&refs.has(arg.ref),'Unknown operation reference');else {requireFact(exact(arg,['literal'])&&(arg.literal===null||['string','boolean','number'].includes(typeof arg.literal))&&(!(typeof arg.literal==='number')||Number.isFinite(arg.literal)),'Only scalar literals or prior references are admitted');literalBytes+=Buffer.byteLength(JSON.stringify(arg.literal));}}
  refs.add(step.id);
 }
 requireFact(refs.has(input.result)&&literalBytes<=65536,'Invalid operation result or excessive literals');
 return structuredClone(input);
}
