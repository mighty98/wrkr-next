import { type PayloadOrigin } from "./mock-policy.mjs";
export type SimulationFailure = "failed" | "timedout" | "connectionrefused";
export type SimulationOutcome = {
    kind: "response";
    status: number;
    headers: Record<string, string>;
    body: unknown;
    delayMs: number;
} | {
    kind: "abort";
    failure: SimulationFailure;
    delayMs: number;
};
export interface HttpSimulation {
    id: string;
    method: string;
    /** Null means the application origin; an exact origin admits a reviewed provider boundary. */
    origin?: string | null;
    path: string;
    requestBodyDigest: string | null;
    outcomes: SimulationOutcome[];
}
export interface SocketSimulation {
    id: string;
    path: string;
    exchanges: Array<{
        receive: string;
        send: string[];
        close: {
            code: number;
            reason: string;
        } | null;
    }>;
}
export type BrowserApiSimulation = {
    api: "battery";
    charging: boolean;
    level: number;
    chargingTime: number;
    dischargingTime: number;
} | {
    api: "clipboard";
    readText: string;
    writable: boolean;
};
export interface BrowserSimulationPlan {
    schemaVersion: 1;
    origin: PayloadOrigin;
    contractDigest: string;
    /** Fail closed when the browser reaches a dynamic boundary without a reviewed mock. */
    strict?: boolean;
    /** Reusable controlled outcome for deliberately varied failure worlds. */
    fallback?: SimulationOutcome | null;
    http: HttpSimulation[];
    sockets: SocketSimulation[];
    clock: {
        now: string;
    } | null;
    permissions: Array<{
        name: string;
        state: "granted" | "denied";
    }>;
    geolocation: {
        latitude: number;
        longitude: number;
        accuracy: number;
    } | null;
    apis: BrowserApiSimulation[];
}
export interface SimulationReceipt {
    schemaVersion: 1;
    planDigest: string;
    calls: Array<{
        id: string;
        channel: "http" | "websocket";
        requestDigest: string;
        outcomeDigest: string;
        sequence: number;
    }>;
    installed: Array<{
        channel: "clock" | "permission" | "geolocation" | "browser-api";
        name: string;
        digest: string;
    }>;
    unexpected: string[];
    /** Machine-readable boundary debt. Optional only for retained v1 receipts written before this field existed. */
    blockedBoundaries?: SimulationBlockedBoundary[];
    unused: string[];
}
export interface SimulationBlockedBoundary {
    channel: "http" | "websocket";
    method: string;
    /** Query-free, credential-free origin/path or an admitted simulation id. */
    target: string;
    authority: "application" | "external" | "unknown";
    reason: "missing-contract" | "request-mismatch" | "outcome-exhausted";
    occurrences: number;
}
/** Legacy receipts fail closed as unknown coverage debt. */
export declare function simulationBoundaryDebt(value: SimulationReceipt | null | undefined): SimulationBlockedBoundary[];
export declare function simulationHasApplicationDebt(value: SimulationReceipt | null | undefined): boolean;
export declare function validateBrowserSimulation(value: BrowserSimulationPlan): BrowserSimulationPlan;
export declare function browserSimulationDigest(value: BrowserSimulationPlan): string;
export declare function admitOwnedBrowserSimulation(value: BrowserSimulationPlan, origin:string): BrowserSimulationPlan;
export interface BrowserSimulationCut {id:string;authority:string;method:string;path:string;calls:number;fidelity:'simulated';basis:'accepted-case';planDigest:string}
export declare function verifyOwnedBrowserSimulation(value:unknown,receipt:unknown,origin:string): BrowserSimulationCut[];
