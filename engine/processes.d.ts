/** Stop a process and all it started, now. by: when it was started at the latest, for a number that was only written down. */
export function stopNow(pid: number, options?: { by?: number | null }): void;
/** Stop a process and all it started; resolves when they are gone. */
export function stopTree(pid: number): Promise<void>;
/** End a program we started and all that came of it: told before this returns. Gives the numbers of those that could not be ended. */
export function killTree(child: import('node:child_process').ChildProcess): Promise<number[]>;
export function treeOf(list: readonly { pid: number; up: number; since?: number }[], root: number): Set<number>;
