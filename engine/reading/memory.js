// What was read once and has not changed is not read again: the next push of a pull request, or the next run at home,
// pays only for what is new.
//
// An answer is kept under everything it was given: the prompt, the text, the shape asked for, the model and its effort,
// but not under the numbers of the lines: code that only moved is the same code (places.js).
// A reader who looked things up is only taken at their word again when every one of those lookups says the same today.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { written } from '../secrets/said.js';
import { moved, placed } from './places.js';

const KEPT_MS = 30 * 24 * 60 * 60_000; // what nobody needed for a month makes room
export const readingsOf = (root) => join(root, '.wrkr', 'readings');
const hash = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

export class Memory {
  /** @param dir the folder it is kept in; null keeps nothing */
  constructor(dir) { this.dir = dir; this.kept = 0; }

  /**
   * The answer to `text`, from last time or from ask().
   * @param text what the reader is given; @param under everything else the answer depends on; @param ask (run) => { json, ... }, with the lookups made through run
   * @param run (name, input) => what a lookup says, for a reader who may look things up
   */
  async answer(text, under, ask, run = null) {
    const { says, at } = placed(text), file = this.dir && join(this.dir, `${hash([says, under])}.json`), said = [];
    const last = file && read(file);
    const json = last && await holds(last.looked, run) ? moved(last.json, last.at, at) : null;
    if (json) {
      this.kept++;
      try { utimesSync(file, new Date(), new Date()); } catch { /* a read-only folder */ }
      return { json: last.ours ? written(json) : json, looked: last.looked.length };
    }
    const got = await ask(run && (async (name, input) => { const text = String(await run(name, input)); said.push([name, input, hash(text)]); return text; }));
    if (file && got?.json) try { mkdirSync(this.dir, { recursive: true }); writeFileSync(file, JSON.stringify({ json: got.json, at, looked: said, ...(got.ours ? { ours: true } : {}) })); } catch { /* a read-only folder */ }
    return got;
  }

  tidy(now = Date.now()) {
    try { for (const name of readdirSync(this.dir)) if (now - statSync(join(this.dir, name)).mtimeMs > KEPT_MS) unlinkSync(join(this.dir, name)); } catch { /* nothing kept yet */ }
  }
}

const read = (file) => { try { const v = JSON.parse(readFileSync(file, 'utf8')); return v?.json && Array.isArray(v.looked) && Array.isArray(v.at) ? v : null; } catch { return null; } };
async function holds(looked, run) {
  for (const [name, input, was] of looked) if (!run || hash(String(await run(name, input).catch(() => ''))) !== was) return false;
  return true;
}
