import {verifyJvmCompiledCallSources,createJvmCompiledCallBinding} from '@thewrkr/worlds-contracts/jvm-compiled-calls';
import {execFileSync} from 'node:child_process';
import {createJvmSourceAuthority} from '@thewrkr/worlds-worker/jvm/jvm-source-authority';
import {verifyJvmSourceBytes,createJvmModuleCompilerBinding} from '@thewrkr/worlds-contracts/jvm-source-facts';

/** Source attribution chooses exact bytecode signatures; it is not an execution witness. */
export async function bindJvmModuleSelectors(tier, {source, runtime, options, signal}) {
  if (tier.discovered.language !== 'jvm') return null;
  if (!source || !runtime?.image || !options) throw Error('Java controlled execution requires compiler-bound source and runtime image');
  const cuts=tier.guestPlan.cuts;
  const sourcePaths=[...new Set(cuts.map(cut=>cut.coordinate.importer))].sort();
  const compiled=sourcePaths.some(path=>path.endsWith('.kt'));
  if(sourcePaths.some(path=>!path.endsWith('.java')&&!path.endsWith('.kt')))throw Error('Unsupported JVM source profile');
  const facts=await createJvmSourceAuthority({...options,compilerRuntime:runtime,compiledCalls:compiled})(source,{tenantId:source.tenantId,repositoryId:source.repositoryId,revision:source.revision,sourceAccessRef:source.sourceAccessRef,sourcePaths},{signal});
  if(facts.classpath.image!==runtime.image)throw Error('Java control compiler classpath differs from the launched image');
  if(!compiled&&facts.diagnostics.some(item=>item.kind==='ERROR'))throw Error('Java control source has unresolved compiler diagnostics');
  const files=new Map(sourcePaths.map(path=>[path,execFileSync('git',['-C',source.repository,'show',source.revision+':'+path],{maxBuffer:1024*1024,encoding:'utf8',stdio:['ignore','pipe','pipe']})]));
  (compiled?verifyJvmCompiledCallSources:verifyJvmSourceBytes)(facts,files);
  const binding=(compiled?createJvmCompiledCallBinding:createJvmModuleCompilerBinding)(facts,cuts);
  return {facts,binding,selectors:new Map(binding.selectors.map(row=>[row.candidateId,row.invocations]))};
}
