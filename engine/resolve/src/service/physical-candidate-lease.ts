import { createHash, createPrivateKey } from 'node:crypto';
import { candidateOperation, candidateOperationDigest, signCandidateLease, verifyCandidateLease,
  type CandidateLease, type CandidateOperation } from '@thewrkr/worlds-contracts/candidate-lease';
import { isLogRiskPhysicalEnvelope, requireLogRiskPhysicalEnvelope, requirePhysicalCostBoundEnvelope, requireRiskBackedPhysicalEnvelope, type PhysicalCostBoundEnvelope, type RiskBackedPhysicalEnvelope, type LogRiskPhysicalEnvelope } from './physical-cost-bridge.js';
import { issueLogRiskPhysicalCostQuote, issuePhysicalCostQuote, issueRiskBackedPhysicalCostQuote, loadOperatorHardTariffs, loadOperatorLogRiskTariffs, loadOperatorPhysicalTariffs, PhysicalCostLedger, hardPhysicalCostAxes, logRiskPhysicalCostAxes, physicalCostAxes, validatePhysicalCostQuote, type PhysicalCostQuote } from './physical-cost-lease.js';
import {requireCandidateProjectionReservation,type CandidateProjectionReserve} from './candidate-projection-reservation.js';

const keys=(value:object)=>Object.keys(value).sort().join(',');
const id=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const hash=(value:unknown)=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fail=(message:string):never=>{throw Error(`Physical candidate lease: ${message}`)};

export type CandidateBoundsProvider=(scope:Readonly<CandidateOperation>&{monetaryLeaseId:string})=>Promise<PhysicalCostBoundEnvelope|RiskBackedPhysicalEnvelope|LogRiskPhysicalEnvelope>;

function signForQuote(quote:PhysicalCostQuote,operation:Readonly<CandidateOperation>,projectionDigest:string,privateKey:string):Readonly<CandidateLease>{
  return quote.version!==1
    ?signCandidateLease({kind:'WorldsCandidateLease',version:3,operation,monetaryLeaseId:quote.leaseId,
      quoteDigest:quote.digest,providerAllocationMicros:quote.maximumMicros,projectionDigest},privateKey)
    :signCandidateLease({kind:'WorldsCandidateLease',version:2,operation,monetaryLeaseId:quote.leaseId,
      quoteDigest:quote.digest,maximumProviderCostMicros:quote.maximumMicros,projectionDigest},privateKey);
}

/** Exact candidate preparation is a different billable operation from the
 * later scenario proof. Only an operator-owned physical bounds provider and
 * private tariff can authorize its monetary quote. */
export class PhysicalCandidateLeaseIssuer {
  readonly #ledger:PhysicalCostLedger;
  readonly #tariffsFile:string;
  readonly #quoteKey:Uint8Array;
  readonly #candidatePrivateKey:string;
  readonly #sourceAuthority:(scope:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string})=>Promise<{sourceAccessRef:string;grantGeneration:number}|undefined>;
  readonly #boundsProvider:CandidateBoundsProvider;
  readonly #projection:CandidateProjectionReserve;
  constructor(input:{ledger:PhysicalCostLedger;tariffsFile:string;quoteKey:Uint8Array;candidatePrivateKey:string;
    sourceAuthority:(scope:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string})=>Promise<{sourceAccessRef:string;grantGeneration:number}|undefined>;
    boundsProvider:CandidateBoundsProvider;projection:CandidateProjectionReserve}){
    if(typeof input.candidatePrivateKey!=='string'||createPrivateKey(input.candidatePrivateKey).asymmetricKeyType!=='ed25519'
      ||typeof input.boundsProvider!=='function'||typeof input.projection?.reserve!=='function'
      ||typeof input.projection?.preflight!=='function'||typeof input.projection?.assert!=='function'||typeof input.projection?.markProjected!=='function'
      ||typeof input.projection?.assertReceiverRoot!=='function'
      ||typeof input.projection?.hasRetainedScope!=='function'
      ||typeof input.projection?.retireGrant!=='function')
      fail('private Ed25519 issuer, all-axis bounds, or receiver reservation is unavailable');
    this.#ledger=input.ledger;this.#tariffsFile=input.tariffsFile;this.#quoteKey=input.quoteKey;
    this.#candidatePrivateKey=input.candidatePrivateKey;this.#sourceAuthority=input.sourceAuthority;this.#boundsProvider=input.boundsProvider;
    this.#projection=input.projection;
  }

  async issue(value:unknown,now=Date.now()):Promise<{quote:PhysicalCostQuote;candidateLease:Readonly<CandidateLease>}>{
    if(!value||typeof value!=='object'||Array.isArray(value)||keys(value)!=='monetaryLeaseId,operation')fail('candidate issue request has invalid shape');
    const request=value as {monetaryLeaseId:unknown;operation:unknown};
    const monetaryLeaseId=request.monetaryLeaseId;
    if(typeof monetaryLeaseId!=='string'||!id(monetaryLeaseId))throw Error('Physical candidate lease: monetary lease identity is invalid');
    const operation=candidateOperation(request.operation);
    if(!Number.isSafeInteger(now)||Date.parse(operation.expiresAt)<now+20_000||Date.parse(operation.expiresAt)>now+10*60_000)
      fail('candidate preparation expiry is outside its bounded execution window');
    const authority=await this.#sourceAuthority({tenantId:operation.tenantId,repositoryId:operation.repositoryId,
      revision:operation.baseRevision,sourceAccessRef:operation.sourceAccessRef});
    if(!authority||authority.sourceAccessRef!==operation.sourceAccessRef||authority.grantGeneration!==operation.grantGeneration)
      fail('exact base source-grant epoch is not active');
    // A response can be lost after the monetary transaction commits but
    // before the signed candidate lease reaches QA. Recover that immutable
    // quote instead of reserving a second host slice or changing its terms.
    const retained=this.#ledger.status(monetaryLeaseId);
    if(retained){
      const quote=validatePhysicalCostQuote(retained.quote,this.#quoteKey,now);
      if(quote.leaseId!==monetaryLeaseId||quote.attemptId!==operation.operationId
        ||quote.tenantId!==operation.tenantId||quote.repositoryId!==operation.repositoryId
        ||quote.revision!==operation.baseRevision||quote.sourceAccessRef!==operation.sourceAccessRef
        ||quote.grantGeneration!==operation.grantGeneration||quote.expiresAt!==operation.expiresAt
        ||retained.operationIds.length!==1||retained.operationIds[0]!==`candidate:${operation.operationId}`
        ||physicalCostAxes.some(axis=>retained.heldUnits[axis]!==quote.maximumUnits[axis])
        ||quote.maximumUnits.analysis!==0||quote.maximumUnits['guest-compute']<1
        ||quote.maximumUnits['storage-duration']<1)
        fail('retained monetary quote differs from the exact candidate operation');
      const projection=requireCandidateProjectionReservation(await this.#projection.assert(operation),operation);
      const candidateLease=signForQuote(quote,operation,projection.digest,this.#candidatePrivateKey);
      return {quote,candidateLease};
    }
    // The bounds provider may take a persistent, nonrefundable shared-host
    // hold. Validate the complete tariff window before invoking it.
    const hardTariffs=await loadOperatorHardTariffs(this.#tariffsFile,now);
    for(const axis of hardPhysicalCostAxes)if(hardTariffs[axis].expiresAt<operation.expiresAt)
      fail(`${axis} tariff expires before the candidate attempt`);
    const logTariffs=await loadOperatorLogRiskTariffs(this.#tariffsFile,now);
    for(const axis of logRiskPhysicalCostAxes)if(logTariffs[axis].expiresAt<operation.expiresAt)
      fail(`${axis} tariff expires before the candidate attempt`);
    const fullTariffs=await loadOperatorPhysicalTariffs(this.#tariffsFile,now).catch(()=>undefined);
    if(fullTariffs)for(const axis of physicalCostAxes)if(fullTariffs[axis].expiresAt<operation.expiresAt)
      fail(`${axis} tariff expires before the candidate attempt`);
    await this.#projection.preflight(operation);
    const bound=await this.#boundsProvider({...operation,monetaryLeaseId});
    const riskBacked='operatorRisk' in bound;
    const logRiskBacked=isLogRiskPhysicalEnvelope(bound);
    const maximumUnits=logRiskBacked
      ?requireLogRiskPhysicalEnvelope(bound,monetaryLeaseId,operation.expiresAt)
      :riskBacked?requireRiskBackedPhysicalEnvelope(bound,monetaryLeaseId,operation.expiresAt)
      :requirePhysicalCostBoundEnvelope(bound,monetaryLeaseId,operation.expiresAt);
    if(maximumUnits.analysis!==0||maximumUnits['guest-compute']<1||maximumUnits['storage-duration']<1)
      fail('candidate bounds cannot borrow proof analysis or omit compute/storage');
    const projection=requireCandidateProjectionReservation(await this.#projection.reserve(operation),operation);
    const controlDigest=hash([candidateOperationDigest(operation),projection.digest,
      physicalCostAxes.map(axis=>[axis,(bound.controls as Record<string,unknown>)[axis]]),
      ...(riskBacked?[bound.operatorRisk]:[])]);
    const terms={leaseId:monetaryLeaseId,attemptId:operation.operationId,
      tenantId:operation.tenantId,repositoryId:operation.repositoryId,revision:operation.baseRevision,
      sourceAccessRef:operation.sourceAccessRef,grantGeneration:operation.grantGeneration,
      expiresAt:operation.expiresAt,maximumUnits,controlDigest};
    const quote=logRiskBacked
      ?issueLogRiskPhysicalCostQuote({...terms,tariffs:logTariffs,operatorRisk:bound.operatorRisk},this.#quoteKey,now)
      :riskBacked?issueRiskBackedPhysicalCostQuote({...terms,tariffs:hardTariffs,operatorRisk:bound.operatorRisk},this.#quoteKey,now)
      :fullTariffs?issuePhysicalCostQuote({...terms,tariffs:fullTariffs},this.#quoteKey,now)
        :fail('legacy candidate hard-bound tariff set is unavailable');
    this.#ledger.reserve(quote,`candidate:${operation.operationId}`,quote.maximumUnits,now);
    const candidateLease=signForQuote(quote,operation,projection.digest,this.#candidatePrivateKey);
    return {quote,candidateLease};
  }
}

/** Recovery requires both independent signatures and the actual durable
 * reservation. An arbitrary signed blob or a valid but unreserved quote is
 * insufficient to dispatch guest patch work. */
export function requireReservedCandidateLease(value:unknown,publicKeyPem:string,ledger:PhysicalCostLedger,now=Date.now()):Readonly<CandidateLease>{
  const lease=verifyCandidateLease(value,publicKeyPem,now);
  const operation=lease.operation,monetary=ledger.status(lease.monetaryLeaseId);
  if(!monetary||monetary.quote.digest!==lease.quoteDigest
    ||(monetary.quote.version!==1
      ?lease.version!==3||monetary.quote.maximumMicros!==lease.providerAllocationMicros
      :lease.version!==2||monetary.quote.maximumMicros!==lease.maximumProviderCostMicros)
    ||monetary.quote.attemptId!==operation.operationId||monetary.quote.tenantId!==operation.tenantId
    ||monetary.quote.repositoryId!==operation.repositoryId||monetary.quote.sourceAccessRef!==operation.sourceAccessRef
    ||monetary.quote.grantGeneration!==operation.grantGeneration||monetary.quote.revision!==operation.baseRevision
    ||monetary.quote.expiresAt!==operation.expiresAt
    ||!monetary.operationIds.includes(`candidate:${operation.operationId}`))fail('signed candidate has no matching durable monetary reservation');
  return lease;
}
