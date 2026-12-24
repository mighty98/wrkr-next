/** A value the wrkr generates inside the session; the plan names it only by placeholder. */
export type OwnedServiceValue = { name: string; kind: "email" | "password" | "token" };
/** Reviewed variables: literal synthetic configuration or exactly `{{value:name}}`. */
export type ServiceLaunchEnvironment = { values: OwnedServiceValue[]; variables: Record<string, string> };
export const serviceLaunchEnvironmentLimits: Readonly<{ values: number; variables: number; literal: number }>;
export const ownedServiceValueKinds: readonly ["email", "password", "token"];
export function serviceEnvironmentNameAllowed(name: unknown): boolean;
export function admitServiceLaunchEnvironment(value: unknown, declared?: Iterable<string>): ServiceLaunchEnvironment;
