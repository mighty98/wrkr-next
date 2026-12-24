import {assuranceDigest} from '../../../worlds-contracts/src/assurance-json.mjs';
import {validateNativeGoInvocation, validateNativeEntryWitness} from '../../../worlds-contracts/src/native-entry-witness.mjs';
import {prepareNativeGoEntryBuild} from '@thewrkr/worlds-worker/core/native-go-entry-build';
import {executeNativeEntryContainer} from '@thewrkr/worlds-worker/container/native-entry-container-runner';

export function validateNativeEntryPolicy(policy) {
  if (policy && typeof policy === 'object' && !Array.isArray(policy)) policy = {observerPrivilegeProfile:'perfmon',...policy};
  const fields = ['toolchainImage','sourceBytes','outputBytes','artifactBytes','memoryMiB','cpus','pids','timeoutMs','maxThreads','maxFunctions','observerPrivilegeProfile'];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || Object.keys(policy).length !== fields.length || fields.some(key => !Object.hasOwn(policy,key))
    || typeof policy.toolchainImage !== 'string' || !/(?:^|@)sha256:[a-f0-9]{64}$/u.test(policy.toolchainImage)) throw Error('Native entry observation requires an explicit operator compiler and resource policy');
  for (const [key,low,high] of [['sourceBytes',1,16*1024*1024],['outputBytes',1,1024*1024],['artifactBytes',1,128*1024*1024],['memoryMiB',64,16384],['pids',2,1024],['timeoutMs',1,60000],['maxThreads',1,64],['maxFunctions',1,64]]) {
    if (!Number.isSafeInteger(policy[key]) || policy[key] < low || policy[key] > high) throw Error(`Invalid native entry ${key} policy`);
  }
  if (!Number.isFinite(policy.cpus) || policy.cpus <= 0 || policy.cpus > 64 || policy.pids < policy.maxThreads + 1) throw Error('Native entry CPU/thread policy differs from container capacity');
  if (!['perfmon','legacy-perf-sys-admin'].includes(policy.observerPrivilegeProfile)) throw Error('Unknown operator native observer privilege profile');
  return structuredClone(policy);
}

export async function executeNativeGoEntry({source,input,backend,policy,signal}) {
  validateNativeGoInvocation(input);
  const limits = validateNativeEntryPolicy(policy);
  if (!source || typeof source.repositoryId !== 'string' || !source.repositoryId || !/^[a-f0-9]{40}$/u.test(source.revision)) throw Error('Native entry execution requires pinned repository authority');
  let prepared, execution, failed;
  try {
    prepared = await prepareNativeGoEntryBuild({source,backend,selection:input.nativeGoTarget,toolchainImage:limits.toolchainImage,signal,limits});
    if (prepared.sourceMap.functions.length > limits.maxFunctions) throw Error('Selected source exceeds the configured native function observation limit');
    execution = await executeNativeEntryContainer({backend,image:prepared.image,sourceMap:prepared.sourceMap,buildReceipt:prepared.buildReceipt,args:input.args,stdin:input.stdin,signal,limits});
  } catch (error) { failed = error; }
  // A failed cleanup never yields a successful receipt. Keep both failure
  // causes when the execution and resource release independently fail.
  try { await prepared?.dispose(); } catch (error) { failed = failed ? new AggregateError([failed,error],'Native execution and build cleanup failed') : error; }
  if (failed) throw failed;
  signal?.throwIfAborted();
  const body = {
    kind:'WorldsNativeEntryWitness',version:1,
    source:{repositoryId:source.repositoryId,revision:source.revision},invocation:structuredClone(input),
    buildReceipt:prepared.buildReceipt,sourceMap:prepared.sourceMap,
    observation:execution.observation,integrity:execution.integrity,cleanup:execution.cleanup,
    outputDigest:assuranceDigest(execution.output),scope:'process-invocation-function-entry',causalCompleteness:false,
  };
  const evidence = {...body,digest:assuranceDigest(body)};
  validateNativeEntryWitness(evidence,{repositoryId:source.repositoryId,revision:source.revision,input,output:execution.output});
  return {output:execution.output,evidence};
}
