import { createGcpPhysicalBoundsProvider, type GcpPhysicalControlSnapshot, type GcpPinnedShape } from './gcp-physical-bounds.js';
import { readGcloudPhysicalInstance } from './gcp-resource-fence.js';
import type { GcpSharedHostBudget } from './gcp-shared-host-budget.js';
import type { PhysicalCostBoundsProvider } from './physical-cost-bridge.js';
import type { GcpLoggingFenceReceipt, GcpLoggingRiskReceipt } from './gcp-logging-fence.js';
import { createHash } from 'node:crypto';
import {candidateOperation} from '@thewrkr/worlds-contracts/candidate-lease';
import type {CandidateBoundsProvider} from './physical-candidate-lease.js';

type Scope = Parameters<PhysicalCostBoundsProvider>[0];
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && (value as number) >= min;
const timestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const hash = (value: unknown): string => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('GCP physical cost control: Worlds host-cap response is malformed');
  return value as Record<string, unknown>;
};

/** Authenticated Worlds host readiness bounds kernel resources. It does
 * not by itself establish an external provider-billing receipt. */
export function readWorldsHostCap(value: unknown, scope: Scope, now = Date.now()): GcpPhysicalControlSnapshot['host'] {
  const response=record(value), placement=record(response.placement), binding=record(response.quoteBinding), limits=record(response.limits), available=record(response.available);
  if (response.kind!=='WorldsPhysicalHostCapReadiness'||response.version!==1||response.ready!==true
    || response.scope!=='live-jailed-host-kernel-caps-not-provider-billed-parity'
    || placement.tenantId!==scope.tenantId||placement.repositoryId!==scope.repositoryId||placement.sourceAccessRef!==scope.sourceAccessRef||placement.grantGeneration!==scope.grantGeneration
    || !id(placement.placementId)||!id(placement.incarnation)
    || binding.attemptId!==scope.attemptId||binding.leaseId!==scope.leaseId||binding.expiresAt!==scope.expiresAt
    || !digest(response.capDigest)||response.capDigest!==hash({placement,quoteBinding:binding,limits})
    || !timestamp(response.observedAt)||!timestamp(response.validUntil)
    || Date.parse(response.observedAt)>now+1000||now-Date.parse(response.observedAt)>10_000
    || Date.parse(response.validUntil)<now||Date.parse(response.validUntil)>Date.parse(response.observedAt)+10_000)
    throw Error('GCP physical cost control: Worlds host cap is stale or not bound to exact quote scope');
  if (!integer(limits.vcpuCount,1)||!integer(limits.memoryMiB,1)||!integer(limits.maxLifetimeMs,1)||!integer(limits.maxShutdownMs,1)
    || !integer(limits.maxRootfsBytes,1)||!integer(limits.maxConsoleLogBytes,1)
    || !integer(limits.guestPublicNetworkBytes)||!integer(limits.hostIngressBytes)||!integer(limits.hostEgressBytes)
    || !['closed','public-build-egress'].includes(String(limits.guestNetworkMode))
    || !integer(available.remainingLifetimeMs,1)||available.remainingLifetimeMs>limits.maxLifetimeMs
    || Date.parse(scope.expiresAt)>now+Number(available.remainingLifetimeMs)-Number(limits.maxShutdownMs)
    || !integer(available.guestPublicNetworkBytes)||available.guestPublicNetworkBytes>limits.guestPublicNetworkBytes
    || !integer(available.hostIngressBytes)||available.hostIngressBytes>limits.hostIngressBytes
    || !integer(available.hostEgressBytes)||available.hostEgressBytes>limits.hostEgressBytes)
    throw Error('GCP physical cost control: Worlds host cap has no bounded guest lifetime or quota');
  return {
    leaseId: scope.leaseId, placementId: placement.placementId as string, incarnation: placement.incarnation as string, evidenceDigest: response.capDigest as string,
    expiresAt: scope.expiresAt, guestVcpuCount: limits.vcpuCount as number, guestMaxLifetimeMs: limits.maxLifetimeMs as number,
    maxShutdownMs: limits.maxShutdownMs as number,
    guestNetworkMode: limits.guestNetworkMode as 'closed' | 'public-build-egress', guestEgressQuotaBytes: limits.guestPublicNetworkBytes as number,
    hostIngressQuotaBytes: available.hostIngressBytes as number, hostEgressQuotaBytes: available.hostEgressBytes as number,
    networkEvidenceDigest: hash({capDigest:response.capDigest,available,observedAt:response.observedAt}),
  };
}

/** CLI path: cap data comes from the exact GCP resource, a durable watchdog,
 * and the authenticated Worlds host. A pinned cached base means this
 * attempt performs no separate base-image build or acquisition; application
 * builds inside the guest still consume its compute, disk, and network caps.
 * Missing provider-billed axes stay absent. */
export function createGcpOperatorBoundsProvider(input: {
  pinned: GcpPinnedShape; budget: Pick<GcpSharedHostBudget, 'reserveAttempt'>;
  /** Private operator policy; one claim is held from the host contingency for each distinct attempt. */
  riskCollateralMicros:number;
  readHostCap: (scope: Scope) => Promise<unknown>;
  readBaseReadiness: (scope: Scope) => Promise<unknown>;
  basePins: {manifestSha256:string;rootfsSparseDigest:string};
  loggingScope: {network:string;subnet:string};
  readLoggingFence: () => Promise<GcpLoggingFenceReceipt | GcpLoggingRiskReceipt>;
  readInstance?: (pinned: GcpPinnedShape) => Promise<GcpPhysicalControlSnapshot['instance']>;
}): PhysicalCostBoundsProvider {
  return createGcpPhysicalBoundsProvider({
    pinned: input.pinned, budget: input.budget, riskCollateralMicros:input.riskCollateralMicros,
    readLive: async scope => {
      const [instance,rawHost,rawBase,logging] = await Promise.all([
        input.readInstance ? input.readInstance(input.pinned) : readGcloudPhysicalInstance(input.pinned),
        input.readHostCap(scope),
        input.readBaseReadiness(scope),
        input.readLoggingFence(),
      ]);
      const host=readWorldsHostCap(rawHost,scope);
      const logRisk=!!logging&&logging.chargeableLoggingDisabled===false&&logging.operatorLoggingRisk===true;
      if(!logging||(logging.chargeableLoggingDisabled!==true&&!logRisk)||logging.projectId!==input.pinned.projectId
        ||logging.zone!==input.pinned.zone||logging.network!==input.loggingScope.network
        ||logging.subnet!==input.loggingScope.subnet||!digest(logging.evidenceDigest)
        ||!integer(logging.observedAtMs)||logging.observedAtMs>Date.now()+1000
        ||Date.now()-logging.observedAtMs>10_000)
        throw Error('GCP physical cost control: logging inventory is missing, stale, or for another host network');
      const base=record(rawBase),basePlacement=record(base.placement),artifact=record(base.artifact);
      if(base.kind!=='WorldsReusableBaseReadiness'||base.version!==1||base.ready!==true||base.hostileCodeCertified!==true
        ||base.scope!=='operator-prepared-reusable-base-no-attempt-network-acquisition'
        ||basePlacement.placementId!==host.placementId||basePlacement.incarnation!==host.incarnation
        ||basePlacement.tenantId!==scope.tenantId||basePlacement.repositoryId!==scope.repositoryId
        ||basePlacement.sourceAccessRef!==scope.sourceAccessRef||basePlacement.grantGeneration!==scope.grantGeneration
        ||!id(basePlacement.incarnation)||!digest(artifact.manifestSha256)||!digest(artifact.rootfsSparseDigest)
        ||artifact.manifestSha256!==input.basePins.manifestSha256
        ||artifact.rootfsSparseDigest!==input.basePins.rootfsSparseDigest
        ||!integer(artifact.logicalBytes,10*1024**3))
        throw Error('GCP physical cost control: reusable base differs from exact host placement or operator pins');
      const networkControl=(axis:'network-ingress'|'egress',maximumUnits:number)=>({
        leaseId:scope.leaseId,maximumUnits,enforcement:'worlds-host-kernel-uplink-quota',
        evidenceDigest:hash({axis,networkEvidenceDigest:host.networkEvidenceDigest,instanceId:instance.id,maximumUnits}),
        expiresAt:scope.expiresAt,
      });
      return {instance,host,...(logRisk?{loggingRiskEvidenceDigest:logging.evidenceDigest}:{}),additional:{
        'image-build':{leaseId:scope.leaseId,maximumUnits:0,enforcement:'prebuilt-pinned-base-no-attempt-acquisition',
          evidenceDigest:hash({base,hostCapDigest:host.evidenceDigest,instanceId:instance.id}),expiresAt:scope.expiresAt},
        ...(logRisk?{}:{'provider-logs':{leaseId:scope.leaseId,maximumUnits:0,enforcement:'gcp-exact-network-chargeable-logging-fence',
          evidenceDigest:hash({logging,instanceId:instance.id,hostCapDigest:host.evidenceDigest}),expiresAt:scope.expiresAt}}),
        'network-ingress':networkControl('network-ingress',host.hostIngressQuotaBytes),
        egress:networkControl('egress',host.hostEgressQuotaBytes),
      }};
    },
  });
}

/** Candidate preparation consumes host time, disk and operator risk under its
 * own monetary lease. It has zero Resolve analysis quanta; the exact patch and
 * receiver-volume identity are bound separately by the candidate issuer. */
export function createGcpCandidateBoundsProvider(input:Parameters<typeof createGcpOperatorBoundsProvider>[0]):CandidateBoundsProvider{
  const proofBounds=createGcpOperatorBoundsProvider(input);
  return async value=>{
    const operation=candidateOperation(value);
    return proofBounds({tenantId:operation.tenantId,repositoryId:operation.repositoryId,
      revision:operation.baseRevision,sourceAccessRef:operation.sourceAccessRef,
      grantGeneration:operation.grantGeneration,attemptId:operation.operationId,
      leaseId:value.monetaryLeaseId,maxQuanta:0,expiresAt:operation.expiresAt});
  };
}
