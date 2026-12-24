export interface ModuleResourceDeclaration { id: string; capability: string; environment: string; source: { path: string; digest: string }; }
export interface ModuleResourceCandidate extends ModuleResourceDeclaration { fidelity: "emulator"; reason?: string; sourceRefs?: string[]; protocolSource?: { path: string; digest: string }; scope?: "entry-package"; provisional?: true; }
export interface ModuleResourceCandidates {
  kind: "WorldsModuleResourceCandidates"; version: 1; repositoryId: string; revision: string; entrypointPath: string;
  discoveryVersion: string; candidates: ModuleResourceCandidate[]; gaps: unknown[]; digest: string;
}
export function moduleResourceDeclaration(value: ModuleResourceCandidate): ModuleResourceDeclaration;
export function validateModuleResourceCandidates(value: unknown, expected: { repositoryId: string; revision: string; entrypointPath: string }): ModuleResourceCandidates;
export function resourceDigest(value: unknown): string;
