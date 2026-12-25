// A model that is answered over files, for measuring the fix agent without a paid call: every question is written to
// <dir>/<id>.md (its pictures beside it), and what stands in <dir>/<id>.json is the answer. A question nobody has
// answered yet fails its task, so a run leaves the open questions behind (an .md without its .json), and the next run, with the answers, goes on
// from there. An answer belongs to the question that was asked and to no other: the id is made of everything the reader is shown. When
// a word of it or a picture changes, it is another question, and nobody has answered it. (So an app that shows today's date asks what
// shows the date anew on another day.)
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class Answers {
  constructor(dir, name) { this.dir = join(dir, name); this.name = 'files'; this.open = 0; this.asked = new Set(); mkdirSync(this.dir, { recursive: true }); }

  /** Answers that are there and that no question of this run asked for: what they were given to is asked otherwise now, or not at all. */
  unasked() { return readdirSync(this.dir).filter((f) => f.endsWith('.json') && !this.asked.has(f.slice(0, -5))).map((f) => f.slice(0, -5)); }

  /** The step it belongs to, to be found by whoever answers, and all of what the reader is shown: every word, the form of the answer, the pictures. */
  id({ system = '', user, schema, images }) {
    const has = (k) => schema.required.includes(k), step = [['apart', 'colours'], ['names', 'name'], ['picks', 'pick'], ['belongs', 'colour'], ['tells', 'sign'], ['pairs', 'same'], ['answer', 'second'], ['lost', 'second'], ['difficulty', 'plan']].find(([k]) => has(k))?.[1] ?? (/Your previous edit/.test(user) ? 'again' : 'edit');
    return `${step}-${createHash('sha256').update(JSON.stringify([system, user, schema, (images ?? []).map((im) => im.data)])).digest('hex').slice(0, 10)}`;
  }

  async callMany(reqs) {
    return reqs.map((r) => {
      const id = this.id(r);
      this.asked.add(id);
      const at = join(this.dir, `${id}.json`), usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
      // (Written for an answered one too, to be read beside its answer.)
      const pictures = (r.images ?? []).map((im, k) => { const f = `${id}-${k}.jpg`; writeFileSync(join(this.dir, f), Buffer.from(im.data, 'base64')); return f; });
      writeFileSync(join(this.dir, `${id}.md`), `${r.system}\n\n====\n\n${r.user}\n\n${pictures.length ? `The attached picture is ${pictures.join(', ')} in this folder.\n\n` : ''}Answer with one JSON object of this schema, every required field, in ${id}.json:\n${JSON.stringify(r.schema)}\n`);
      if (existsSync(at)) try { return { data: JSON.parse(readFileSync(at, 'utf8')), usage, model: r.model, provider: this.name }; } catch (e) { return { error: new Error(`${id}: the answer is not JSON: ${e.message}`) }; }
      this.open++;
      return { error: new Error(`nobody answered ${id} yet`) };
    });
  }
}

/** Says which projects of a round fell over or were not run; how many. rows: those of real.json, or the folder it is in. */
export function fell(rows, only = []) {
  const at = typeof rows === 'string' && join(rows, 'real.json'), l = (at ? existsSync(at) ? JSON.parse(readFileSync(at, 'utf8')) : [] : rows).filter((r) => r.error && (!only.length || only.includes(r.name)));
  for (const r of l) console.error(`FELL OVER: ${r.name}: ${r.error.split('\n')[0].slice(0, 200)}`);
  return l.length;
}
