export const appleIosVmPlatform: 'ios-simulator-aws-vm-v1';
export interface AppleIosVmIdentity { preparedImageDigest: string; guestPreparationDigest: string; hardwareModelDigest: string; simulatorRuntime: string; deviceType: string }
export interface AppleIosVmStep { kind: 'press'|'observe'; selector: {text: string}; expected?: string }
export interface AppleIosVmCasePlan { revision: string; platform: typeof appleIosVmPlatform; surface: 'ios-simulator'; buildScriptPath: string; app: string; plan: AppleIosVmStep[]; observationBasis: 'host-framebuffer'; vmIdentity: AppleIosVmIdentity }
export interface AppleIosVmResult { observationBasis: 'host-framebuffer'; isolation: 'macos-vz-guest-v1'; beforeDigest: string; afterDigest: string; passed: boolean; observations: Record<string,unknown>[]; vmIdentity: AppleIosVmIdentity; cleanup: {vmStopped:true;disposableDisksRemoved:true} }
export function validAppleIosVmIdentity(value: unknown): value is AppleIosVmIdentity;
export function reviewAppleIosVmSteps(value: unknown): AppleIosVmStep[];
export function validAppleIosVmCasePlan(value: unknown): value is AppleIosVmCasePlan;
export function observedAppleIosVmVerdict(plan: unknown, result: unknown): 'passed'|'failed';
