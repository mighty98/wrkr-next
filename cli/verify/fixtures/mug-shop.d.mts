/** By name: what the commit says, and for each edit the file, what stood there and what stands there now. */
export const CHANGES: Record<"broken" | "same", [message: string, edits: [file: string, was: string, now: string][]]>;
export function makeMugShop(dir: string, change: "broken" | "same", options?: { readsSql?: boolean }): string;
