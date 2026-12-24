import { appleIosVmQualificationBinds, validAppleIosVmQualification } from '@thewrkr/worlds-contracts/apple-ios-vm-qualification';
import { verifyAppleIosVmQualification } from '@thewrkr/worlds-contracts/apple-ios-vm-qualification-crypto';
import { validAppleIosVmCasePlan, observedAppleIosVmVerdict } from '@thewrkr/worlds-contracts/apple-ios-vm';
import { AwsClient } from 'aws4fetch';
import { assuranceDigest } from '@thewrkr/worlds';
import { observedAppleVerdict } from './apple-hosted-provenance.js';

type Json = Record<string, unknown>;
const sha = /^sha256:[a-f0-9]{64}$/u;
const object = (value: unknown, name: string): Json => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${name} is absent.`);
  return value as Json;
};
function digest(value: Json, name: string): string {
  const { digest: supplied, ...body } = value;
  if (typeof supplied !== 'string' || !sha.test(supplied) || assuranceDigest(body) !== supplied) throw Error(`${name} digest differs.`);
  return supplied;
}
function time(value: unknown): number {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw Error('AWS timestamp is invalid.');
  return Date.parse(value);
}
function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw Error('AWS bound is invalid.');
  return value as number;
}
export interface AwsAppleVerificationCredentials {
  accessKeyId: string; secretAccessKey: string; sessionToken?: string;
  accountId: string; region: string;
}
/** Read credentials belong to Resolve, never to the customer request. */
export function awsAppleVerificationCredentials(env: NodeJS.ProcessEnv): AwsAppleVerificationCredentials | null {
  const accessKeyId = env.RESOLVE_APPLE_AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.RESOLVE_APPLE_AWS_SECRET_ACCESS_KEY;
  const accountId = env.RESOLVE_APPLE_AWS_ACCOUNT_ID;
  const region = env.RESOLVE_APPLE_AWS_REGION;
  if (!accessKeyId && !secretAccessKey && !accountId && !region) return null;
  const value = { accessKeyId: accessKeyId ?? '', secretAccessKey: secretAccessKey ?? '',
    accountId: accountId ?? '', region: region ?? '',
    ...(env.RESOLVE_APPLE_AWS_SESSION_TOKEN ? { sessionToken: env.RESOLVE_APPLE_AWS_SESSION_TOKEN } : {}) };
  requireCredentials(value); return value;
}
function requireCredentials(value: AwsAppleVerificationCredentials) {
  if (!/^[A-Z0-9]{16,128}$/u.test(value.accessKeyId) || !value.secretAccessKey || /[\r\n\0]/u.test(value.secretAccessKey)
    || !/^[0-9]{12}$/u.test(value.accountId) || !/^[a-z]{2}(?:-[a-z]+)+-[1-9][0-9]*$/u.test(value.region)
    || value.sessionToken !== undefined && (!value.sessionToken || /[\r\n\0]/u.test(value.sessionToken)))
    throw Error('Resolve AWS read authority is incomplete.');
}
async function reader(credentials: AwsAppleVerificationCredentials, action: string, body: unknown, request: typeof fetch): Promise<Json> {
  const client = new AwsClient({ ...credentials, service: 'ssm', retries: 0 });
  const suffix = credentials.region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  const signal = AbortSignal.timeout(15_000);
  const signed = await client.sign(`https://ssm.${credentials.region}.${suffix}/`, { method: 'POST', signal,
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `AmazonSSM.${action}` }, body: JSON.stringify(body) });
  const response = await request(signed, { signal, redirect: 'error' });
  if (!response.ok || !response.body) throw Error('Resolve AWS provider read failed.');
  const chunks: Uint8Array[] = []; let length = 0;
  const stream = response.body.getReader();
  try { for (;;) { const next = await stream.read(); if (next.done) break;
    length += next.value.length; if (length > 1_048_576) throw Error('Resolve AWS response exceeded its bound.'); chunks.push(next.value);
  } } finally { await stream.cancel().catch(() => {}); }
  return object(JSON.parse(Buffer.concat(chunks).toString('utf8')), 'AWS response');
}

/** Independent provider reads and oracle evaluation. SSM Success alone never
 * creates a proof; the command, receipt, approved trace and money must agree. */
export async function verifyAwsAppleHostedProvenance(input: {
  dispatch: unknown; credentials: AwsAppleVerificationCredentials; fetch?: typeof fetch; iosVmVerifierPublicKey?: string;
}) {
  requireCredentials(input.credentials);
  const d = object(input.dispatch, 'AWS dispatch');
  if (JSON.stringify(d).length > 1_048_576) throw Error('AWS authority exceeds its bound.');
  const quote = object(d.quote, 'AWS quote'), settlement = object(d.settlement, 'AWS settlement');
  const plan = object(d.casePlan, 'AWS approved plan'), authorities = object(d.authorities, 'AWS roles');
  const quoteDigest = digest(quote, 'AWS quote'), settlementDigest = digest(settlement, 'AWS settlement');
  if (d.provider !== 'aws-ec2-mac' || !['macos-desktop','ios-simulator'].includes(String(d.surface)) || d.status !== 'settled'
    || typeof d.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(d.id) || d.id !== d.attemptId
    || typeof d.sourceId !== 'string' || !/^source-[a-f0-9]{24}$/u.test(d.sourceId)
    || typeof d.revision !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(d.revision)
    || typeof d.sourceAccessRef !== 'string' || !d.sourceAccessRef || !Number.isSafeInteger(d.grantGeneration) || (d.grantGeneration as number) < 1
    || [d.caseDigest, d.graphDigest].some(v => typeof v !== 'string' || !/^[a-f0-9]{64}$/u.test(v))
    || [d.bundleDigest, d.artifactDigest, d.artifactArchiveDigest].some(v => typeof v !== 'string' || !sha.test(v))
    || assuranceDigest(authorities) !== d.authorityDigest || quote.kind !== 'AppleAwsHostedQuote' || quote.version !== 1
    || quote.attemptId !== d.id || quote.surface !== d.surface || quote.authorityDigest !== d.authorityDigest
    || quote.hostCommitmentId !== d.hostCommitmentId
    || ['sourceId','revision','sourceAccessRef','grantGeneration','caseDigest','graphDigest'].some(k => quote[k] !== d[k])
    || plan.revision !== d.revision || plan.surface !== d.surface
    || (d.surface === 'ios-simulator' ? !validAppleIosVmCasePlan(plan) : plan.platform !== 'macos-desktop-github-v1')
    || d.surface === 'macos-desktop' && Object.keys(plan).sort().join(',') !== 'app,buildScriptPath,plan,platform,revision,surface'
    || typeof plan.app !== 'string' || !/^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+$/u.test(plan.app)
    || typeof plan.buildScriptPath !== 'string' || !plan.buildScriptPath.endsWith('.sh') || plan.buildScriptPath.length > 512
    || plan.buildScriptPath.startsWith('/') || /[\x00-\x1f\x7f\\]/u.test(plan.buildScriptPath)
    || plan.buildScriptPath.split('/').some(part => !part || part === '.' || part === '..') || !Array.isArray(plan.plan) || plan.plan.length < 1 || plan.plan.length > 32
    || settlement.kind !== 'AwsAppleExecutionSettlement' || settlement.version !== 1 || settlement.dispatchId !== d.id
    || settlement.quoteDigest !== quoteDigest) throw Error('AWS settled mission is inconsistent.');
  const maxMinutes = positive(quote.maxExecutionMinutes), rate = positive(quote.customerMicrosPerMinute);
  if (maxMinutes > 120 || quote.maximumCustomerMicros !== maxMinutes * rate || !Number.isSafeInteger(maxMinutes * rate)
    || positive(quote.maxQueueMinutes) > 120 || !Number.isSafeInteger(quote.operatorMaximumMicros) || (quote.operatorMaximumMicros as number) < 1
    || time(quote.rateConfirmedAt) > time(quote.issuedAt) || time(quote.expiresAt) > time(quote.rateValidUntil)
    || time(quote.expiresAt) <= time(quote.issuedAt) || time(quote.expiresAt) > time(quote.issuedAt) + (quote.maxQueueMinutes as number) * 60_000
    || time(d.createdAt) < time(quote.issuedAt) || time(d.createdAt) > time(quote.expiresAt)
    || time(d.executionDeadline) <= time(d.createdAt) || time(d.executionDeadline) > time(quote.expiresAt) + maxMinutes * 60_000)
    throw Error('AWS quote or execution window is invalid.');
  const buildAuthority = object(authorities.build, 'AWS build authority'), observeAuthority = object(authorities.observe, 'AWS observer authority');
  if (buildAuthority.instanceId === observeAuthority.instanceId || buildAuthority.hostId === observeAuthority.hostId)
    throw Error('AWS build and observation must use distinct instances and hosts.');
  let qualificationDigest: string | null = null;
  if (d.surface === 'ios-simulator') {
    if (!verifyAppleIosVmQualification(d.iosVmQualification,input.iosVmVerifierPublicKey)
      || !appleIosVmQualificationBinds(d.iosVmQualification,{vmIdentity:plan.vmIdentity,observerImageId:observeAuthority.imageId,
        admittedAt:String(d.createdAt),executionDeadline:String(d.executionDeadline)}))
      throw Error('Independent iOS qualification does not cover this retained execution.');
    qualificationDigest=assuranceDigest(object(d.iosVmQualification,'iOS qualification').receipt);
  } else if (d.iosVmQualification !== undefined) throw Error('Mac dispatch has unexpected iOS authority.');
  const roles = [];
  for (const role of ['build', 'observe'] as const) {
    const slot = object(role === 'build' ? d.build : d.observer, 'AWS command slot');
    const intent = object(slot.intent, 'AWS command intent'), command = object(slot.command, 'AWS command');
    const authority = object(intent.authority, 'AWS command authority');
    const receipt = object(role === 'build' ? d.buildReceipt : d.observerReceipt, 'AWS executor receipt');
    const intentDigest = digest(intent, 'AWS command intent'), receiptDigest = digest(receipt, 'AWS executor receipt');
    const expectedKeys = 'accountId,documentName,documentSha256,documentVersion,hostId,imageId,instanceId,kind,pluginName,region,role,version';
    if (Object.keys(authority).sort().join(',') !== expectedKeys || authority.kind !== 'aws-ssm' || authority.version !== 1
      || authority.accountId !== input.credentials.accountId || authority.region !== input.credentials.region || authority.role !== role
      || !/^i-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u.test(String(authority.instanceId))
      || !/^h-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u.test(String(authority.hostId))
      || !/^ami-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u.test(String(authority.imageId))
      || !/^[A-Za-z0-9_-]{3,128}$/u.test(String(authority.documentName))
      || !/^[1-9][0-9]*$/u.test(String(authority.documentVersion))
      || !/^[a-f0-9]{64}$/u.test(String(authority.documentSha256))
      || !/^[A-Za-z0-9_-]{1,128}$/u.test(String(authority.pluginName))
      || assuranceDigest(authority) !== assuranceDigest(authorities[role])
      || (d.surface === 'ios-simulator' ? intent.iosQualificationDigest !== qualificationDigest : intent.iosQualificationDigest !== undefined)
      || intent.kind !== 'AwsMacCommandIntent' || intent.version !== 1 || intent.attemptId !== d.id || intent.surface !== d.surface
      || ['sourceId','revision','sourceAccessRef','grantGeneration','caseDigest','graphDigest','executionDeadline'].some(k => intent[k] !== d[k])
      || !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?$/u.test(String(intent.controlOrigin))
      || !sha.test(String(intent.capabilityDigest)) || !Number.isSafeInteger(intent.deliveryTimeoutSeconds)
      || (intent.deliveryTimeoutSeconds as number) < 30 || (intent.deliveryTimeoutSeconds as number) > 2_592_000
      || time(intent.preparedAt) >= time(intent.executionDeadline)
      || (role === 'build' ? intent.sourceBundleDigest !== null || intent.artifactDigest !== null
        : intent.sourceBundleDigest !== d.bundleDigest || intent.artifactDigest !== d.artifactDigest)
      || assuranceDigest(command.intent) !== assuranceDigest(intent)
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(String(command.commandId)))
      throw Error('AWS role authority differs from its source-bound command.');
    const read = (action: string, body: unknown) => reader(input.credentials, action, body, input.fetch ?? fetch);
    const doc = object((await read('DescribeDocument', { Name: authority.documentName, DocumentVersion: authority.documentVersion })).Document, 'AWS document');
    if (doc.Owner !== authority.accountId || doc.Name !== authority.documentName || doc.DocumentVersion !== authority.documentVersion
      || doc.HashType !== 'Sha256' || doc.Hash !== authority.documentSha256 || doc.DocumentType !== 'Command' || doc.Status !== 'Active')
      throw Error('AWS document no longer matches the pinned executor.');
    const commands = await read('ListCommands', { CommandId: command.commandId });
    if (!Array.isArray(commands.Commands) || commands.Commands.length !== 1 || commands.NextToken) throw Error('AWS exact command is unavailable.');
    const found = object(commands.Commands[0], 'AWS provider command'), parameters = object(found.Parameters, 'AWS command parameters');
    const expectedParameters = { mission: [JSON.stringify(intent)], executionTimeout: [String(Math.max(1, Math.ceil((time(intent.executionDeadline) - time(intent.preparedAt)) / 1000)))] };
    if (found.CommandId !== command.commandId || found.DocumentName !== authority.documentName || found.DocumentVersion !== authority.documentVersion
      || found.Comment !== `thewrkr:${intentDigest}` || assuranceDigest(found.InstanceIds) !== assuranceDigest([authority.instanceId])
      || typeof found.RequestedDateTime !== 'number' || found.RequestedDateTime * 1000 !== time(command.requestedAt)
      || Math.floor(time(command.requestedAt) / 1000) < Math.floor(time(intent.preparedAt) / 1000)
      || time(command.requestedAt) >= time(intent.executionDeadline)
      || !Array.isArray(parameters.capability) || parameters.capability.length !== 1 || typeof parameters.capability[0] !== 'string'
      || assuranceDigest(parameters.capability[0]) !== intent.capabilityDigest
      || assuranceDigest(Object.fromEntries(Object.entries(parameters).filter(([k]) => k !== 'capability'))) !== assuranceDigest(expectedParameters))
      throw Error('AWS provider command differs from its exact retained mission.');
    const invocation = await read('GetCommandInvocation', { CommandId: command.commandId, InstanceId: authority.instanceId, PluginName: authority.pluginName });
    if (invocation.CommandId !== command.commandId || invocation.InstanceId !== authority.instanceId
      || invocation.DocumentName !== authority.documentName || invocation.DocumentVersion !== authority.documentVersion
      || invocation.PluginName !== authority.pluginName || invocation.Status !== 'Success' || invocation.ResponseCode !== 0)
      throw Error('AWS provider has not completed the exact executor successfully.');
    const startedAt = time(invocation.ExecutionStartDateTime), finishedAt = time(invocation.ExecutionEndDateTime);
    if (Object.keys(receipt).sort().join(',') !== 'artifactArchiveDigest,artifactDigest,attemptId,cleanupVerified,commandId,digest,finishedAt,intentDigest,kind,result,role,sourceBundleDigest,startedAt,version'
      || startedAt < time(command.requestedAt) || finishedAt < startedAt
      || receipt.kind !== 'AwsMacExecutorReceipt' || receipt.version !== 1 || receipt.role !== role
      || receipt.attemptId !== d.id || receipt.intentDigest !== intentDigest || receipt.commandId !== command.commandId
      || receipt.sourceBundleDigest !== d.bundleDigest || receipt.artifactDigest !== d.artifactDigest
      || receipt.artifactArchiveDigest !== d.artifactArchiveDigest || receipt.cleanupVerified !== true
      || time(receipt.startedAt) < startedAt || time(receipt.finishedAt) < time(receipt.startedAt)
      || time(receipt.finishedAt) > finishedAt || time(receipt.finishedAt) > time(intent.executionDeadline)
      || role === 'build' && receipt.result !== null)
      throw Error('AWS executor receipt differs from independently observed provider execution.');
    const retainedObservation = object(slot.observation, 'AWS retained observation');
    if (retainedObservation.startedAt !== invocation.ExecutionStartDateTime || retainedObservation.finishedAt !== invocation.ExecutionEndDateTime
      || retainedObservation.status !== 'Success' || retainedObservation.elapsedMilliseconds !== finishedAt - startedAt
      || retainedObservation.commandId !== command.commandId || retainedObservation.instanceId !== authority.instanceId
      || retainedObservation.intentDigest !== intentDigest) throw Error('AWS settlement observations differ from fresh provider reads.');
    if (settlement[role === 'build' ? 'buildCommandId' : 'observerCommandId'] !== command.commandId
      || settlement[role === 'build' ? 'buildReceiptDigest' : 'observerReceiptDigest'] !== receiptDigest)
      throw Error('AWS settlement command or receipt identity differs.');
    roles.push({ role, instanceId: authority.instanceId as string, hostId: authority.hostId as string,
      commandId: command.commandId as string, intentDigest, receiptDigest,
      startedAt: invocation.ExecutionStartDateTime as string, finishedAt: invocation.ExecutionEndDateTime as string,
      elapsedMilliseconds: finishedAt - startedAt });
  }
  const observed = object(object(d.observerReceipt, 'AWS observer receipt').result, 'AWS observation result');
  if (d.surface === 'macos-desktop' && (Object.keys(observed).sort().join(',') !== 'afterDigest,beforeDigest,observations,passed' || typeof observed.passed !== 'boolean')) throw Error('AWS observed result is invalid.');
  const verdict = d.surface === 'ios-simulator' ? observedAppleIosVmVerdict(plan, observed)
    : observedAppleVerdict(plan, { ...observed, verdict: observed.passed ? 'passed' : 'failed' });
  const elapsedMilliseconds = roles.reduce((total, role) => total + role.elapsedMilliseconds, 0);
  const observedMinutes = Math.ceil(elapsedMilliseconds / 60_000), chargedMinutes = Math.min(observedMinutes, maxMinutes);
  const customerChargedMicros = chargedMinutes * rate, customerReturnedMicros = (quote.maximumCustomerMicros as number) - customerChargedMicros;
  if (!Number.isSafeInteger(elapsedMilliseconds) || settlement.elapsedMilliseconds !== elapsedMilliseconds
    || settlement.chargedMinutes !== chargedMinutes || settlement.customerChargedMicros !== customerChargedMicros
    || settlement.returnedMicros !== customerReturnedMicros || settlement.overBound !== (observedMinutes > maxMinutes)
    || settlement.verdict !== verdict) throw Error('AWS monetary settlement or verdict differs from independent evidence.');
  const body = { kind: 'ResolveAwsAppleHostedProvenance' as const, version: 1 as const,
    dispatchId: d.id as string, sourceId: d.sourceId as string, revision: d.revision as string,
    sourceAccessRef: d.sourceAccessRef as string, grantGeneration: d.grantGeneration as number,
    caseDigest: d.caseDigest as string, graphDigest: d.graphDigest as string,
    authorityDigest: d.authorityDigest as string, sourceBundleDigest: d.bundleDigest as string,
    artifactDigest: d.artifactDigest as string, artifactArchiveDigest: d.artifactArchiveDigest as string,
    quoteDigest, settlementDigest, roles, elapsedMilliseconds, chargedMinutes, customerChargedMicros, customerReturnedMicros,
    overQuotedDuration: observedMinutes > maxMinutes,
    providerCommandsVerified: true as const, twoRolesVerified: true as const,
    customerSourceObserved: false as const, actionObserved: true as const, cleanupObserved: true as const,
    reusableInstances: false as const,
    ...(d.surface === 'ios-simulator' ? {surface:'ios-simulator', observationBasis:'host-framebuffer',
      isolation:'macos-vz-guest-v1', vmIdentityDigest:assuranceDigest(plan.vmIdentity), qualificationDigest} : {}), verdict };
  return { ...body, digest: assuranceDigest(body) };
}

/** A short-lived execution eligibility read, never a claim that an app ran.
 * EC2 host/AMI capacity admission remains the control service's separate check. */
export async function inspectAwsAppleVerifier(input: {
  authorities: unknown; credentials: AwsAppleVerificationCredentials; fetch?: typeof fetch; iosVmQualification?: unknown; iosVmVerifierPublicKey?: string;
}) {
  requireCredentials(input.credentials);
  const authorities = object(input.authorities, 'AWS verifier authorities');
  if (Object.keys(authorities).sort().join(',') !== 'build,observe') throw Error('AWS verifier requires exactly two roles.');
  const build = object(authorities.build, 'AWS build authority'), observe = object(authorities.observe, 'AWS observe authority');
  if (build.instanceId === observe.instanceId || build.hostId === observe.hostId) throw Error('AWS verifier roles must be isolated.');
  let qualificationDigest: string | null = null;
  if (input.iosVmQualification !== undefined) {
    const q=input.iosVmQualification;
    if (!validAppleIosVmQualification(q) || !verifyAppleIosVmQualification(q,input.iosVmVerifierPublicKey)
      || q.receipt.observerImageId!==observe.imageId || Date.parse(q.receipt.issuedAt)>Date.now() || Date.parse(q.receipt.expiresAt)<=Date.now())
      throw Error('Independent iOS qualification authority is unavailable for this observer.');
    qualificationDigest=assuranceDigest(q.receipt);
  }

  for (const role of ['build', 'observe'] as const) {
    const a = object(authorities[role], 'AWS authority');
    if (Object.keys(a).sort().join(',') !== 'accountId,documentName,documentSha256,documentVersion,hostId,imageId,instanceId,kind,pluginName,region,role,version'
      || a.kind !== 'aws-ssm' || a.version !== 1 || a.role !== role
      || a.accountId !== input.credentials.accountId || a.region !== input.credentials.region
      || !/^i-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u.test(String(a.instanceId))
      || !/^h-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u.test(String(a.hostId))
      || !/^ami-(?:[a-f0-9]{8}|[a-f0-9]{17})$/u.test(String(a.imageId))
      || !/^[A-Za-z0-9_-]{3,128}$/u.test(String(a.documentName)) || !/^[1-9][0-9]*$/u.test(String(a.documentVersion))
      || !/^[a-f0-9]{64}$/u.test(String(a.documentSha256)) || !/^[A-Za-z0-9_-]{1,128}$/u.test(String(a.pluginName)))
      throw Error('AWS verifier authority differs from its configured account or role.');
    const read = (action: string, body: unknown) => reader(input.credentials, action, body, input.fetch ?? fetch);
    const doc = object((await read('DescribeDocument', { Name: a.documentName, DocumentVersion: a.documentVersion })).Document, 'AWS document');
    if (doc.Owner !== a.accountId || doc.Name !== a.documentName || doc.DocumentVersion !== a.documentVersion
      || doc.HashType !== 'Sha256' || doc.Hash !== a.documentSha256 || doc.DocumentType !== 'Command' || doc.Status !== 'Active')
      throw Error('AWS verifier executor document is not the reviewed pinned version.');
    const managed = await read('DescribeInstanceInformation', { Filters: [{ Key: 'InstanceIds', Values: [a.instanceId] }], MaxResults: 5 });
    if (!Array.isArray(managed.InstanceInformationList) || managed.InstanceInformationList.length !== 1 || managed.NextToken)
      throw Error('AWS verifier instance inventory is ambiguous.');
    const instance = object(managed.InstanceInformationList[0], 'AWS managed instance');
    if (instance.InstanceId !== a.instanceId || instance.PingStatus !== 'Online' || instance.PlatformType !== 'MacOS'
      || instance.ResourceType !== 'EC2Instance') throw Error('AWS verifier requires the exact online managed Mac instance.');
  }
  const observedAt = new Date().toISOString();
  // This is an admission cache lifetime, not a completion or cleanup timeout.
  const readinessFreshnessMilliseconds = 60_000;
  const body = { kind: 'ResolveAwsAppleVerifierReadiness' as const, version: 1 as const,
    verifier: 'resolve-aws-apple-hosted-v1' as const, authorityDigest: assuranceDigest(authorities), observedAt,
    expiresAt: new Date(Date.parse(observedAt) + readinessFreshnessMilliseconds).toISOString(),
    providerAuthorityVerified: true as const, executionProven: false as const,
    ...(qualificationDigest ? {qualificationDigest} : {}) };
  return { ...body, digest: assuranceDigest(body) };
}
