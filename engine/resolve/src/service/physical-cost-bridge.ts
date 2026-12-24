import { issueLogRiskPhysicalCostQuote, issuePhysicalCostQuote, issueRiskBackedPhysicalCostQuote, loadOperatorHardTariffs, loadOperatorLogRiskTariffs, loadOperatorPhysicalTariffs, PhysicalCostLedger, hardPhysicalCostAxes, logRiskPhysicalCostAxes, physicalCostAxes, validatePhysicalCostQuote, type PhysicalCostQuote, type PhysicalCostUnits } from './physical-cost-lease.js';
import { createHash } from 'node:crypto';
import type { AttemptLease } from './attempt-lease.js';

const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const fields = (value: object) => Object.keys(value).sort().join(',');
const unitFields = [...physicalCostAxes].sort().join(',');
const throwLegacyTariffUnavailable=():never=>{throw Error('Legacy all-axis physical tariff set is unavailable for this hard-bound provider.')};
export type PhysicalCostBoundControl = { leaseId: string; maximumUnits: number; enforcement: string; evidenceDigest: string; expiresAt: string };
export type PhysicalCostBoundEnvelope = { controls: Record<(typeof physicalCostAxes)[number], PhysicalCostBoundControl> };
export type RiskBackedPhysicalEnvelope = {
  controls: Omit<Record<(typeof physicalCostAxes)[number], PhysicalCostBoundControl>, 'cleanup' | 'tax'>;
  operatorRisk: {axes:['cleanup','tax'];collateralMicros:number;receiptDigest:string;providerHardCap:false};
};
export type LogRiskPhysicalEnvelope = {
  controls: Record<typeof logRiskPhysicalCostAxes[number], PhysicalCostBoundControl>;
  operatorRisk: {axes:['provider-logs','cleanup','tax'];collateralMicros:number;receiptDigest:string;loggingEvidenceDigest:string;providerHardCap:false};
};
export type PhysicalCostBoundsProvider = (scope: {tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string;grantGeneration:number;attemptId:string;leaseId:string;maxQuanta:number;expiresAt:string}) => Promise<PhysicalCostBoundEnvelope | RiskBackedPhysicalEnvelope | LogRiskPhysicalEnvelope>;
export const isLogRiskPhysicalEnvelope=(value:PhysicalCostBoundEnvelope|RiskBackedPhysicalEnvelope|LogRiskPhysicalEnvelope):value is LogRiskPhysicalEnvelope=>
  'operatorRisk' in value&&Array.isArray(value.operatorRisk.axes)&&value.operatorRisk.axes[0]==='provider-logs';

/** Only throw before any host-attempt reservation. The HTTP issuer can then
 * attest that a customer may release its unquoted local credit hold. */
export class PhysicalBoundsUnavailableBeforeHold extends Error {
  readonly code = 'PHYSICAL_BOUNDS_UNAVAILABLE_NO_HOST_HOLD';
  constructor(reason: string) { super(reason); this.name = 'PhysicalBoundsUnavailableBeforeHold'; }
}

function attemptLeaseForQuote(quote: PhysicalCostQuote, maxQuanta: number): AttemptLease {
  return {
    version: 1, leaseId: quote.leaseId, attemptId: quote.attemptId,
    tenantId: quote.tenantId, repositoryId: quote.repositoryId, revision: quote.revision,
    sourceAuthority: { sourceAccessRef: quote.sourceAccessRef, grantGeneration: quote.grantGeneration },
    quoteDigest: quote.digest, expiresAt: quote.expiresAt, maxQuanta,
  };
}

/** A bound is enforceable only when every spend axis has a live control
 * supplied by trusted server code. A caller-supplied number has no authority. */
export function requirePhysicalCostBoundEnvelope(value: unknown, leaseId: string, expiresAt: string): PhysicalCostUnits {
  if(!value||typeof value!=='object'||Array.isArray(value)||fields(value)!=='controls')throw Error('Physical cost bounds have no complete control envelope.');
  const controls=(value as {controls:unknown}).controls;
  if(!controls||typeof controls!=='object'||Array.isArray(controls)||fields(controls)!==unitFields)throw Error('Physical cost bounds omit a spend-axis control.');
  const units={} as PhysicalCostUnits;
  for(const axis of physicalCostAxes){
    const item=(controls as Record<string,unknown>)[axis];
    if(!item||typeof item!=='object'||Array.isArray(item)||fields(item)!=='enforcement,evidenceDigest,expiresAt,leaseId,maximumUnits')throw Error(`Physical cost ${axis} control is incomplete.`);
    const control=item as PhysicalCostBoundControl;
    if(control.leaseId!==leaseId||!Number.isSafeInteger(control.maximumUnits)||control.maximumUnits<0||!id(control.enforcement)||!/^sha256:[a-f0-9]{64}$/u.test(control.evidenceDigest)
      ||typeof control.expiresAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(control.expiresAt)
      ||!Number.isFinite(Date.parse(control.expiresAt))||new Date(control.expiresAt).toISOString()!==control.expiresAt||control.expiresAt<expiresAt)throw Error(`Physical cost ${axis} control is unbounded, stale, or mismatched.`);
    units[axis]=control.maximumUnits;
  }
  return units;
}

/** V2 keeps cleanup and tax out of the hard-bound unit set. Their provider
 * invoice variance is owned by a durable operator collateral receipt. */
export function requireRiskBackedPhysicalEnvelope(value: unknown, leaseId: string, expiresAt: string): PhysicalCostUnits {
  if(!value||typeof value!=='object'||Array.isArray(value)||fields(value)!=='controls,operatorRisk')
    throw Error('Risk-backed physical envelope is incomplete.');
  const envelope=value as RiskBackedPhysicalEnvelope;
  const hardAxes=physicalCostAxes.filter(axis=>axis!=='cleanup'&&axis!=='tax');
  if(!envelope.controls||typeof envelope.controls!=='object'||Array.isArray(envelope.controls)
    ||fields(envelope.controls)!==[...hardAxes].sort().join(','))throw Error('Risk-backed physical envelope omits a hard control.');
  const risk=envelope.operatorRisk;
  if(!risk||typeof risk!=='object'||Array.isArray(risk)||fields(risk)!=='axes,collateralMicros,providerHardCap,receiptDigest'
    ||JSON.stringify(risk.axes)!==JSON.stringify(['cleanup','tax'])
    ||!Number.isSafeInteger(risk.collateralMicros)||risk.collateralMicros<1||risk.providerHardCap!==false
    ||!/^sha256:[a-f0-9]{64}$/u.test(risk.receiptDigest))throw Error('Risk-backed physical envelope has no operator collateral receipt.');
  const full=Object.fromEntries(physicalCostAxes.map(axis=>[axis,
    axis==='cleanup'||axis==='tax'
      ?{leaseId,maximumUnits:0,enforcement:'operator-risk-not-hard-provider-cap',evidenceDigest:risk.receiptDigest,expiresAt}
      :envelope.controls[axis]])) as PhysicalCostBoundEnvelope['controls'];
  const units=requirePhysicalCostBoundEnvelope({controls:full},leaseId,expiresAt);
  return units;
}
export function requireLogRiskPhysicalEnvelope(value: unknown, leaseId: string, expiresAt: string): PhysicalCostUnits {
  if(!value||typeof value!=='object'||Array.isArray(value)||fields(value)!=='controls,operatorRisk')throw Error('Log-risk physical envelope is incomplete.');
  const envelope=value as LogRiskPhysicalEnvelope;
  if(!envelope.controls||typeof envelope.controls!=='object'||Array.isArray(envelope.controls)
    ||fields(envelope.controls)!==[...logRiskPhysicalCostAxes].sort().join(','))throw Error('Log-risk physical envelope omits a hard control.');
  const risk=envelope.operatorRisk;
  if(!risk||typeof risk!=='object'||Array.isArray(risk)||fields(risk)!=='axes,collateralMicros,loggingEvidenceDigest,providerHardCap,receiptDigest'
    ||JSON.stringify(risk.axes)!==JSON.stringify(['provider-logs','cleanup','tax'])
    ||!Number.isSafeInteger(risk.collateralMicros)||risk.collateralMicros<1||risk.providerHardCap!==false
    ||!/^sha256:[a-f0-9]{64}$/u.test(risk.receiptDigest)||!/^sha256:[a-f0-9]{64}$/u.test(risk.loggingEvidenceDigest))throw Error('Log-risk physical envelope has no exact operator collateral and logging inventory.');
  const full=Object.fromEntries(physicalCostAxes.map(axis=>[axis,
    axis==='provider-logs'||axis==='cleanup'||axis==='tax'
      ?{leaseId,maximumUnits:0,enforcement:'operator-risk-not-hard-provider-cap',evidenceDigest:axis==='provider-logs'?risk.loggingEvidenceDigest:risk.receiptDigest,expiresAt}
      :envelope.controls[axis]])) as PhysicalCostBoundEnvelope['controls'];
  return requirePhysicalCostBoundEnvelope({controls:full},leaseId,expiresAt);
}

/** Local control-plane bridge. Only the operator's private tariff file can
 * supply rates. Only a trusted in-process bounds provider can establish
 * upper-bound units; the caller cannot name prices or physical caps. */
export class PhysicalCostBridge {
  readonly #ledger: PhysicalCostLedger;
  readonly #tariffsFile: string;
  readonly #signingKey: Uint8Array;
  readonly #sourceAuthority: (scope: {tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string}) => Promise<{sourceAccessRef:string;grantGeneration:number}|undefined>;
  readonly #boundsProvider: PhysicalCostBoundsProvider | undefined;
  constructor(
    ledger: PhysicalCostLedger,
    tariffsFile: string,
    signingKey: Uint8Array,
    sourceAuthority: (scope: {tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string}) => Promise<{sourceAccessRef:string;grantGeneration:number}|undefined>,
    boundsProvider?: PhysicalCostBoundsProvider,
  ) { this.#ledger=ledger; this.#tariffsFile=tariffsFile; this.#signingKey=signingKey; this.#sourceAuthority=sourceAuthority; this.#boundsProvider=boundsProvider; }

  async issue(value: unknown): Promise<{ quote: PhysicalCostQuote; attemptLease: AttemptLease }> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || fields(value) !== 'attemptId,expiresAt,leaseId,maxQuanta,repositoryId,revision,sourceAccessRef,tenantId') throw Error('Physical cost issue request has invalid shape.');
    const request = value as Record<string, unknown>;
    if (![request.attemptId, request.leaseId, request.tenantId, request.repositoryId, request.revision, request.sourceAccessRef].every(id)
      || !Number.isSafeInteger(request.maxQuanta) || Number(request.maxQuanta) < 1 || Number(request.maxQuanta) > 64
      || typeof request.expiresAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(request.expiresAt)
      || !Number.isFinite(Date.parse(request.expiresAt))||new Date(request.expiresAt).toISOString()!==request.expiresAt
      || Date.parse(request.expiresAt)<=Date.now()+20_000||Date.parse(request.expiresAt)>Date.now()+24*60*60_000)
      throw Error('Physical cost issue scope or expiry is invalid.');
    const authority = await this.#sourceAuthority(request as {tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string});
    if (!authority || authority.sourceAccessRef !== request.sourceAccessRef) throw Error('Physical cost issue lacks active source authority.');
    // A lost response after monetary commit is not permission to reserve a
    // second host attempt. Recover only the authenticated, exact operation
    // already held in the durable ledger, even if current tariffs changed.
    const retained=this.#ledger.status(request.leaseId as string);
    if(retained){
      const quote=validatePhysicalCostQuote(retained.quote,this.#signingKey);
      if(quote.leaseId!==request.leaseId||quote.attemptId!==request.attemptId
        ||quote.tenantId!==request.tenantId||quote.repositoryId!==request.repositoryId
        ||quote.revision!==request.revision||quote.sourceAccessRef!==authority.sourceAccessRef
        ||quote.grantGeneration!==authority.grantGeneration||quote.expiresAt!==request.expiresAt
        ||quote.maximumUnits.analysis!==request.maxQuanta
        ||retained.operationIds.length!==1||retained.operationIds[0]!==`lease:${quote.leaseId}`
        ||physicalCostAxes.some(axis=>retained.heldUnits[axis]!==quote.maximumUnits[axis]))
        throw Error('Physical cost issue retained quote differs from exact operation.');
      return {quote,attemptLease:attemptLeaseForQuote(quote,request.maxQuanta as number)};
    }
    if(!this.#boundsProvider)throw Error('Physical cost issue has no trusted all-axis control provider.');
    // A provider bounds callback may take a nonrefundable shared-host attempt
    // hold. Validate and freeze operator tariffs before invoking that callback.
    const hardTariffs=await loadOperatorHardTariffs(this.#tariffsFile);
    for(const axis of hardPhysicalCostAxes)if(hardTariffs[axis].expiresAt<request.expiresAt)
      throw Error(`Physical cost ${axis} tariff expires before the requested host attempt.`);
    const logTariffs=await loadOperatorLogRiskTariffs(this.#tariffsFile);
    for(const axis of logRiskPhysicalCostAxes)if(logTariffs[axis].expiresAt<request.expiresAt)
      throw Error(`Physical cost ${axis} tariff expires before the requested host attempt.`);
    // If this operator has a legacy all-hard-bounded provider, validate that
    // complete tariff set before its callback can take a nonrefundable hold.
    const fullTariffs=await loadOperatorPhysicalTariffs(this.#tariffsFile).catch(()=>undefined);
    if(fullTariffs)for(const axis of physicalCostAxes)if(fullTariffs[axis].expiresAt<request.expiresAt)
      throw Error(`Physical cost ${axis} tariff expires before the requested host attempt.`);
    const bound=await this.#boundsProvider({tenantId:request.tenantId as string,repositoryId:request.repositoryId as string,revision:request.revision as string,sourceAccessRef:authority.sourceAccessRef,grantGeneration:authority.grantGeneration,attemptId:request.attemptId as string,leaseId:request.leaseId as string,maxQuanta:request.maxQuanta as number,expiresAt:request.expiresAt as string});
    const riskBacked='operatorRisk' in bound;
    const logRiskBacked=isLogRiskPhysicalEnvelope(bound);
    const maximumUnits=logRiskBacked
      ?requireLogRiskPhysicalEnvelope(bound,request.leaseId as string,request.expiresAt as string)
      :riskBacked?requireRiskBackedPhysicalEnvelope(bound,request.leaseId as string,request.expiresAt as string)
      :requirePhysicalCostBoundEnvelope(bound,request.leaseId as string,request.expiresAt as string);
    if(maximumUnits.analysis!==request.maxQuanta)throw Error('Physical cost analysis bound differs from the enforced Resolve quantum count.');
    const controlBody=physicalCostAxes.map(axis=>[axis,(bound.controls as Record<string,PhysicalCostBoundControl>)[axis]]);
    const controlDigest=`sha256:${createHash('sha256').update(JSON.stringify(riskBacked
      ?{controls:controlBody,operatorRisk:bound.operatorRisk}:controlBody)).digest('hex')}`;
    const terms={
      leaseId: request.leaseId as string, attemptId: request.attemptId as string,
      tenantId: request.tenantId as string, repositoryId: request.repositoryId as string,
      revision: request.revision as string, sourceAccessRef: authority.sourceAccessRef,
      grantGeneration: authority.grantGeneration, expiresAt: request.expiresAt as string,
      maximumUnits,controlDigest,
    };
    const quote = logRiskBacked
      ?issueLogRiskPhysicalCostQuote({...terms,tariffs:logTariffs,operatorRisk:bound.operatorRisk},this.#signingKey)
      :riskBacked?issueRiskBackedPhysicalCostQuote({...terms,tariffs:hardTariffs,operatorRisk:bound.operatorRisk},this.#signingKey)
      :fullTariffs?issuePhysicalCostQuote({...terms,tariffs:fullTariffs},this.#signingKey)
        :throwLegacyTariffUnavailable();
    // A single reservation holds the entire worst-case envelope across every
    // operation and restart. It is never released after an uncertain reply.
    this.#ledger.reserve(quote, `lease:${quote.leaseId}`, quote.maximumUnits);
    return { quote, attemptLease: attemptLeaseForQuote(quote,request.maxQuanta as number) };
  }

  /** The jailed host reports compute and terminal private-uplink quota-byte
   * observations. Network counters are not provider-billed traffic parity.
   * Storage and other axes stay unobserved; omission is never a zero claim. */
  record(value: unknown): ReturnType<PhysicalCostLedger['status']> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || fields(value) !== 'identity,observationId,phase,units') throw Error('Physical cost observation has invalid shape.');
    const item = value as Record<string, unknown>;
    const units = item.units as Record<string,unknown> | undefined;
    const compute = units && fields(units) === 'guest-compute'
      && Number.isSafeInteger(units['guest-compute']) && Number(units['guest-compute']) >= 0;
    const network = units && fields(units) === 'egress,network-ingress'
      && Number.isSafeInteger(units.egress) && Number(units.egress) >= 0
      && Number.isSafeInteger(units['network-ingress']) && Number(units['network-ingress']) >= 0;
    if (!item.identity || typeof item.identity !== 'object' || Array.isArray(item.identity)
      || !units || Array.isArray(units) || !id(item.observationId)
      || !(compute && ['before-execution', 'after-execution'].includes(String(item.phase))
        || network && item.phase === 'after-cleanup')) throw Error('Physical cost observation is incomplete.');
    const identity = item.identity as Record<string, unknown>;
    if (!id(identity.attemptLeaseId) || !id(identity.requestId) || typeof identity.quoteDigest !== 'string') throw Error('Physical cost observation has no lease identity.');
    const status = this.#ledger.status(identity.attemptLeaseId);
    if (!status || status.quote.digest !== identity.quoteDigest || status.quote.tenantId !== identity.tenantId
      || status.quote.repositoryId !== identity.repositoryId || status.quote.revision !== identity.revision
      || status.quote.sourceAccessRef !== identity.sourceAccessRef || status.quote.grantGeneration !== identity.grantGeneration)
      throw Error('Physical cost observation differs from its reserved source and quote.');
    this.#ledger.observe(`lease:${identity.attemptLeaseId}`, item.observationId, item.units);
    return this.#ledger.status(identity.attemptLeaseId);
  }

  status(leaseId: unknown): ReturnType<PhysicalCostLedger['status']> {
    if (!id(leaseId)) throw Error('Physical cost lease identity is invalid.');
    return this.#ledger.status(leaseId);
  }
}

/** Called at each provisioned execution admission, including recovered work.
 * The work-unit lease alone carries no signature and cannot mint money. */
export function requireReservedPhysicalCostLease(lease: AttemptLease, ledger: PhysicalCostLedger): void {
  const monetary=ledger.status(lease.leaseId);
  if(!monetary||monetary.quote.digest!==lease.quoteDigest||monetary.quote.attemptId!==lease.attemptId
    ||monetary.quote.tenantId!==lease.tenantId||monetary.quote.repositoryId!==lease.repositoryId
    ||monetary.quote.revision!==lease.revision||monetary.quote.sourceAccessRef!==lease.sourceAuthority.sourceAccessRef
    ||monetary.quote.grantGeneration!==lease.sourceAuthority.grantGeneration||monetary.quote.expiresAt!==lease.expiresAt
    ||!monetary.operationIds.includes(`lease:${lease.leaseId}`))
    throw Error('Attempt lease has no matching durably reserved monetary quote.');
}
