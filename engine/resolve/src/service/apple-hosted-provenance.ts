import { createHash } from 'node:crypto';
import { assuranceDigest } from '@thewrkr/worlds';

/** What the Cloud calls a repository (cloud/src/domain/code-source.ts). */
const codeId = (code: unknown): string => { const { baseUrl, id } = (code ?? {}) as { baseUrl?: unknown; id?: unknown }; return `source-${createHash('sha256').update(`${String(baseUrl)}\0${String(id)}`).digest('hex').slice(0, 24)}`; };

type Json = Record<string, unknown>;
const sha = /^sha256:[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const repository = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const runId = /^[1-9][0-9]{0,19}$/u;
const workflowPath = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/u;
const maxGitHubResponseBytes = 2_000_000;

/** The two GitHub-hosted surfaces and the exact observer each receipt must
 * come from. The iOS Simulator runs on the hosted Mac shared with the runner
 * and does not enforce the app sandbox: its receipt claims no sandbox, names
 * the simulator it owned, and its limit travels with every verification. */
const hostedSurfaces = {
  'macos-desktop': { platform: 'macos-desktop-github-v1', attestationScope: 'github-hosted-isolated-observer',
    modePolicy: 'mac-upload-normalized-v1', fidelity: null },
  'ios-simulator': { platform: 'ios-simulator-github-v1', attestationScope: 'github-hosted-shared-simulator',
    modePolicy: 'ios-simulator-upload-normalized-v1',
    fidelity: { code: 'ios-simulator-unsandboxed-shared-host', appSandboxEnforced: false, sharedHost: true } },
} as const;
type HostedSurface = keyof typeof hostedSurfaces;
const hostedSurface = (value: unknown): value is HostedSurface => value === 'macos-desktop' || value === 'ios-simulator';

function object(value: unknown, name: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${name} is missing.`);
  return value as Json;
}
function exactDigest(value: Json, name: string): string {
  const { digest, ...body } = value;
  if (typeof digest !== 'string' || !sha.test(digest) || digest !== assuranceDigest(body))
    throw Error(`${name} content digest differs.`);
  return digest;
}
function timestamp(value: unknown, name: string): number {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw Error(`${name} timestamp is invalid.`);
  return Date.parse(value);
}
function number(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw Error(`${name} identity is invalid.`);
  return value as number;
}
function id(value: unknown, name: string): string {
  if (typeof value !== 'string' || !runId.test(value) || !Number.isSafeInteger(Number(value)))
    throw Error(`${name} identity is invalid.`);
  return value;
}
function githubReader(fullName: string, token: string, request: typeof fetch) {
  if (!repository.test(fullName) || typeof token !== 'string' || !token || /[\r\n]/u.test(token))
    throw Error('GitHub Apple read authority is invalid.');
  return async (path: string): Promise<Json> => {
    const response = await request(`https://api.github.com/repos/${fullName}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', 'user-agent': 'the-wrkr-resolve-apple-provenance' },
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw Error(`GitHub Apple provider read failed (${response.status}).`);
    const declaredBytes = response.headers.get('content-length');
    if (declaredBytes !== null && (!/^[0-9]+$/u.test(declaredBytes)
      || Number(declaredBytes) > maxGitHubResponseBytes))
      throw Error('GitHub Apple provider response exceeds the review bound.');
    if (!response.body) throw Error('GitHub Apple provider response has no body.');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxGitHubResponseBytes) throw Error('GitHub Apple provider response exceeds the review bound.');
      chunks.push(chunk);
    }
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')), 'GitHub response');
  };
}

/** The caller supplies a control-owned retained dispatch and a GitHub read token.
 * Resolve re-reads provider state; no GitHub/runner JSON from the caller is
 * accepted. This checks provenance only. Customer code and the test controller
 * share the hosted Mac, so its own action/cleanup claims remain unverified. */
async function verifyLegacyAppleHostedProvenance(input: {
  dispatch: unknown; githubToken: string; fetch?: typeof fetch;
}): Promise<{
  kind: 'ResolveAppleHostedProvenance'; version: 1; dispatchId: string;
  sourceId: string; revision: string; caseDigest: string; runId: string;
  runAttempt: string; jobId: number; workflowSha: string; workflowFileDigest: string;
  quoteDigest: string; runnerReceiptDigest: string; settlementDigest: string;
  buildScriptPath: string; artifactDigest: string;
  sku: 'actions_macos'; jobStartedAt: string; jobCompletedAt: string;
  jobConclusion: string; runConclusion: string; chargedMinutes: number;
  customerChargedMicros: number; customerReturnedMicros: number; overQuotedDuration: boolean;
  providerRunVerified: true; runnerReceiptCoherent: true; customerSourceObserved: false;
  oidcReverified: false;
  actionObserved: false; cleanupObserved: false; verdict: 'unproven'; digest: string;
}> {
  const dispatch = object(input.dispatch, 'Apple dispatch');
  const quote = object(dispatch.quote, 'Apple quote');
  const casePlan = object(dispatch.casePlan, 'Apple approved case plan');
  const receipt = object(dispatch.runnerReceipt, 'Apple runner receipt');
  const settlement = object(dispatch.settlement, 'Apple settlement');
  const quoteDigest = exactDigest(quote, 'Apple quote');
  const runnerReceiptDigest = exactDigest(receipt, 'Apple runner receipt');
  const settlementDigest = exactDigest(settlement, 'Apple settlement');
  if (dispatch.status !== 'settled' || dispatch.quoteDigest !== quoteDigest
    || dispatch.receiptDigest !== runnerReceiptDigest
    || dispatch.id !== dispatch.attemptId || typeof dispatch.id !== 'string'
    || !/^[a-f0-9-]{36}$/u.test(dispatch.id)
    || typeof dispatch.workflowRepository !== 'string' || !repository.test(dispatch.workflowRepository)
    || typeof dispatch.workflowPath !== 'string' || !workflowPath.test(dispatch.workflowPath)
    || typeof dispatch.workflowSha !== 'string' || !commit.test(dispatch.workflowSha)
    || typeof dispatch.workflowFileDigest !== 'string' || !sha.test(dispatch.workflowFileDigest)
    || typeof dispatch.workflowRef !== 'string' || !/^refs\/heads\/[A-Za-z0-9._/-]{1,120}$/u.test(dispatch.workflowRef)
    || typeof dispatch.revision !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(dispatch.revision)
    || typeof dispatch.sourceId !== 'string' || !/^source-[a-f0-9]{24}$/u.test(dispatch.sourceId)
    || dispatch.sourceId !== codeId(dispatch.code)
    || dispatch.surface !== 'macos-desktop' && dispatch.surface !== 'ios-simulator'
    || typeof dispatch.bundleDigest !== 'string' || !sha.test(dispatch.bundleDigest)
    || typeof dispatch.oidcTokenIdDigest !== 'string' || !sha.test(dispatch.oidcTokenIdDigest)
    || quote.kind !== 'AppleGitHubHostedQuote' || quote.version !== 1 || quote.digest !== quoteDigest
    || quote.attemptId !== dispatch.id || quote.sourceId !== dispatch.sourceId
    || quote.revision !== dispatch.revision || quote.sourceAccessRef !== dispatch.sourceAccessRef
    || quote.grantGeneration !== dispatch.grantGeneration || quote.caseDigest !== dispatch.caseDigest
    || quote.graphDigest !== dispatch.graphDigest || quote.surface !== dispatch.surface
    || quote.workflowRepository !== dispatch.workflowRepository || quote.workflowSha !== dispatch.workflowSha
    || quote.sku !== 'actions_macos'
    || casePlan.revision !== dispatch.revision || casePlan.surface !== dispatch.surface
    || !relativeBuildScript(casePlan.buildScriptPath)
    || !Number.isSafeInteger(quote.maxMinutes) || (quote.maxMinutes as number) < 1 || (quote.maxMinutes as number) > 60
    || !Number.isSafeInteger(quote.maxQueueMinutes) || (quote.maxQueueMinutes as number) < 1
    || (quote.maxQueueMinutes as number) > 120
    || !Number.isSafeInteger(quote.customerMicrosPerMinute) || (quote.customerMicrosPerMinute as number) < 1
    || !Number.isSafeInteger(quote.providerMicrosPerMinute) || (quote.providerMicrosPerMinute as number) < 1
    || !Number.isSafeInteger(quote.maximumProviderMicros)
    || quote.maximumProviderMicros !== (quote.providerMicrosPerMinute as number) * (quote.maxMinutes as number)
    || !Number.isSafeInteger(quote.maximumCustomerMicros)
    || quote.maximumCustomerMicros !== (quote.customerMicrosPerMinute as number) * (quote.maxMinutes as number)
    || timestamp(quote.expiresAt, 'Apple quote expiry')
      > timestamp(quote.issuedAt, 'Apple quote issue') + (quote.maxQueueMinutes as number) * 60_000
    || receipt.kind !== 'AppleHostedProofReceipt' || receipt.version !== 1
    || receipt.attestationScope !== 'runner-self' || receipt.dispatchId !== dispatch.id
    || receipt.actionObserved !== true || receipt.exactResourceReleased !== true
    || receipt.verdict !== 'passed' && receipt.verdict !== 'failed'
    || typeof receipt.beforeDigest !== 'string' || !sha.test(receipt.beforeDigest)
    || typeof receipt.afterDigest !== 'string' || !sha.test(receipt.afterDigest)
    || receipt.surface !== dispatch.surface || receipt.repositoryId !== dispatch.sourceId
    || receipt.revision !== dispatch.revision || receipt.sourceAccessRef !== dispatch.sourceAccessRef
    || receipt.grantGeneration !== dispatch.grantGeneration || receipt.caseDigest !== dispatch.caseDigest
    || receipt.workflowSha !== dispatch.workflowSha || receipt.sourceBundleDigest !== dispatch.bundleDigest
    || receipt.buildScriptPath !== casePlan.buildScriptPath
    || typeof receipt.artifactDigest !== 'string' || !sha.test(receipt.artifactDigest)
    || receipt.runId !== dispatch.runId || receipt.runAttempt !== dispatch.runAttempt
    || settlement.kind !== 'AppleGitHubJobSettlement' || settlement.version !== 1
    || settlement.runId !== dispatch.runId || settlement.runAttempt !== dispatch.runAttempt)
    throw Error('Apple evidence differs from its retained source, workflow, quote, or run.');

  const githubRunId = id(dispatch.runId, 'GitHub run');
  const attempt = id(dispatch.runAttempt, 'GitHub run attempt');
  const repositoryId = number(dispatch.workflowRepositoryId, 'Workflow repository');
  const preparedAt = timestamp(dispatch.createdAt, 'Dispatch creation');
  const get = githubReader(dispatch.workflowRepository as string, input.githubToken, input.fetch ?? fetch);
  const [run, jobs, file] = await Promise.all([
    get(`/actions/runs/${githubRunId}`),
    get(`/actions/runs/${githubRunId}/attempts/${attempt}/jobs?per_page=100`),
    get(`/contents/${(dispatch.workflowPath as string).split('/').map(encodeURIComponent).join('/')}?ref=${dispatch.workflowSha}`),
  ]);
  if (file.path !== dispatch.workflowPath || file.type !== 'file' || file.encoding !== 'base64'
    || typeof file.content !== 'string'
    || `sha256:${createHash('sha256').update(Buffer.from(file.content.replace(/\s/gu, ''), 'base64')).digest('hex')}` !== dispatch.workflowFileDigest)
    throw Error('GitHub workflow bytes differ from the reviewed file.');
  if (String(run.id) !== githubRunId
    || run.repository === null || object(run.repository, 'GitHub run repository').id !== repositoryId
    || run.head_sha !== dispatch.workflowSha
    || run.head_branch !== (dispatch.workflowRef as string).slice('refs/heads/'.length)
    || run.event !== 'workflow_dispatch' || run.path !== dispatch.workflowPath
    || run.display_title !== `thewrkr apple proof ${dispatch.id} ${dispatch.surface}`
    || run.status !== 'completed' || typeof run.conclusion !== 'string'
    || String(run.run_attempt) !== attempt
    || Math.floor(timestamp(run.created_at, 'GitHub run creation') / 1000) < Math.floor(preparedAt / 1000)
    || Math.floor(timestamp(run.created_at, 'GitHub run creation') / 1000)
      > Math.floor(timestamp(quote.expiresAt, 'Apple quote expiry') / 1000))
    throw Error('GitHub run differs from the retained Apple dispatch.');
  if (jobs.total_count !== 1 || !Array.isArray(jobs.jobs) || jobs.jobs.length !== 1)
    throw Error('GitHub run has a different job count from its one-Mac quote.');
  const job = object(jobs.jobs[0], 'GitHub Apple job');
  const jobId = number(job.id, 'GitHub Apple job');
  if (job.run_id !== Number(githubRunId) || job.head_sha !== dispatch.workflowSha
    || job.name !== 'Apple proof' || job.status !== 'completed' || typeof job.conclusion !== 'string'
    || !Array.isArray(job.labels) || !job.labels.includes('macos-26') || job.labels.includes('self-hosted')
    || settlement.jobId !== jobId || settlement.jobConclusion !== job.conclusion
    || settlement.runConclusion !== run.conclusion || settlement.startedAt !== job.started_at
    || settlement.completedAt !== job.completed_at)
    throw Error('GitHub hosted-Mac job differs from the retained settlement.');
  const elapsed = timestamp(job.completed_at, 'GitHub job completion') - timestamp(job.started_at, 'GitHub job start');
  if (elapsed < 0) throw Error('GitHub Apple job duration is negative.');
  const observedMinutes = Math.max(1, Math.ceil(elapsed / 60_000));
  const chargedMinutes = Math.min(observedMinutes, quote.maxMinutes as number);
  if (settlement.chargedMinutes !== chargedMinutes
    || settlement.customerChargedMicros !== chargedMinutes * (quote.customerMicrosPerMinute as number)
    || settlement.returnedMicros !== (quote.maximumCustomerMicros as number) - (settlement.customerChargedMicros as number)
    || settlement.overBound !== (observedMinutes > (quote.maxMinutes as number)))
    throw Error('Apple settlement differs from GitHub observed job duration and quoted maximum.');
  const body = {
    kind: 'ResolveAppleHostedProvenance' as const, version: 1 as const,
    dispatchId: dispatch.id as string, sourceId: dispatch.sourceId as string,
    revision: dispatch.revision as string, caseDigest: dispatch.caseDigest as string,
    runId: githubRunId, runAttempt: attempt, jobId,
    workflowSha: dispatch.workflowSha as string, workflowFileDigest: dispatch.workflowFileDigest as string,
    quoteDigest, runnerReceiptDigest, settlementDigest,
    buildScriptPath: casePlan.buildScriptPath as string, artifactDigest: receipt.artifactDigest as string,
    sku: 'actions_macos' as const, jobStartedAt: job.started_at as string,
    jobCompletedAt: job.completed_at as string, jobConclusion: job.conclusion as string,
    runConclusion: run.conclusion as string, chargedMinutes,
    customerChargedMicros: settlement.customerChargedMicros as number,
    customerReturnedMicros: settlement.returnedMicros as number,
    overQuotedDuration: settlement.overBound as boolean,
    providerRunVerified: true as const, runnerReceiptCoherent: true as const,
    customerSourceObserved: false as const, oidcReverified: false as const,
    actionObserved: false as const, cleanupObserved: false as const, verdict: 'unproven' as const,
  };
  return { ...body, digest: assuranceDigest(body) };
}

function relativeBuildScript(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) <= 1024 && value.endsWith('.sh')
    && !value.startsWith('/') && !value.includes('\\') && !/[\x00-\x1f\x7f]/u.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function providerWorkflowFile(file: Json, path: string, expectedDigest: string): void {
  if (file.path !== path || file.type !== 'file' || file.encoding !== 'base64'
    || typeof file.content !== 'string') throw Error('GitHub workflow file differs from the retained path.');
  const encoded = file.content.replace(/\s/gu, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded) || encoded.length > maxGitHubResponseBytes
    || Buffer.from(encoded, 'base64').toString('base64') !== encoded
    || `sha256:${createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('hex')}` !== expectedDigest)
    throw Error('GitHub workflow bytes differ from the reviewed file.');
}

function providerJob(value: unknown, name: string, run: string, workflowSha: string): {
  id: number; name: string; startedAt: string | null; completedAt: string | null; conclusion: string;
} {
  const job = object(value, 'GitHub Apple job');
  const jobId = number(job.id, 'GitHub Apple job');
  if (job.name !== name || job.run_id !== Number(run) || job.head_sha !== workflowSha
    || job.status !== 'completed' || typeof job.conclusion !== 'string'
    || !Array.isArray(job.labels) || !job.labels.includes('macos-26') || job.labels.includes('self-hosted')
    || job.started_at !== null && (typeof job.started_at !== 'string' || !Number.isFinite(Date.parse(job.started_at)))
    || job.completed_at !== null && (typeof job.completed_at !== 'string' || !Number.isFinite(Date.parse(job.completed_at)))
    || job.conclusion !== 'skipped' && (job.started_at === null) !== (job.completed_at === null))
    throw Error('GitHub Apple job differs from the retained hosted-Mac role.');
  return { id: jobId, name, startedAt: job.started_at as string | null,
    completedAt: job.completed_at as string | null, conclusion: job.conclusion };
}

function isolatedObserverResult(receipt: Json, dispatch: Json, casePlan: Json): {
  actionObserved: true; cleanupObserved: true; verdict: 'passed' | 'failed';
} {
  const profile = hostedSurfaces[dispatch.surface as HostedSurface];
  const cleanup = object(receipt.cleanup, 'Apple observer cleanup');
  const plan = casePlan.plan as unknown[];
  const observations = receipt.observations;
  if (receipt.version !== 2 || receipt.attestationScope !== profile.attestationScope
    || receipt.graphDigest !== dispatch.graphDigest || receipt.app !== casePlan.app
    || receipt.buildJobId !== dispatch.buildJobId || receipt.observerJobId !== dispatch.observerJobId
    || receipt.modePolicy !== profile.modePolicy
    || !Array.isArray(observations) || observations.length !== plan.length)
    throw Error('Apple isolated observer receipt lacks an exact sandbox, plan, or cleanup boundary.');
  if (profile.fidelity === null) {
    const sandbox = object(receipt.sandbox, 'Apple observer sandbox');
    if (Object.keys(sandbox).sort().join(',') !== 'entitlementVerified,nestedExecutableCount,signatureVerified'
      || sandbox.signatureVerified !== true || sandbox.entitlementVerified !== true
      || sandbox.nestedExecutableCount !== 0
      || Object.keys(cleanup).sort().join(',') !== 'appClosed,appProcessesGone,appUnregistered,sessionClosed,workspaceRemoved'
      || Object.values(cleanup).some(value => value !== true))
      throw Error('Apple isolated observer receipt lacks an exact sandbox, plan, or cleanup boundary.');
  } else {
    // The simulator claims no sandbox; it must restate its limit exactly and
    // prove the simulator it created was removed.
    const fidelity = object(receipt.fidelity, 'Apple simulator fidelity');
    const simulator = object(receipt.simulator, 'Apple simulator identity');
    if (receipt.sandbox !== undefined
      || Object.keys(fidelity).sort().join(',') !== 'appSandboxEnforced,code,sharedHost'
      || fidelity.code !== profile.fidelity.code || fidelity.appSandboxEnforced !== false || fidelity.sharedHost !== true
      || Object.keys(simulator).sort().join(',') !== 'deviceType,runtime'
      || typeof simulator.runtime !== 'string' || !/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-[0-9]+(?:-[0-9]+){0,2}$/u.test(simulator.runtime)
      || typeof simulator.deviceType !== 'string' || !/^com\.apple\.CoreSimulator\.SimDeviceType\.[A-Za-z0-9.-]{1,128}$/u.test(simulator.deviceType)
      || Object.keys(cleanup).sort().join(',') !== 'appTerminated,appUninstalled,sessionClosed,simulatorDeleted,simulatorShutdown,workspaceRemoved'
      || Object.values(cleanup).some(value => value !== true))
      throw Error('Apple simulator receipt lacks its exact fidelity limit, simulator identity, or cleanup boundary.');
  }
  return { actionObserved: true, cleanupObserved: true, verdict: observedAppleVerdict(casePlan, receipt) };
}

/** Recompute the approved oracle from complete application-bound observations.
 * Both hosted providers use this independently of their submitted verdict. */
export function observedAppleVerdict(casePlan: Json, receipt: Json): 'passed' | 'failed' {
  const plan = casePlan.plan;
  const observations = receipt.observations;
  if (!Array.isArray(plan) || plan.length < 1 || !Array.isArray(observations) || observations.length !== plan.length)
    throw Error('Apple observer trace differs from its approved plan.');
  let passed = true;
  for (let index = 0; index < plan.length; index++) {
    const step = object(plan[index], 'Apple approved action');
    const selector = object(step.selector, 'Apple approved selector');
    const observed = object(observations[index], 'Apple observer action');
    const seenSelector = object(observed.selector, 'Apple observed selector');
    const keys = step.kind === 'observe'
      ? 'afterDigest,appBundleId,beforeDigest,kind,matchedNodeCount,observedValue,selector,snapshotTruncated'
      : step.kind === 'setText'
        ? 'afterDigest,appBundleId,beforeDigest,kind,matchedNodeCount,selector,snapshotTruncated,text'
        : 'afterDigest,appBundleId,beforeDigest,kind,matchedNodeCount,selector,snapshotTruncated';
    if (!['press', 'setText', 'observe'].includes(step.kind as string)
      || Object.keys(observed).sort().join(',') !== keys
      || Object.keys(seenSelector).sort().join(',') !== 'name,role'
      || observed.kind !== step.kind || seenSelector.role !== selector.role
      || seenSelector.name !== selector.name || observed.matchedNodeCount !== 1
      || observed.snapshotTruncated !== false || observed.appBundleId !== casePlan.app
      || typeof observed.beforeDigest !== 'string' || !sha.test(observed.beforeDigest)
      || typeof observed.afterDigest !== 'string' || !sha.test(observed.afterDigest)
      || step.kind === 'setText' && (typeof step.text !== 'string' || observed.text !== step.text)
      || step.kind === 'observe' && (typeof step.expected !== 'string'
        || typeof observed.observedValue !== 'string'))
      throw Error('Apple observer action differs from the exact approved step or application.');
    if (index === 0 && receipt.beforeDigest !== observed.beforeDigest
      || index === plan.length - 1 && receipt.afterDigest !== observed.afterDigest)
      throw Error('Apple observer snapshot boundary differs from its retained receipt.');
    if (step.kind === 'observe' && observed.observedValue !== step.expected) passed = false;
  }
  const verdict = passed ? 'passed' : 'failed';
  if (receipt.verdict !== verdict) throw Error('Apple observer submitted verdict differs from its approved oracle.');
  return verdict;
}

/** V2 certifies only a trace from the reviewed isolated-observer role after
 * binding both hosted jobs, exact source, artifact, and settlement to provider
 * records. Legacy runner-self receipts remain unproven. */
async function verifyTwoJobAppleHostedProvenance(input: {
  dispatch: unknown; githubToken: string; fetch?: typeof fetch;
}) {
  const dispatch = object(input.dispatch, 'Apple dispatch');
  const quote = object(dispatch.quote, 'Apple quote');
  const casePlan = object(dispatch.casePlan, 'Apple approved case plan');
  const receipt = object(dispatch.runnerReceipt, 'Apple runner receipt');
  const settlement = object(dispatch.settlement, 'Apple settlement');
  const quoteDigest = exactDigest(quote, 'Apple quote');
  const runnerReceiptDigest = exactDigest(receipt, 'Apple runner receipt');
  const settlementDigest = exactDigest(settlement, 'Apple settlement');
  const paths = [dispatch.workflowPath, dispatch.buildWorkflowPath, dispatch.observerWorkflowPath];
  const fileDigests = [dispatch.workflowFileDigest, dispatch.buildWorkflowFileDigest,
    dispatch.observerWorkflowFileDigest];
  if (dispatch.status !== 'settled' || dispatch.id !== dispatch.attemptId
    || typeof dispatch.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(dispatch.id)
    || dispatch.quoteDigest !== quoteDigest || dispatch.receiptDigest !== runnerReceiptDigest
    || typeof dispatch.workflowRepository !== 'string' || !repository.test(dispatch.workflowRepository)
    || typeof dispatch.workflowSha !== 'string' || !commit.test(dispatch.workflowSha)
    || typeof dispatch.workflowRef !== 'string' || !/^refs\/heads\/[A-Za-z0-9._/-]{1,120}$/u.test(dispatch.workflowRef)
    || paths.some(path => typeof path !== 'string' || !workflowPath.test(path))
    || new Set(paths).size !== 3 || fileDigests.some(value => typeof value !== 'string' || !sha.test(value))
    || typeof dispatch.revision !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(dispatch.revision)
    || typeof dispatch.sourceId !== 'string' || !/^source-[a-f0-9]{24}$/u.test(dispatch.sourceId)
    || dispatch.sourceId !== codeId(dispatch.code)
    || !hostedSurface(dispatch.surface)
    || typeof dispatch.bundleDigest !== 'string' || !sha.test(dispatch.bundleDigest)
    || typeof dispatch.oidcTokenIdDigest !== 'string' || !sha.test(dispatch.oidcTokenIdDigest)
    || !Number.isSafeInteger(dispatch.buildJobId) || (dispatch.buildJobId as number) < 1
    || !Number.isSafeInteger(dispatch.observerJobId) || (dispatch.observerJobId as number) < 1
    || dispatch.buildJobId === dispatch.observerJobId
    || quote.kind !== 'AppleGitHubHostedQuote' || quote.version !== 2 || quote.jobCount !== 2
    || quote.digest !== quoteDigest || quote.attemptId !== dispatch.id
    || quote.sourceId !== dispatch.sourceId || quote.revision !== dispatch.revision
    || quote.sourceAccessRef !== dispatch.sourceAccessRef || quote.grantGeneration !== dispatch.grantGeneration
    || quote.caseDigest !== dispatch.caseDigest || quote.graphDigest !== dispatch.graphDigest
    || quote.surface !== dispatch.surface || quote.workflowRepository !== dispatch.workflowRepository
    || quote.workflowSha !== dispatch.workflowSha || quote.sku !== 'actions_macos'
    || !Number.isSafeInteger(quote.maxMinutes) || (quote.maxMinutes as number) < 2 || (quote.maxMinutes as number) > 120
    || !Number.isSafeInteger(quote.maxQueueMinutes) || (quote.maxQueueMinutes as number) < 1 || (quote.maxQueueMinutes as number) > 120
    || !Number.isSafeInteger(quote.providerMicrosPerMinute) || (quote.providerMicrosPerMinute as number) < 1
    || !Number.isSafeInteger(quote.customerMicrosPerMinute) || (quote.customerMicrosPerMinute as number) < 1
    || !Number.isSafeInteger(quote.maximumProviderMicros)
    || quote.maximumProviderMicros !== (quote.providerMicrosPerMinute as number) * (quote.maxMinutes as number)
    || !Number.isSafeInteger(quote.maximumCustomerMicros)
    || quote.maximumCustomerMicros !== (quote.customerMicrosPerMinute as number) * (quote.maxMinutes as number)
    || quote.expiresAt !== dispatch.deadlineAt
    || timestamp(quote.expiresAt, 'Apple quote expiry')
      > timestamp(quote.issuedAt, 'Apple quote issue') + (quote.maxQueueMinutes as number) * 60_000
    || casePlan.revision !== dispatch.revision || casePlan.surface !== dispatch.surface
    || casePlan.platform !== hostedSurfaces[dispatch.surface as HostedSurface].platform
    || !relativeBuildScript(casePlan.buildScriptPath)
    || !Array.isArray(casePlan.plan) || casePlan.plan.length < 1 || casePlan.plan.length > 32
    || object(casePlan.plan.at(-1), 'Apple final action').kind !== 'observe'
    || receipt.kind !== 'AppleHostedProofReceipt' || receipt.version !== 1 && receipt.version !== 2
    || receipt.attestationScope !== (receipt.version === 1 ? 'runner-self' : hostedSurfaces[dispatch.surface as HostedSurface].attestationScope)
    || receipt.dispatchId !== dispatch.id
    || receipt.surface !== dispatch.surface || receipt.repositoryId !== dispatch.sourceId
    || receipt.revision !== dispatch.revision || receipt.sourceAccessRef !== dispatch.sourceAccessRef
    || receipt.grantGeneration !== dispatch.grantGeneration || receipt.caseDigest !== dispatch.caseDigest
    || receipt.workflowSha !== dispatch.workflowSha || receipt.sourceBundleDigest !== dispatch.bundleDigest
    || receipt.buildScriptPath !== casePlan.buildScriptPath
    || typeof receipt.artifactDigest !== 'string' || !sha.test(receipt.artifactDigest)
    || receipt.runId !== dispatch.runId || receipt.runAttempt !== dispatch.runAttempt
    || receipt.verdict !== 'passed' && receipt.verdict !== 'failed'
    || receipt.actionObserved !== true || receipt.exactResourceReleased !== true
    || typeof receipt.beforeDigest !== 'string' || !sha.test(receipt.beforeDigest)
    || typeof receipt.afterDigest !== 'string' || !sha.test(receipt.afterDigest)
    || settlement.kind !== 'AppleGitHubJobSettlement' || settlement.version !== 2
    || settlement.runId !== dispatch.runId || settlement.runAttempt !== dispatch.runAttempt
    || !Array.isArray(settlement.jobs) || settlement.jobs.length !== 2)
    throw Error('Apple evidence differs from its retained source, workflow, quote, or run.');

  const githubRunId = id(dispatch.runId, 'GitHub run');
  const attempt = id(dispatch.runAttempt, 'GitHub run attempt');
  const repositoryId = number(dispatch.workflowRepositoryId, 'Workflow repository');
  const preparedAt = timestamp(dispatch.createdAt, 'Dispatch creation');
  const get = githubReader(dispatch.workflowRepository as string, input.githubToken, input.fetch ?? fetch);
  const [run, jobs, ...files] = await Promise.all([
    get(`/actions/runs/${githubRunId}`),
    get(`/actions/runs/${githubRunId}/attempts/${attempt}/jobs?per_page=100`),
    ...paths.map(path => get(`/contents/${(path as string).split('/').map(encodeURIComponent).join('/')}?ref=${dispatch.workflowSha}`)),
  ]);
  for (let index = 0; index < paths.length; index++)
    providerWorkflowFile(files[index]!, paths[index] as string, fileDigests[index] as string);
  if (String(run.id) !== githubRunId
    || run.repository === null || object(run.repository, 'GitHub run repository').id !== repositoryId
    || run.head_sha !== dispatch.workflowSha
    || run.head_branch !== (dispatch.workflowRef as string).slice('refs/heads/'.length)
    || run.event !== 'workflow_dispatch' || run.path !== dispatch.workflowPath
    || run.display_title !== `thewrkr apple proof ${dispatch.id} ${dispatch.surface}`
    || run.status !== 'completed' || typeof run.conclusion !== 'string'
    || String(run.run_attempt) !== attempt
    || Math.floor(timestamp(run.created_at, 'GitHub run creation') / 1000) < Math.floor(preparedAt / 1000)
    || Math.floor(timestamp(run.created_at, 'GitHub run creation') / 1000)
      > Math.floor(timestamp(quote.expiresAt, 'Apple quote expiry') / 1000))
    throw Error('GitHub run differs from the retained Apple dispatch.');
  if (jobs.total_count !== 2 || !Array.isArray(jobs.jobs) || jobs.jobs.length !== 2)
    throw Error('GitHub run has a different job count from its two-Mac quote.');
  const names = ['build / Apple source build', 'observer / Apple proof observer'];
  const verifiedJobs = names.map(name => {
    const matches = (jobs.jobs as unknown[]).filter(value => value && typeof value === 'object'
      && (value as Json).name === name);
    if (matches.length !== 1) throw Error('GitHub run changed its reviewed job roles.');
    return providerJob(matches[0], name, githubRunId, dispatch.workflowSha as string);
  });
  if (verifiedJobs[0]!.id === verifiedJobs[1]!.id
    || verifiedJobs[0]!.id !== dispatch.buildJobId || verifiedJobs[1]!.id !== dispatch.observerJobId)
    throw Error('GitHub provider job identities differ from the signed build and observer roles.');
  let observedMinutes = 0;
  for (let index = 0; index < verifiedJobs.length; index++) {
    const job = verifiedJobs[index]!;
    const settled = object((settlement.jobs as unknown[])[index], 'Apple settled job');
    if (settled.jobId !== job.id || settled.name !== job.name
      || settled.startedAt !== job.startedAt || settled.completedAt !== job.completedAt
      || settled.conclusion !== job.conclusion)
      throw Error('Apple settlement differs from the provider job.');
    if (job.conclusion === 'skipped') continue;
    if (job.startedAt === null && job.completedAt === null
      && job.conclusion === 'cancelled' && run.conclusion === 'cancelled') continue;
    if (job.startedAt === null || job.completedAt === null)
      throw Error('GitHub Apple job duration is incomplete.');
    const elapsed = timestamp(job.completedAt, 'GitHub job completion')
      - timestamp(job.startedAt, 'GitHub job start');
    if (elapsed < 0) throw Error('GitHub Apple job duration is negative.');
    observedMinutes += Math.max(1, Math.ceil(elapsed / 60_000));
  }
  const chargedMinutes = Math.min(observedMinutes, quote.maxMinutes as number);
  if (settlement.runConclusion !== run.conclusion || settlement.chargedMinutes !== chargedMinutes
    || settlement.customerChargedMicros !== chargedMinutes * (quote.customerMicrosPerMinute as number)
    || settlement.returnedMicros !== (quote.maximumCustomerMicros as number)
      - (settlement.customerChargedMicros as number)
    || settlement.overBound !== (observedMinutes > (quote.maxMinutes as number)))
    throw Error('Apple settlement differs from GitHub observed two-job duration and quoted maximum.');
  const isolated = receipt.version === 2
    ? isolatedObserverResult(receipt, dispatch, casePlan) : null;
  if (isolated && (verifiedJobs[0]!.conclusion !== 'success'
      || isolated.verdict === 'passed' && (verifiedJobs[1]!.conclusion !== 'success' || run.conclusion !== 'success')
      || isolated.verdict === 'failed' && (verifiedJobs[1]!.conclusion !== 'failure' || run.conclusion !== 'failure')))
    throw Error('Apple isolated observer result differs from the provider job conclusion.');
  const body = {
    kind: 'ResolveAppleHostedProvenance' as const, version: 2 as const,
    dispatchId: dispatch.id as string, sourceId: dispatch.sourceId as string,
    revision: dispatch.revision as string, sourceAccessRef: dispatch.sourceAccessRef as string,
    grantGeneration: dispatch.grantGeneration as number,
    caseDigest: dispatch.caseDigest as string, graphDigest: dispatch.graphDigest as string,
    sourceBundleDigest: dispatch.bundleDigest as string, artifactDigest: receipt.artifactDigest as string,
    runId: githubRunId, runAttempt: attempt,
    buildJobId: verifiedJobs[0]!.id, observerJobId: verifiedJobs[1]!.id,
    workflowSha: dispatch.workflowSha as string,
    workflowFileDigest: dispatch.workflowFileDigest as string,
    buildWorkflowFileDigest: dispatch.buildWorkflowFileDigest as string,
    observerWorkflowFileDigest: dispatch.observerWorkflowFileDigest as string,
    quoteDigest, runnerReceiptDigest, settlementDigest,
    sku: 'actions_macos' as const, runConclusion: run.conclusion as string,
    jobs: verifiedJobs.map(job => ({ name: job.name, jobId: job.id,
      startedAt: job.startedAt, completedAt: job.completedAt, conclusion: job.conclusion })),
    chargedMinutes, customerChargedMicros: settlement.customerChargedMicros as number,
    customerReturnedMicros: settlement.returnedMicros as number,
    overQuotedDuration: settlement.overBound as boolean,
    providerRunVerified: true as const, twoRolesVerified: true as const,
    runnerReceiptCoherent: true as const, customerSourceObserved: false as const,
    oidcReverified: false as const,
    actionObserved: isolated?.actionObserved ?? false,
    cleanupObserved: isolated?.cleanupObserved ?? false,
    verdict: isolated?.verdict ?? 'unproven' as const,
    // Present only for the simulator, so Mac verification bodies are unchanged.
    ...(hostedSurfaces[dispatch.surface as HostedSurface].fidelity
      ? { fidelity: hostedSurfaces[dispatch.surface as HostedSurface].fidelity } : {}),
  };
  return { ...body, digest: assuranceDigest(body) };
}

/** Retained one-job dispatches keep their provenance-only verification path.
 * New Mac dispatches require the exact two-job authority above. */
export async function verifyAppleHostedProvenance(input: {
  dispatch: unknown; githubToken: string; fetch?: typeof fetch;
}) {
  const dispatch = object(input.dispatch, 'Apple dispatch');
  const quote = object(dispatch.quote, 'Apple quote');
  if (quote.version === 2) return verifyTwoJobAppleHostedProvenance(input);
  if (quote.version === 1) return verifyLegacyAppleHostedProvenance(input);
  throw Error('Apple quote version is unsupported.');
}
