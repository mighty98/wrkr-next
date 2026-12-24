import {assuranceDigest, canonicalAssuranceJson} from './assurance-json.mjs';

const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const integer = (value, low, high = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= low && value <= high;
const text = (value, maximum = 4096) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maximum && !value.includes('\0');
const relative = value => text(value) && !value.startsWith('/') && !value.includes('\\') && value.split('/').every(part => part && part !== '.' && part !== '..');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hex = value => typeof value === 'string' && /^0x(?:0|[1-9a-f][a-f0-9]*)$/u.test(value);
const same = (a,b) => canonicalAssuranceJson(a) === canonicalAssuranceJson(b);
function requireValue(condition, reason) { if (!condition) throw Error(`Invalid native entry witness: ${reason}`); }
function keys(value, expected) {
  requireValue(object(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value,key)), 'unexpected fields');
}
function sealed(value) { requireValue(object(value) && hash(value.digest), 'missing digest'); const {digest,...body} = value; requireValue(digest === assuranceDigest(body), 'digest differs'); }

export function validateNativeGoSelection(value) {
  keys(value,['modulePath','packagePath']);
  requireValue(relative(value.modulePath) && value.modulePath.split('/').at(-1) === 'go.mod'
    && (value.packagePath === '.' || relative(value.packagePath)), 'explicit Go module/package required');
  return value;
}

export function validateNativeGoInvocation(value) {
  keys(value,['nativeGoTarget','args','stdin']);
  validateNativeGoSelection(value.nativeGoTarget);
  requireValue(Array.isArray(value.args) && value.args.length <= 128 && value.args.every(arg => typeof arg === 'string' && !arg.includes('\0') && Buffer.byteLength(arg) <= 32768)
    && typeof value.stdin === 'string' && Buffer.byteLength(value.stdin) <= 1048576
    && Buffer.byteLength(canonicalAssuranceJson(value.args)) <= 65536, 'invocation exceeds bounds');
  return value;
}

/** Validates semantic joins only. The caller must first authenticate the worker
 * node receipt and its source grant; a self-hashed packet is not authority. */
export function validateNativeEntryWitness(value, {repositoryId,revision,input,output} = {}) {
  requireValue(object(value) && Buffer.byteLength(canonicalAssuranceJson(value)) <= 1048576, 'packet size');
  keys(value,['kind','version','source','invocation','buildReceipt','sourceMap','observation','integrity','cleanup','outputDigest','scope','causalCompleteness','digest']);
  requireValue(value.kind === 'WorldsNativeEntryWitness' && value.version === 1
    && value.scope === 'process-invocation-function-entry' && value.causalCompleteness === false, 'scope');
  sealed(value);
  keys(value.source,['repositoryId','revision']);
  requireValue(text(value.source.repositoryId) && /^[a-f0-9]{40}$/u.test(value.source.revision)
    && (repositoryId === undefined || repositoryId === value.source.repositoryId)
    && (revision === undefined || revision === value.source.revision), 'source identity');
  validateNativeGoInvocation(value.invocation);
  if (input !== undefined) { validateNativeGoInvocation(input); requireValue(same(input,value.invocation),'reviewed invocation changed'); }
  requireValue(hash(value.outputDigest), 'output digest');
  if (output !== undefined) requireValue(assuranceDigest(output) === value.outputDigest, 'output changed');

  const build = value.buildReceipt, map = value.sourceMap, observed = value.observation;
  keys(build,['kind','version','source','selection','compiler','selectedSources','artifacts','helperSources','image','sourceMapDigest','digest']);
  requireValue(build.kind === 'NativeGoEntryBuild' && build.version === 1 && hash(build.image), 'trusted build');
  sealed(build);
  keys(build.source,['repositoryId','revision','archiveDigest']);
  requireValue(build.source.repositoryId === value.source.repositoryId && build.source.revision === value.source.revision && hash(build.source.archiveDigest)
    && same(build.selection,value.invocation.nativeGoTarget), 'build source selection');
  keys(build.compiler,['image','version','target','argv']);
  requireValue(typeof build.compiler.image === 'string' && /(?:^|@)sha256:[a-f0-9]{64}$/u.test(build.compiler.image)
    && text(build.compiler.version) && build.compiler.target === 'linux/arm64'
    && Array.isArray(build.compiler.argv) && build.compiler.argv.every(arg => text(arg))
    && build.compiler.argv.includes('-trimpath') && build.compiler.argv.includes('-buildvcs=false'), 'operator compiler');
  requireValue(Array.isArray(build.selectedSources) && build.selectedSources.length > 0 && build.selectedSources.length <= 256, 'source inventory');
  const sources = new Map();
  for (const source of build.selectedSources) {
    keys(source,['path','digest','bytes']);
    requireValue(relative(source.path) && hash(source.digest) && integer(source.bytes,0,1048576) && !sources.has(source.path), 'source bytes');
    sources.set(source.path,source);
  }
  keys(build.artifacts,['target','launcher','observer']);
  for (const artifact of Object.values(build.artifacts)) { keys(artifact,['digest','bytes']); requireValue(hash(artifact.digest) && integer(artifact.bytes,1,134217728),'artifact'); }
  keys(build.helperSources,['mapper','launcher','observer']);
  requireValue(Object.values(build.helperSources).every(hash) && build.sourceMapDigest === assuranceDigest(map), 'helper/map identity');
  keys(map,['kind','version','architecture','executableDigest','executableBytes','functions','declaredFunctions','mappedFunctions','scope','limitations']);
  requireValue(map.kind === 'WorldsGoNativeEntryMap' && map.version === 1 && map.architecture === 'arm64'
    && map.scope === 'named-function-entry-only' && map.executableDigest === build.artifacts.target.digest
    && map.executableBytes === build.artifacts.target.bytes && Array.isArray(map.functions) && map.functions.length > 0 && map.functions.length <= 64
    && map.mappedFunctions === map.functions.length && integer(map.declaredFunctions,map.mappedFunctions)
    && same(map.limitations,['inlined-or-eliminated-functions-unobserved','not-line-or-branch-coverage','compiler-map-requires-operator-build-provenance']), 'compiler entry map');
  const functions = new Map(), offsets = new Set();
  for (const fn of map.functions) {
    keys(fn,['symbol','path','sourceDigest','startLine','endLine','byteStart','byteEnd','entryPC','fileOffset']);
    const source = sources.get(fn.path);
    requireValue(source && source.digest === fn.sourceDigest && text(fn.symbol) && integer(fn.startLine,1) && integer(fn.endLine,fn.startLine)
      && integer(fn.byteStart,0) && integer(fn.byteEnd,fn.byteStart+1,source.bytes) && hex(fn.entryPC) && hex(fn.fileOffset)
      && BigInt(fn.fileOffset) < BigInt(map.executableBytes) && !functions.has(fn.symbol) && !offsets.has(fn.fileOffset), 'function coordinate');
    functions.set(fn.symbol,fn); offsets.add(fn.fileOffset);
  }
  keys(observed,['kind','version','scope','causalCompleteness','attachment','inheritance','execIntegrityGate','execMapsDigest','executableDigest','observerSourceDigest','seals','processExited','eventFdsClosed','sessionId','initPid','pid','initStartTimeTicks','startTimeTicks','device','inode','uprobePmuType','threadLimit','functionLimit','observedThreads','threadLifecycles','functions']);
  requireValue(object(observed) && observed.kind === 'WorldsNativeEntryCounters' && observed.version === 1
    && observed.scope === value.scope && observed.causalCompleteness === false && observed.attachment === 'before-initial-exec'
    && observed.inheritance === 'none-per-thread-clone-stop' && observed.execIntegrityGate === 'ptrace-exec-stop-sealed-inode-no-trusted-pc-alias'
    && hash(observed.execMapsDigest) && observed.executableDigest === map.executableDigest
    && observed.observerSourceDigest === build.helperSources.observer && observed.seals === 15
    && observed.processExited === true && observed.eventFdsClosed === true && text(observed.sessionId,128)
    && integer(observed.initPid,1) && integer(observed.pid,1) && observed.initPid !== observed.pid
    && /^[0-9]+$/u.test(observed.initStartTimeTicks) && /^[0-9]+$/u.test(observed.startTimeTicks)
    && integer(observed.device,0) && integer(observed.inode,1) && integer(observed.uprobePmuType,1)
    && integer(observed.threadLimit,1,64) && integer(observed.functionLimit,map.functions.length,64)
    && integer(observed.observedThreads,1,observed.threadLimit), 'kernel observation identity');
  requireValue(object(observed.threadLifecycles) && Object.keys(observed.threadLifecycles).length === observed.observedThreads
    && Array.isArray(observed.functions) && observed.functions.length === observed.observedThreads * map.functions.length, 'thread completeness');
  const threads = new Map();
  for (const [tid,thread] of Object.entries(observed.threadLifecycles)) {
    keys(thread,['tid','startTimeTicks','terminalStatus','exitObserved']);
    requireValue(integer(thread.tid,1) && tid === String(thread.tid) && !threads.has(thread.tid) && typeof thread.startTimeTicks === 'string' && /^[0-9]+$/u.test(thread.startTimeTicks)
      && integer(thread.terminalStatus,0,65535) && thread.exitObserved === true, 'thread lifecycle');
    threads.set(thread.tid,thread);
  }
  requireValue(threads.get(observed.pid)?.startTimeTicks === observed.startTimeTicks, 'initial process');
  if (output !== undefined) {
    keys(output,['stdout','stderr','exitCode']);
    const status = threads.get(observed.pid).terminalStatus;
    const signal = status & 127, expectedExit = signal === 0 ? (status >>> 8) & 255 : 128 + signal;
    requireValue(typeof output.stdout === 'string' && typeof output.stderr === 'string' && integer(output.exitCode,0,255)
      && signal !== 127 && output.exitCode === expectedExit, 'process termination/output');
  }
  const counts = new Map(), seen = new Set();
  for (const row of observed.functions) {
    keys(row,['tid','symbol','fileOffset','count','timeEnabledNs','timeRunningNs']);
    const fn = functions.get(row.symbol), key = `${row.tid}:${row.symbol}`;
    requireValue(threads.has(row.tid) && fn && fn.fileOffset === row.fileOffset && !seen.has(key)
      && integer(row.count,0) && integer(row.timeEnabledNs,row.count > 0 ? 1 : 0) && row.timeRunningNs === row.timeEnabledNs, 'incomplete or multiplexed counter');
    seen.add(key);
    const total = (counts.get(row.symbol) ?? 0) + row.count;
    requireValue(Number.isSafeInteger(total), 'counter overflow'); counts.set(row.symbol,total);
  }
  const integrity = value.integrity;
  keys(integrity,['policy','targetContainerId','observerContainerId','targetImage','observerImage','launcherDigest','observerDigest','targetUser','readOnlyRootfs','noNewPrivileges','targetCapabilities','network','observerPidMode','observerPrivilegeProfile','observerCapabilities']);
  const observerCaps = ['DAC_READ_SEARCH','KILL','PERFMON','SYS_PTRACE',...(integrity.observerPrivilegeProfile === 'legacy-perf-sys-admin' ? ['SYS_ADMIN'] : [])].sort();
  requireValue(integrity.policy === 'static-stdio-aarch64-v1' && /^[a-f0-9]{64}$/u.test(integrity.targetContainerId)
    && /^[a-f0-9]{64}$/u.test(integrity.observerContainerId) && integrity.targetContainerId !== integrity.observerContainerId
    && integrity.targetImage === build.image && integrity.observerImage === build.image
    && integrity.launcherDigest === build.artifacts.launcher.digest && integrity.observerDigest === build.artifacts.observer.digest
    && /^[1-9][0-9]*(?::[0-9]+)?$/u.test(integrity.targetUser) && integrity.readOnlyRootfs === true && integrity.noNewPrivileges === true
    && Array.isArray(integrity.targetCapabilities) && integrity.targetCapabilities.length === 0
    && integrity.network === 'none' && integrity.observerPidMode === 'host'
    && ['perfmon','legacy-perf-sys-admin'].includes(integrity.observerPrivilegeProfile)
    && Array.isArray(integrity.observerCapabilities) && same([...integrity.observerCapabilities].sort(),observerCaps), 'container integrity');
  keys(value.cleanup,['targetRemoved','observerRemoved']);
  requireValue(value.cleanup.targetRemoved === true && value.cleanup.observerRemoved === true, 'cleanup');
  return {witness:value, observedFunctions:map.functions.filter(fn => counts.get(fn.symbol) > 0).map(fn => ({...fn,count:counts.get(fn.symbol)}))};
}
