import {validateJvmOperationResult} from '@thewrkr/worlds-contracts/jvm-operation-result';
import {renderJvmMemberResolution,bindJvmProductMembers} from '@thewrkr/worlds-worker/jvm/jvm-invocation-authority';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {consumeJvmGradleMaterialization} from '@thewrkr/worlds-worker/jvm/jvm-gradle-materialization';
import {compileJvmOperationPlan,deriveJvmRuntimeClasspath,digest,bytesDigest} from '@thewrkr/worlds-worker/jvm/jvm-build-contract';
const fail=message=>{throw Object.assign(Error(message),{code:'JVM_OPERATION_INVALID'});};
// Java Unicode escapes are processed before tokenization. Use ordinary escaped
// source strings so embedded quote/backslash/newline cannot become Java code.
const q=value=>JSON.stringify(value).replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
export function compileJvmOperationRunner(materialization,selection,input,nonce,requireProduct=false){
 const consumed=consumeJvmGradleMaterialization(materialization,selection),plan=compileJvmOperationPlan(materialization.receipt,input);
 if(!/^[a-f0-9-]{36}$/u.test(nonce??''))fail('Owned operation nonce required');
 // A missing required artifact may not be silently changed into a shorter
 // execution classpath. Measurement must first resolve its classification.
 const classpath=deriveJvmRuntimeClasspath(consumed);if(classpath.some(item=>item.includes(':')))fail('JVM classpath contains unsupported delimiter');
 return {...renderJvmOperationSource(plan,classpath,nonce,requireProduct),plan,classpath};
}
// Pure source rendering grants no execution authority. Execution recompiles from
// a validated plan only after consuming the process-owned image/model lease.
export function renderJvmOperationSource(plan,classpath,nonce,requireProduct=false){
 const refs=new Map();const statements=[];
 const arg=(value,type)=>{if(Object.hasOwn(value,'ref'))return `values[${refs.get(value.ref)}]`;const literal=value.literal;if(literal===null)return 'null';if(typeof literal==='string'){if(type==='char'||type==='java.lang.Character'){if(literal.length!==1)fail('Character argument requires one UTF-16 code unit');return `Character.valueOf(${q(literal)}.charAt(0))`;}return q(literal);}if(typeof literal==='boolean')return literal?'Boolean.TRUE':'Boolean.FALSE';const primitive=({'java.lang.Byte':'byte','java.lang.Short':'short','java.lang.Integer':'int','java.lang.Long':'long','java.lang.Float':'float','java.lang.Double':'double'})[type]??type;if(['byte','short','int','long'].includes(primitive)){if(!Number.isSafeInteger(literal))fail('Integer operation argument exceeds exact numeric domain');const boxed={byte:'Byte',short:'Short',int:'Integer',long:'Long'}[primitive];return `${boxed}.valueOf(${q(String(literal))})`;}return `${primitive==='float'?'Float':'Double'}.valueOf(${q(String(literal))})`;};
 for(const step of plan.steps){const index=refs.size;const args=step.arguments.map((value,i)=>arg(value,step.parameterTypes[i]));statements.push(`current=${q(step.id)}; values[${index}]=bound(step(${q(step.kind)},${q(step.className)},${step.member===null?'null':q(step.member)},new String[]{${step.parameterTypes.map(q).join(',')}},new Object[]{${args.join(',')}},${step.receiver===null?'null':`values[${refs.get(step.receiver)}]`}));`);refs.set(step.id,index);}
 const source=`import java.lang.reflect.*;
import java.net.*;
import java.nio.file.*;
import java.util.*;
public final class WorldsJvmOperation {
 static final Set<String> allowed=new HashSet<>(Arrays.asList(${classpath.map(q).join(',')}));
 static final Map<String,String> bindings=new TreeMap<>();
 static String current="setup";
 static final List<String> reached=new ArrayList<>();
 static Class<?> type(String name)throws Exception {
  switch(name){case "boolean":return boolean.class;case "byte":return byte.class;case "short":return short.class;case "int":return int.class;case "long":return long.class;case "float":return float.class;case "double":return double.class;case "char":return char.class;case "void":return void.class;}
  if(name.endsWith("[]"))return Array.newInstance(type(name.substring(0,name.length()-2)),0).getClass();
  Class<?> value=Class.forName(name,false,WorldsJvmOperation.class.getClassLoader());bind(value);return value;
 }
 static void bind(Class<?> value)throws Exception {
  if(value.isArray()){bind(value.getComponentType());return;}if(value.isPrimitive())return;
  var code=value.getProtectionDomain().getCodeSource();
  if(code==null){if(!(value.getName().startsWith("java.")||value.getName().startsWith("javax.")||value.getName().startsWith("jdk."))||value.getClassLoader()!=null&&value.getClassLoader()!=ClassLoader.getPlatformClassLoader())throw new SecurityException("Unbound bootstrap class");bindings.put(value.getName(),"jdk");return;}
  String source=Paths.get(code.getLocation().toURI()).toRealPath().toString();if(!allowed.contains(source))throw new SecurityException("Class outside inventoried runtime artifacts");bindings.put(value.getName(),source);
 }
 static Object step(String kind,String name,String member,String[] names,Object[] arguments,Object receiver)throws Exception {
  if(receiver!=null)bind(receiver.getClass());for(Object argument:arguments)if(argument!=null)bind(argument.getClass());
  Class<?> owner=type(name);Class<?>[] parameters=new Class<?>[names.length];for(int i=0;i<names.length;i++)parameters[i]=type(names[i]);
  if(kind.equals("construct")){Constructor<?> constructor=owner.getConstructor(parameters);bind(constructor.getDeclaringClass());try{Object value=constructor.newInstance(arguments);reached.add(current);return value;}catch(InvocationTargetException target){reached.add(current);throw target;}}
  if(kind.equals("static-field")){Field field=owner.getField(member);if(!Modifier.isStatic(field.getModifiers()))throw new IllegalArgumentException("Field is not static");bind(field.getDeclaringClass());return field.get(null);}
  Method method=owner.getMethod(member,parameters);bind(method.getDeclaringClass());boolean isStatic=Modifier.isStatic(method.getModifiers());if(kind.equals("static")!=isStatic||!isStatic&&!owner.isInstance(receiver))throw new IllegalArgumentException("Method receiver mismatch");try{Object value=method.invoke(receiver,arguments);reached.add(current);return value;}catch(InvocationTargetException target){reached.add(current);throw target;}
 }
 static Object bound(Object value)throws Exception {if(value!=null)bind(value.getClass());return value;}
 static String escape(String text){StringBuilder out=new StringBuilder("\\\"");for(int i=0;i<Math.min(text.length(),32768);i++){char c=text.charAt(i);if(c=='\\"'||c=='\\\\')out.append('\\\\').append(c);else if(c<32)out.append(String.format("\\\\u%04x",(int)c));else out.append(c);}return out.append('\\"').toString();}
 static String value(Object value){if(value==null)return "null";if(value instanceof String||value instanceof Character)return escape(value.toString());if(value instanceof Boolean||value instanceof Byte||value instanceof Short||value instanceof Integer||value instanceof Long)return value.toString();if(value instanceof Double&&Double.isFinite((Double)value)||value instanceof Float&&Float.isFinite((Float)value))return value.toString();return "{\\\"class\\\":"+escape(value.getClass().getName())+"}";}
 static String reached(){return reached.stream().map(WorldsJvmOperation::escape).collect(java.util.stream.Collectors.joining(",","[","]"));}
 static String exceptionDigest(String message){try{String bounded=message.substring(0,Math.min(message.length(),32768));return "sha256:"+java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(bounded.getBytes(java.nio.charset.StandardCharsets.UTF_8)));}catch(java.security.NoSuchAlgorithmException failure){throw new IllegalStateException("Required SHA-256 unavailable");}}
 static String bindings(){StringJoiner out=new StringJoiner(",","{","}");for(var entry:bindings.entrySet())out.add(escape(entry.getKey())+":"+escape(entry.getValue()));return out.toString();}
 public static void main(String[] ignored){Object[] values=new Object[${refs.size}];String result;try{
 ${statements.join('\n ')}
 result="{\\\"status\\\":\\\"returned\\\",\\\"value\\\":"+value(values[${refs.get(plan.result)}]) +"}";
 }catch(Throwable failure){while(failure instanceof InvocationTargetException&&failure.getCause()!=null)failure=failure.getCause();result="{\\\"status\\\":\\\"threw\\\",\\\"step\\\":"+escape(current)+",\\\"class\\\":"+escape(failure.getClass().getName())+",\\\"messageDigest\\\":"+escape(exceptionDigest(String.valueOf(failure.getMessage())))+",\\\"messageDigestScope\\\":\\\"utf8-first-32768-utf16-code-units\\\""+"}";}
 System.out.println("WORLDS_JVM_${nonce}="+"{\\\"result\\\":"+result+",\\\"bindings\\\":"+bindings()+${requireProduct?'" ,\\\"reached\\\":"+reached()+':''}"}");
 }
}
`;
 return {source,runnerDigest:bytesDigest(source)};
}
/** Generic repository-library observation. All execution remains in the owned
 * networkless cell; runtime class membership is recorded, never causal closure. */
export async function executeJvmOperation({source,selection,materialization,input,backend,signal,timeoutMs=60000,memoryMiB=384,cpus=1,requireProduct=false}){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>120000||!Number.isSafeInteger(memoryMiB)||memoryMiB<256||memoryMiB>1024||!Number.isFinite(cpus)||cpus<=0||cpus>2)fail('Invalid JVM operation budget');
 source=structuredClone(source);selection=structuredClone(selection);
 if(source.revision!==selection.revision)fail('Operation source differs from owned selection');const nonce=randomUUID(),compiled=compileJvmOperationRunner(materialization,selection,input,nonce,requireProduct),name='pw-assurance-jvm-operation-'+randomUUID();let files,lease,invocation;
 try{
  files=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});await fs.writeFile(path.join(files.directory,'WorldsJvmOperation.java'),compiled.source,{flag:'wx',mode:0o600});
  lease=await createAssuranceContainerLease({backend,source,name,ttlMs:timeoutMs+180000});
  await backend.run(['create',...lease.createArguments,'--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory',memoryMiB+'m','--memory-swap',memoryMiB+'m','--cpus',String(cpus),'--pids-limit','64','--tmpfs','/worlds-operation:rw,nosuid,nodev,size=32m','--workdir','/worlds-operation','--entrypoint','/bin/sleep',materialization.receipt.image,String(Math.ceil((timeoutMs+150000)/1000))],{signal});await backend.run(['start',name],{signal});
  if(typeof backend.writeStdin!=='function')fail('Owned JVM backend cannot stream into the operation tmpfs');
  signal?.throwIfAborted();
  await backend.writeStdin(['exec','-i',name,'/bin/sh','-c','umask 077; set -C; cat > /worlds-operation/WorldsJvmOperation.java'],Buffer.from(compiled.source),{timeout:Math.min(timeoutMs,10000)});
  signal?.throwIfAborted();
  const transferred=(await backend.run(['exec',name,'sha256sum','--','/worlds-operation/WorldsJvmOperation.java'],{signal,maxBuffer:1024})).trim();
  if(transferred!==compiled.runnerDigest.slice(7)+'  /worlds-operation/WorldsJvmOperation.java')fail('JVM operation runner transfer differs');
  // Main class source is worker-generated from reviewed literals, never user Java.
  await backend.run(['exec',name,'env','-u','JAVA_TOOL_OPTIONS','-u','JDK_JAVA_OPTIONS','-u','_JAVA_OPTIONS','-u','CLASSPATH','javac','-J-Xmx128m','-d','/worlds-operation','/worlds-operation/WorldsJvmOperation.java'],{signal,timeout:30000,maxBuffer:65536});
  if(requireProduct){
   const resolver=renderJvmMemberResolution(compiled.plan);
   await backend.writeStdin(['exec','-i',name,'/bin/sh','-c','umask 077; set -C; cat > /worlds-operation/WorldsJvmMembers.java'],Buffer.from(resolver.source),{timeout:Math.min(timeoutMs,10000)});
   const transferredResolver=(await backend.run(['exec',name,'sha256sum','--','/worlds-operation/WorldsJvmMembers.java'],{signal,maxBuffer:1024})).trim();if(transferredResolver!==resolver.resolverDigest.slice(7)+'  /worlds-operation/WorldsJvmMembers.java')fail('JVM member resolver transfer differs');
   await backend.run(['exec',name,'env','-u','JAVA_TOOL_OPTIONS','-u','JDK_JAVA_OPTIONS','-u','_JAVA_OPTIONS','-u','CLASSPATH','javac','-J-Xmx128m','-d','/worlds-operation','/worlds-operation/WorldsJvmMembers.java'],{signal,timeout:30000,maxBuffer:65536});
   const resolved=await backend.run(['exec',name,'env','-u','JAVA_TOOL_OPTIONS','-u','JDK_JAVA_OPTIONS','-u','_JAVA_OPTIONS','-u','CLASSPATH','java','-Xmx128m','-cp',['/worlds-operation',...compiled.classpath].join(':'),'WorldsJvmMembers'],{signal,timeout:Math.min(timeoutMs,30000),maxBuffer:1048576});
   invocation=bindJvmProductMembers({rows:JSON.parse(resolved),plan:compiled.plan,modelReceipt:materialization.receipt,resolverDigest:resolver.resolverDigest,runnerDigest:compiled.runnerDigest});
  }
  consumeJvmGradleMaterialization(materialization,selection);
  const logs=await backend.run(['exec',name,'env','-u','JAVA_TOOL_OPTIONS','-u','JDK_JAVA_OPTIONS','-u','_JAVA_OPTIONS','-u','CLASSPATH','java','-Xmx'+Math.floor(memoryMiB/2)+'m','-cp',['/worlds-operation',...compiled.classpath].join(':'),'WorldsJvmOperation'],{signal,timeout:timeoutMs,maxBuffer:1024*1024,includeStderr:true});
  const prefix='WORLDS_JVM_'+nonce+'=',lines=logs.split(/\r?\n/u).filter(line=>line.startsWith(prefix));if(lines.length!==1)fail('JVM operation did not emit one owned protocol frame');const observation=JSON.parse(lines[0].slice(prefix.length));
  if(!observation||Object.keys(observation).sort().join(',')!==(requireProduct?'bindings,reached,result':'bindings,result')||!observation.bindings||Array.isArray(observation.bindings)||typeof observation.bindings!=='object'||Object.keys(observation.bindings).length>512||Object.entries(observation.bindings).some(([name,origin])=>typeof name!=='string'||typeof origin!=='string'||origin!=='jdk'&&!compiled.classpath.includes(origin))||!['returned','threw'].includes(observation.result?.status))fail('JVM operation protocol is malformed');
  validateJvmOperationResult(observation.result,{stepIds:compiled.plan.steps.map(step=>step.id)});
  if(requireProduct&&(!Array.isArray(observation.reached)||observation.reached.length>64||observation.reached.some(id=>!compiled.plan.steps.some(s=>s.id===id))||!invocation.productMembers.some(m=>observation.reached.includes(m.stepId))))fail('No bound product operation was reached');
  consumeJvmGradleMaterialization(materialization,selection);
  await lease.close();lease=null;
  const body={kind:'JvmOperationObservation',version:3,...(invocation?{invocation}:{}),source:{revision:source.revision,tree:selection.tree},image:materialization.receipt.image,modelReceiptDigest:materialization.receipt.digest,operationPlanDigest:compiled.plan.digest,runnerDigest:compiled.runnerDigest,output:observation,logsDigest:bytesDigest(logs),network:'none',resources:{timeoutMs,memoryMiB,cpus},scope:'reflected-declarations-and-concrete-receiver-argument-result-classes',evidenceAuthority:'repository-influenced-protocol-with-observed-class-membership',protocolAuthenticity:'not-established',codeAuthority:requireProduct?'owned-compiled-product-operation':'none',codeCoverage:'causal-completeness-not-established',causalCompleteness:false,cleanupVerified:true,unknowns:[...materialization.receipt.unknowns,'same-process-protocol-authenticity','transitive-and-dynamic-call-closure',...(requireProduct?['virtual-dispatch-target-not-established','compiler-source-map-not-established']:[])]};return Object.freeze({...body,digest:digest(body)});
 }finally{try{await lease?.close();}finally{await files?.close();}}
}
