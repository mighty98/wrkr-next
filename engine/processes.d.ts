/** Stop a process and all it started, now. by: when it was started at the latest, for a number that was only written down. */
export function stopNow(pid: number, options?: { by?: number | null }): void;
/** Stop a process and all it started; resolves when they are gone. */
export function stopTree(pid: number): Promise<void>;
/** End a program we started and all that came of it: told before this returns. Gives the numbers of those that could not be ended. */
export function killTree(child: import('node:child_process').ChildProcess): Promise<number[]>;
export function treeOf(list: readonly { pid: number; up: number; since?: number }[], root: number): Set<number>;
type Program = { pid: number; up: number; group?: number; since?: number };
/** Stop all that was started here and still runs, now. */
export function stopStarted(): void;
/** A program we started and all that came of it, also what was seen of it before (`had`). */
export function familyOf(child: import('node:child_process').ChildProcess, had?: Set<number>): Program[];
/** How long a program has to end by itself what it is doing. */
export const GRACE_MS: number;
/** Tell a program we started and all that came of it to end. Gives who they were. */
export function tellAll(child: import('node:child_process').ChildProcess, how: NodeJS.Signals, had?: Set<number>): Program[];
/** End a program we started: asked first, and ended when it does not. Gives the numbers of those that could not be ended. */
export function end(child: import('node:child_process').ChildProcess): Promise<number[]>;
/** That a program could not be ended, in words. */
export function stillThere(child: import('node:child_process').ChildProcess, left: readonly number[]): string;
/** The ports of this machine somebody listens on now. */
export function listening(): Set<number>;
