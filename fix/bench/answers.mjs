// A model that is answered over files, for measuring the fix agent without a paid call: every question is written to
// <dir>/<id>.md (its pictures beside it), and what stands in <dir>/<id>.json is the answer. A question nobody has
// answered yet fails its task, so a run leaves the open questions behind, and the next run, with the answers, goes on
// from there. The id is the finding, its place and the step, not the text: dates in a page differ from day to day.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class Answers {
  constructor(dir, name) { this.dir = join(dir, name); this.name = 'files'; this.open = 0; mkdirSync(this.dir, { recursive: true }); }

  id({ user, schema }) {
    for (const [is, step] of [['names', 'name'], ['picks', 'pick'], ['belongs', 'colour'], ['pairs', 'same'], ['answer', 'second'], ['lost', 'second']]) if (schema.required.includes(is)) return `${step}-${createHash('sha256').update(user).digest('hex').slice(0, 10)}`;
    const line = (re) => re.exec(user)?.[1] ?? '', step = schema.required.includes('difficulty') ? 'plan' : /Your previous edit/.test(user) ? 'again' : 'edit';
    return `${step}-${createHash('sha256').update([line(/^Finding: (\S+)/m), line(/^Written at (\S+)/m), step === 'again' ? line(/^Result: (edit rejected|[^:]*)/m) : ''].join('|')).digest('hex').slice(0, 10)}`;
  }

  async callMany(reqs) {
    return reqs.map((r) => {
      const id = this.id(r), at = join(this.dir, `${id}.json`), usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
      if (existsSync(at)) try { return { data: JSON.parse(readFileSync(at, 'utf8')), usage, model: r.model, provider: this.name }; } catch (e) { return { error: new Error(`${id}: the answer is not JSON: ${e.message}`) }; }
      this.open++;
      const pictures = (r.images ?? []).map((im, k) => { const f = `${id}-${k}.jpg`; writeFileSync(join(this.dir, f), Buffer.from(im.data, 'base64')); return f; });
      writeFileSync(join(this.dir, `${id}.md`), `${r.system}\n\n====\n\n${r.user}\n\n${pictures.length ? `The attached picture is ${pictures.join(', ')} in this folder.\n\n` : ''}Answer with one JSON object of this schema, every required field, in ${id}.json:\n${JSON.stringify(r.schema)}\n`);
      return { error: new Error(`nobody answered ${id} yet`) };
    });
  }
}
