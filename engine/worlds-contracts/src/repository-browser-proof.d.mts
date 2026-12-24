export const repositoryBrowserOwnedOrigin: "http://worlds-browser.local";
export const repositoryBrowserActions: readonly string[];
export function validRepositoryBrowserExpectation(value: unknown): boolean;
export function validateRepositoryBrowserInput(value: unknown): Record<string, any>;
export function repositoryBrowserObservationMatches(observation: any, origin: string): boolean;
export function validBrowserSyntheticValue(value: unknown): value is string;
export function repositoryBrowserOrigin(input:unknown):string;
