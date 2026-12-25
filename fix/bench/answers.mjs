// A model that is answered over files, for measuring the fix agent without a paid call: every question is written to
// <dir>/<id>.md (its pictures beside it), and what stands in <dir>/<id>.json is the answer. A question nobody has
// answered yet fails its task, so a run leaves the open questions behind (an .md without its .json), and the next run, with the answers, goes on
// from there. The id is the finding, its place and the step, not the text: dates in a page differ from day to day. (Where it has to be
// the text, the day of the run is taken out of it: an app that shows today's date asked everything anew the next morning.)
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class Answers {
  constructor(dir, name) { this.dir = join(dir, name); this.name = 'files'; this.open = 0; this.asked = new Set(); mkdirSync(this.dir, { recursive: true }); }

  /** Answers that are there and that no question of this run asked for: what they were given to is asked in other words now, or not at all. */
  unasked() { return readdirSync(this.dir).filter((f) => f.endsWith('.json') && !this.asked.has(f.slice(0, -5))).map((f) => f.slice(0, -5)); }

  id({ user, schema }) {
    for (const [is, step] of [['apart', 'colours'], ['names', 'name'], ['picks', 'pick'], ['belongs', 'colour'], ['tells', 'sign'], ['pairs', 'same'], ['answer', 'second'], ['lost', 'second']]) if (schema.required.includes(is)) return `${step}-${createHash('sha256').update(user.replaceAll(new Date().toDateString(), 'today')).digest('hex').slice(0, 10)}`;
    const line = (re) => re.exec(user)?.[1] ?? '', step = schema.required.includes('difficulty') ? 'plan' : /Your previous edit/.test(user) ? 'again' : 'edit';
    return `${step}-${createHash('sha256').update([line(/^Finding: (\S+)/m), line(/^Written at (\S+)/m), step === 'again' ? line(/^Result: (edit rejected|[^:]*)/m) : /^Your answer before was:/m.test(user) ? 'once more' : ''].join('|')).digest('hex').slice(0, 10)}`;
  }

  async callMany(reqs) {
    return reqs.map((r) => {
      const id = this.id(r);
      this.asked.add(id);
      const at = join(this.dir, `${id}.json`), usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
      // (Written for an answered one too: whether an old answer still belongs to what is asked now, its text and its pictures, can be looked at.)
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
