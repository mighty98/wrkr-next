/** For tests: what a model answers that is asked which texts may be shown, or null when it is another question. */
export function texts(body: unknown, keeps?: (line: string) => number[], guess?: (n: number, length: number, text: string) => string): string | null;
