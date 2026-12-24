/** Synthetic test credentials chosen by a proof, never vault secrets. A token or password may be exactly
 * `{{value:name}}`, naming a value the session owns. */
export type ServiceRequestAuth =
  | { scheme: "basic"; username: string; password: string }
  | { scheme: "bearer"; token: string };
export type ServiceRequestAuthRedaction =
  | { scheme: "basic"; username: string; passwordDigest: string; synthetic: true }
  | { scheme: "basic"; username: string; passwordValue: string; synthetic: true }
  | { scheme: "bearer"; tokenDigest: string; synthetic: true }
  | { scheme: "bearer"; tokenValue: string; synthetic: true };
export const serviceRequestAuthLimits: Readonly<{ username: number; password: number; token: number }>;
export function validateServiceRequestAuth(value: unknown): ServiceRequestAuth | undefined;
export function validateSyntheticServiceRequestAuth(value: unknown): ServiceRequestAuth | undefined;
export function serviceRequestAuthValueNames(value: unknown): string[];
export function serviceAuthorizationHeader(value: unknown, values?: ReadonlyMap<string, string>): string;
export function redactServiceRequestAuth(value: unknown): ServiceRequestAuthRedaction | undefined;
