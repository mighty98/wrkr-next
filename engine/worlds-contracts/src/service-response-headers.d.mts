export interface ServiceResponseHeaderExpectation { value: string; match: "exact" | "media-type" }
export type ServiceResponseHeaderExpectations = Record<string, ServiceResponseHeaderExpectation>;
export const serviceResponseHeaderNames: readonly string[];
export function validateResponseHeaderNames(value?: unknown): string[];
export function validateResponseHeaderExpectations(value?: unknown): ServiceResponseHeaderExpectations;
export function captureResponseHeaders(headers: { get(name: string): string | null }, requested: unknown): Record<string, string | null>;
export function matchesResponseHeaders(actual: unknown, expected?: unknown): boolean;
