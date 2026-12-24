import type { CutBasis, CutFidelity } from "./world-fidelity.mjs";
import type { NetworkProtocol } from "./boundary-inventory.mjs";
import type { AdmittedWorldPlan } from "./world-plan.mjs";
import type { NetworkCalibrationReceipt } from "./network-calibration.mjs";
export type NetworkModelKind = "emulator" | "replay" | "state-machine";
export declare const NETWORK_WORLD_MECHANISMS: Readonly<{ network: "dns-gateway" }>;
export declare const NETWORK_MODEL_BASIS: Readonly<Record<NetworkModelKind, CutBasis>>;
/** A configuration key the world set for a bound cut, and the value naming its stand-in. */
export interface NetworkWorldBinding { cutId: string; source: "env"; key: string; value: string }
/** `bindings` is present exactly when the cut's candidate carries bindings. */
export interface NetworkWorldRoute { cutId: string; authority: string; protocol: NetworkProtocol; model: NetworkModelKind; artifactDigest: string; bindings?: { source: "env"; key: string; value: string }[] }
/** A refused crossing to review: the authority observed, how often, and the source sites that may have made it. */
export interface NetworkFollowUp {
  readonly protocol: NetworkProtocol; readonly authority: string; readonly attempts: number; readonly evidenceDigest: string | null;
  /** The inventory candidate that already proves this authority (left uncut by the plan), or null. */
  readonly candidateId: string | null;
  readonly callers: readonly { code: string; path: string; line: number; match: "named" | "possible" }[];
}
export interface ValidatedNetworkWorld {
  readonly admission: AdmittedWorldPlan;
  readonly receipt: { readonly digest: string; readonly cuts: readonly unknown[]; readonly escapes: readonly unknown[] };
  readonly routes: readonly NetworkWorldRoute[];
  readonly trust: { kind: "WorldsNetworkTrustInjection"; runtime: string; mechanisms: string[]; findings: { code: string; detail: string }[] };
  readonly calibrations: readonly NetworkCalibrationReceipt[];
  readonly observations: Readonly<Record<string, { receiptDigest: string; attempts: number } | null>>;
  readonly followUps: readonly NetworkFollowUp[];
  readonly digest: string;
}
/** World plan admission with the network mechanism only, refusing other tiers' inputs. */
export declare function admitNetworkWorldPlan(plan: unknown, inventory: unknown): AdmittedWorldPlan;
/** The keys an admitted world sets, one per bound cut binding; refuses one key bound to two values. */
export declare function networkWorldBindings(admission: AdmittedWorldPlan, inventory: unknown): readonly NetworkWorldBinding[];
/** Refuses an environment of another tier that sets a key the network world binds. */
export declare function assertNetworkBindingsUnshadowed(bindings: readonly NetworkWorldBinding[], environment: Record<string, string> | undefined, label?: string): void;
export declare const NETWORK_ENDPOINT_GAP_CODES: readonly string[];
export declare function networkFollowUps(escapes: readonly unknown[], inventory: unknown): readonly NetworkFollowUp[];
export declare function validateNetworkWorldEvidence(evidence: unknown, context: { plan: unknown; inventory: unknown }): ValidatedNetworkWorld;
export interface NetworkCutOutcome {
  readonly candidateId: string; readonly authority: string; readonly protocol: NetworkProtocol; readonly model: NetworkModelKind;
  readonly basis: CutBasis; readonly fidelity: CutFidelity; readonly calls: number; readonly satisfied: boolean; readonly reasons: readonly string[];
  readonly bindings: readonly { key: string; value: string }[];
  /** Set when the cut stands in for an authority a previous run observed and a reviewer accepted, not one source proves. */
  readonly observation: { receiptDigest: string; attempts: number } | null;
}
export interface NetworkEscapeGap {
  readonly code: "network-escape"; readonly coordinate: { kind: "network"; protocol: NetworkProtocol; authority: string };
  readonly disposition: "denied" | "uncontrolled"; readonly attempts: number; readonly detail: string;
}
export declare function networkCutOutcomes(validated: ValidatedNetworkWorld, now: Date | string | number): {
  readonly cuts: readonly NetworkCutOutcome[]; readonly gaps: readonly NetworkEscapeGap[]; readonly trustFindings: readonly { code: string; detail: string }[]; readonly followUps: readonly NetworkFollowUp[];
};
