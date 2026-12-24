import { createHash } from 'node:crypto';
import { PhysicalBoundsUnavailableBeforeHold, requireLogRiskPhysicalEnvelope, requireRiskBackedPhysicalEnvelope, type PhysicalCostBoundControl, type RiskBackedPhysicalEnvelope, type LogRiskPhysicalEnvelope, type PhysicalCostBoundsProvider } from './physical-cost-bridge.js';
import type { GcpResourceIdentity } from './gcp-resource-fence.js';
import type { GcpSharedHostBudget, GcpAttemptBudgetReceipt } from './gcp-shared-host-budget.js';

type Scope = Parameters<PhysicalCostBoundsProvider>[0];
type ExtraAxis = 'image-build' | 'network-ingress' | 'egress' | 'provider-logs';
export interface GcpPhysicalControlSnapshot {
  /** Read from the exact Compute Engine instance, not a request payload. */
  instance: {
    projectId: string; zone: string; name: string; id: string; createdAtMs: number; terminationAtMs: number; status: 'RUNNING'; machineType: string;
    vcpuCount: number; maxRunDurationSeconds: number; instanceTerminationAction: 'DELETE'; automaticRestart: false;
    disks: Array<{ id: string; name: string; boot: boolean; autoDelete: boolean; type: string; sizeGiB: number; provisionedIops: number; provisionedThroughputMb: number }>;
  };
  /** Authenticated jailed-host and independent resource-fence observations. */
  host: {
    leaseId: string; placementId: string; incarnation: string; evidenceDigest: string; expiresAt: string;
    guestVcpuCount: number; guestMaxLifetimeMs: number; maxShutdownMs: number; guestNetworkMode: 'closed' | 'public-build-egress'; guestEgressQuotaBytes: number;
    hostIngressQuotaBytes: number; hostEgressQuotaBytes: number; networkEvidenceDigest: string;
  };
  /** Independent control receipts for axes outside GCP VM/disk scheduling. */
  additional: Partial<Record<ExtraAxis, PhysicalCostBoundControl>>;
  /** Exact read-only GCP inventory when chargeable project logs remain on. */
  loggingRiskEvidenceDigest?: string;
}

export interface GcpPinnedShape {
  projectId: string; zone: string; name: string; instanceId: string;
  machineType: string; vcpuCount: number; diskType: string; diskSizeGiB: number;
  provisionedIops: number; provisionedThroughputMb: number; maxRunDurationSeconds: number;
}

const bounded = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
const digest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const seal = (value: unknown): string => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fail = (message: string): never => { throw Error(`GCP physical cost control: ${message}`); };

/** The caller receives no cap knobs. The adapter reads the exact live GCP and
 * host state through an operator-owned callback, then refuses missing axes. */
export function createGcpPhysicalBoundsProvider(input: { pinned: GcpPinnedShape; readLive: (scope: Scope) => Promise<GcpPhysicalControlSnapshot>; budget: Pick<GcpSharedHostBudget,'reserveAttempt'>; riskCollateralMicros:number }): PhysicalCostBoundsProvider {
  return async scope => {
    if(!Number.isSafeInteger(input.riskCollateralMicros)||input.riskCollateralMicros<1)
      fail('operator per-attempt risk collateral is unavailable');
    const live = await input.readLive(scope);
    const vm = live?.instance, host = live?.host, pinned = input.pinned;
    if (!vm || !host) throw Error('GCP physical cost control: live VM or host cap is unavailable');
    const disk=vm.disks[0];
    if(!disk)throw Error('GCP physical cost control: pinned boot disk is absent');
    if (vm.projectId !== pinned.projectId || vm.zone !== pinned.zone || vm.name !== pinned.name || vm.id !== pinned.instanceId
      || vm.machineType !== pinned.machineType || vm.vcpuCount !== pinned.vcpuCount || vm.status !== 'RUNNING'
      || vm.maxRunDurationSeconds !== pinned.maxRunDurationSeconds || vm.instanceTerminationAction !== 'DELETE' || vm.automaticRestart !== false
      || vm.disks.length !== 1 || disk.boot !== true || disk.autoDelete !== true
      || disk.type !== pinned.diskType || disk.sizeGiB !== pinned.diskSizeGiB
      || disk.provisionedIops !== pinned.provisionedIops || disk.provisionedThroughputMb !== pinned.provisionedThroughputMb)
      fail('live VM, auto-delete disk, or pinned billable shape differs');
    const fundedEndMs=vm.createdAtMs+(vm.maxRunDurationSeconds+300)*1000;
    if (!bounded(vm.createdAtMs, 1, Date.now()) || !bounded(vm.terminationAtMs, Math.max(Date.now()+1,vm.createdAtMs+(vm.maxRunDurationSeconds-30)*1000), fundedEndMs-30_000)
      || !Number.isSafeInteger(fundedEndMs) || !/^[0-9]+$/u.test(vm.id) || !/^[0-9]+$/u.test(disk.id) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/u.test(disk.name)
      || !bounded(vm.vcpuCount, 1, 128) || !bounded(vm.maxRunDurationSeconds, 30, 86_400)
      || !bounded(disk.sizeGiB, 1, 65_536) || !bounded(disk.provisionedIops, 1, 1_000_000)
      || !bounded(disk.provisionedThroughputMb, 1, 1_000_000)) fail('provider shape exceeds bounded arithmetic');
    if (host.leaseId !== scope.leaseId || typeof host.placementId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(host.placementId)
      || typeof host.incarnation !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(host.incarnation)
      || !digest(host.evidenceDigest) || typeof host.expiresAt!=='string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(host.expiresAt)
      || !Number.isFinite(Date.parse(host.expiresAt)) || new Date(host.expiresAt).toISOString()!==host.expiresAt || host.expiresAt < scope.expiresAt
      || !bounded(host.guestVcpuCount, 1, vm.vcpuCount) || !bounded(host.guestMaxLifetimeMs, 1, 86_400_000) || !bounded(host.maxShutdownMs,1,300_000)
      || !['closed', 'public-build-egress'].includes(host.guestNetworkMode)
      || !bounded(host.guestEgressQuotaBytes, 0, 64 * 1024 ** 3)
      || !bounded(host.hostIngressQuotaBytes, 1, 64 * 1024 ** 3)
      || !bounded(host.hostEgressQuotaBytes, 1, 64 * 1024 ** 3)
      || !digest(host.networkEvidenceDigest)
      || (host.guestNetworkMode === 'closed' && host.guestEgressQuotaBytes !== 0)) fail('host placement cap is missing or stale');
    const logRisk=live.loggingRiskEvidenceDigest!==undefined;
    if(logRisk&&!digest(live.loggingRiskEvidenceDigest))fail('logging risk inventory is invalid');
    const extraAxes=logRisk?['image-build','network-ingress','egress'] as const:['image-build','network-ingress','egress','provider-logs'] as const;
    if(!live.additional||Object.keys(live.additional).some(axis=>!(extraAxes as readonly string[]).includes(axis)))
      fail('provider supplied an unknown or internally owned cost axis');
    const missing=extraAxes.filter(axis=>!live.additional[axis]);
    if(missing.length) throw new PhysicalBoundsUnavailableBeforeHold(`${missing.join(', ')} have no independent hard-cap receipts`);
    // A replay of this exact lease is an idempotent lookup in the shared-host
    // budget. It cannot create another attempt reservation or select another
    // VM. Physical time and network use remain charged to their own caps.
    const retry:PhysicalCostBoundControl={leaseId:scope.leaseId,maximumUnits:0,
      enforcement:'gcp-pinned-host-idempotent-lease',
      evidenceDigest:seal({identity:{projectId:vm.projectId,zone:vm.zone,name:vm.name,instanceId:vm.id,diskId:disk.id},
        leaseId:scope.leaseId,attemptId:scope.attemptId,scope}),expiresAt:scope.expiresAt};
    // Check every hard-bound axis before consuming a nonrefundable host hold.
    // This provisional digest validates shape only; it never leaves this
    // function as an issued collateral receipt.
    const provisionalControls={
      analysis:{leaseId:scope.leaseId,maximumUnits:scope.maxQuanta,enforcement:'resolve-quantum-ledger',evidenceDigest:host.evidenceDigest,expiresAt:scope.expiresAt},
      'guest-compute':{leaseId:scope.leaseId,maximumUnits:1,enforcement:'pending-shared-host-budget',evidenceDigest:host.evidenceDigest,expiresAt:scope.expiresAt},
      'storage-duration':{leaseId:scope.leaseId,maximumUnits:1,enforcement:'pending-shared-host-budget',evidenceDigest:host.evidenceDigest,expiresAt:scope.expiresAt},
      retry,
      ...live.additional,
    };
    const provisionalRiskDigest=seal({scope,pinned,phase:'pre-reservation-shape-only'});
    if(logRisk)requireLogRiskPhysicalEnvelope({controls:provisionalControls,operatorRisk:{axes:['provider-logs','cleanup','tax'],collateralMicros:input.riskCollateralMicros,
      receiptDigest:provisionalRiskDigest,loggingEvidenceDigest:live.loggingRiskEvidenceDigest,providerHardCap:false}},scope.leaseId,scope.expiresAt);
    else requireRiskBackedPhysicalEnvelope({controls:provisionalControls,operatorRisk:{axes:['cleanup','tax'],collateralMicros:input.riskCollateralMicros,
      receiptDigest:provisionalRiskDigest,providerHardCap:false}},scope.leaseId,scope.expiresAt);
    if (!input.budget) fail('shared host resource budget is unavailable');
    const identity:GcpResourceIdentity={projectId:vm.projectId,zone:vm.zone,name:vm.name,instanceId:vm.id,diskName:disk.name,diskId:disk.id};
    const reserved=input.budget.reserveAttempt({scope,identity,startedAtMs:vm.createdAtMs,vcpuCount:vm.vcpuCount,
      maxShutdownMs:host.maxShutdownMs,riskCollateralMicros:input.riskCollateralMicros});
    const attempt:GcpAttemptBudgetReceipt=reserved.attempt;
    const automatic = (axis: 'analysis' | 'guest-compute' | 'storage-duration', maximumUnits: number, enforcement: string): PhysicalCostBoundControl => ({
      leaseId: scope.leaseId, maximumUnits, enforcement, evidenceDigest: seal({instance:vm,host,reserved,axis,maximumUnits}), expiresAt: scope.expiresAt,
    });
    const controls = {
      analysis: automatic('analysis', scope.maxQuanta, 'resolve-quantum-ledger'),
      'guest-compute': automatic('guest-compute', attempt.maximumComputeUnits, 'gcp-shared-host-budget-and-independent-vm-fence'),
      // The storage tariff must price this exact pinned disk shape (capacity,
      // provisioned IOPS and throughput) per disk millisecond.
      'storage-duration': automatic('storage-duration', attempt.maximumStorageDurationMs, 'gcp-shared-host-budget-and-independent-disk-reclaimer'),
      retry,
      ...live.additional,
    };
    if(attempt.version!==2)throw Error('GCP physical cost control: shared host returned a legacy attempt without operator risk');
    if(attempt.riskCollateralMicros!==input.riskCollateralMicros)
      fail('shared host returned no exact operator risk claim');
    if(logRisk){
      const operatorRisk:LogRiskPhysicalEnvelope['operatorRisk']={axes:['provider-logs','cleanup','tax'],collateralMicros:attempt.riskCollateralMicros,
        receiptDigest:attempt.digest,loggingEvidenceDigest:live.loggingRiskEvidenceDigest!,providerHardCap:false};
      requireLogRiskPhysicalEnvelope({controls,operatorRisk},scope.leaseId,scope.expiresAt);
      return {controls:controls as LogRiskPhysicalEnvelope['controls'],operatorRisk};
    }
    const operatorRisk:RiskBackedPhysicalEnvelope['operatorRisk']={axes:['cleanup','tax'],collateralMicros:attempt.riskCollateralMicros,
      receiptDigest:attempt.digest,providerHardCap:false};
    requireRiskBackedPhysicalEnvelope({controls,operatorRisk},scope.leaseId,scope.expiresAt);
    return {controls:controls as RiskBackedPhysicalEnvelope['controls'],operatorRisk};
  };
}
