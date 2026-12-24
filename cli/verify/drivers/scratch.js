// Folders for what is built on the way, gone when the program ends.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made = [];
process.on('exit', () => { for (const at of made) try { rmSync(at, { recursive: true, force: true }); } catch { /* best effort */ } });
export const scratch = (name) => { const at = mkdtempSync(join(tmpdir(), `wrkr-${name}-`)); made.push(at); return at; };
