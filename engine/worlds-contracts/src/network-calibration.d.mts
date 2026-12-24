import type { NetworkModelKind } from "./network-world.mjs";
export type NetworkCalibrationComparison = "status" | "shape" | "exact";
export type NetworkCalibrationProtocol = "http" | "https" | "grpc" | "tls";
/** HTTP(S): a method and path (a write may carry a JSON body). gRPC: POST to /pkg.Service/Method. Opaque TLS: STREAM *. */
export interface NetworkCalibrationCase { id: string; method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "STREAM"; path: string; compare: NetworkCalibrationComparison; body?: unknown }
export type NetworkCalibrationWriteMode = "sandbox" | "test-mode" | "dry-run";
export interface NetworkCalibrationWriteDeclaration { mode: NetworkCalibrationWriteMode; authority: string | null; marker: { header: string; value: string } | null; operations: string[] }
export interface NetworkCalibrationCredential { reference: string; scope: Record<string, string>; header: string; scheme: "Bearer" | "Basic" | "Token" | null }
export interface NetworkCalibrationRequest {
  kind: "WorldsNetworkCalibrationRequest"; version: 1;
  subject: { protocol: NetworkCalibrationProtocol; authority: string; model: NetworkModelKind; reference: string };
  cases: NetworkCalibrationCase[]; credential: NetworkCalibrationCredential | null; maxAgeHours: number;
  budget: { requests: number; responseBytes: number; timeoutMs: number };
  writes?: NetworkCalibrationWriteDeclaration;
}
/** `status` is the HTTP status, the grpc-status for gRPC, and null for opaque TLS. */
export interface NetworkCalibrationObservation { status: number | null; mediaType: string | null; shapeDigest: string; bodyDigest: string | null }
export interface NetworkCalibrationCaseResult extends Omit<NetworkCalibrationCase, "body"> {
  real: NetworkCalibrationObservation | null; standIn: NetworkCalibrationObservation | null; status: "matched" | "diverged" | "blocked"; reason: string | null;
  /** For a write (HTTP write, gRPC call, opaque-TLS exchange): the digest of the bytes sent, and how it was declared and where it went. */
  sent?: string; declared?: { mode: NetworkCalibrationWriteMode; authority: string } | null;
}
export interface NetworkCalibrationReceipt {
  kind: "WorldsNetworkCalibrationReceipt"; version: 1;
  subject: { protocol: NetworkCalibrationProtocol; authority: string; model: NetworkModelKind; artifactDigest: string };
  requestDigest: string; operations: string[]; cases: NetworkCalibrationCaseResult[]; status: "calibrated" | "diverged" | "blocked";
  calibratedAt: string; validUntil: string; credential: { referenceDigest: string; header: string } | null; used: { requests: number; responseBytes: number }; digest: string;
}
export interface CalibratedCutRoute { authority: string; protocol: string; model: string; artifactDigest: string; operations: readonly string[] }
export declare const NETWORK_CALIBRATION_LIMITS: Readonly<{ cases: number; pathBytes: number; requests: number; responseBytes: number; timeoutMs: number; maxAgeHours: number; bodyBytes: number }>;
export declare const NETWORK_CALIBRATION_METHODS: readonly ["GET", "HEAD"];
export declare const NETWORK_CALIBRATION_WRITE_METHODS: readonly ["POST", "PUT", "PATCH", "DELETE"];
export declare const NETWORK_CALIBRATION_WRITE_MODES: readonly NetworkCalibrationWriteMode[];
export declare const NETWORK_CALIBRATION_PROTOCOLS: readonly NetworkCalibrationProtocol[];
export declare const NETWORK_CALIBRATION_COMPARISONS: readonly NetworkCalibrationComparison[];
export declare const NETWORK_CALIBRATION_MODELS: readonly NetworkModelKind[];
export declare function admitNetworkCalibrationRequest(value: unknown): Readonly<NetworkCalibrationRequest & { digest: string }>;
export declare function calibrationObservation(response: { status: number; headers?: Record<string, string | string[] | undefined>; body: Buffer | string | null }): Omit<NetworkCalibrationObservation, "bodyDigest"> & { bodyDigest: string };
export declare function grpcCalibrationObservation(response: { grpcStatus: number; headers?: Record<string, string | string[] | undefined>; body: Buffer | string | null }): NetworkCalibrationObservation & { bodyDigest: string };
export declare function streamCalibrationObservation(response: { body: Buffer | string | null }): NetworkCalibrationObservation & { bodyDigest: string };
export interface NetworkCalibrationCaseExtra { sent?: string; declared?: { mode: NetworkCalibrationWriteMode; authority: string } | null }
export declare function compareCalibrationCase(item: NetworkCalibrationCase, real: NetworkCalibrationObservation, first: NetworkCalibrationObservation, second: NetworkCalibrationObservation, extra?: NetworkCalibrationCaseExtra): NetworkCalibrationCaseResult;
export declare function blockedCalibrationCase(item: NetworkCalibrationCase, reason: string, extra?: NetworkCalibrationCaseExtra): NetworkCalibrationCaseResult;
export declare function admitCalibrationWriteDeclaration(value: unknown, subject: { protocol: NetworkCalibrationProtocol; authority: string }): NetworkCalibrationWriteDeclaration;
export declare function calibrationWriteTargets(request: unknown): Map<string, { mode: NetworkCalibrationWriteMode; authority: string; marker: { header: string; value: string } | null }>;
export declare function sealNetworkCalibrationReceipt(input: { request: unknown; artifactDigest: string; cases: NetworkCalibrationCaseResult[]; calibratedAt: string; used: { requests: number; responseBytes: number } }): Readonly<NetworkCalibrationReceipt>;
export declare function validateNetworkCalibrationReceipt(value: unknown): Readonly<NetworkCalibrationReceipt>;
export declare function calibrationBindsCut(receipt: unknown, route: CalibratedCutRoute): boolean;
export declare function calibrationCoversCut(receipt: unknown, route: CalibratedCutRoute, now: Date | string | number): boolean;
