// What a reader may look up while deciding whether a suspect is real: any file, before or after the change, a search
// through the code, who uses something, and where what a line uses is defined. Read only; the answers come from git
// and from the code graph.
import { restore } from '../secrets/index.js';
import { Links, bare } from '../review/src/graph/links.js';
import { apart } from './parts.js';
import { all, ours, own, together } from '../secrets/said.js';

const LINES = 160;   // of one file at a time
const HITS = 40;     // of one search
const WIDE = 220;    // characters of one line
const DEFINED = 6;   // things used on one line, shown with their first lines
const NAMESAKES = 12; // files that share a name and nothing more: the nearest are worth a look, a long list is not

const before = { type: 'boolean', description: 'true to look at the code as it was before this change; otherwise after it' };
const tool = (name, description, properties, required) => ({ name, description, input_schema: { type: 'object', additionalProperties: false, properties, required } });

export const LOOKUPS = all([
  tool('read', `Lines of one file, numbered. At most ${LINES} at a time.`, { path: { type: 'string' }, from: { type: 'integer' }, to: { type: 'integer' }, before }, ['path', 'from', 'to']),
  tool('search', `The lines of the project that contain this exact text (case counts), with file and line: the first ${HITS}, and how many more there are.`, { text: { type: 'string' }, folder: { type: 'string', description: 'only below this folder or in this file' }, before }, ['text']),
  tool('who_uses', `Who calls or uses a function, method, class or constant, followed through imports and types, not by its name alone: one place for each function that does, the first ${HITS}, and how many more there are.`, { path: { type: 'string', description: 'the file it is defined in' }, name: { type: 'string' }, before }, ['path', 'name']),
  tool('field', 'Both ends of a field, a property or a key: where something is put under this name, and where it is taken out. Ask from a line that sets or reads it. What is certainly the same thing comes first; the rest only has the same name and may be something else.', { path: { type: 'string' }, line: { type: 'integer' }, name: { type: 'string' }, before }, ['path', 'line', 'name']),
  tool('defined_at', `Where the things used on a line are defined: the first ${DEFINED} with their first lines, any others by name and place.`, { path: { type: 'string' }, line: { type: 'integer' }, before }, ['path', 'line']),
]);

const cut = (t) => (t.length > WIDE ? `${t.slice(0, WIDE)} ...` : t);
const numbered = (text, from) => text.split('\n').map((l, i) => `${String(from + i).padStart(5)} ${cut(l)}`).join('\n');
const clean = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.?\//, '');

/** Answer one lookup in words. A question that cannot be answered says why. */
export async function lookUp(repo, name, asked) {
  const input = restore(asked);   // a reader may look for a key by the word that stands for it
  const side = input.before ? 'base' : 'head', path = clean(input.path), when = input.before ? own(' before the change') : '';
  if (name === 'search') {
    const text = String(input.text ?? '');
    if (text.trim().length < 2) return ours('Give at least two characters to search for.');
    const { hits, broke } = await repo.find(text, clean(input.folder), side), shown = hits.slice(0, HITS), early = broke ? ours`The search broke off (${broke}): there may be more than this. Search for longer text or in a folder.` : '';
    if (!hits.length) return early ? ours`Nothing found so far. ${early}` : ours`"${text}" is nowhere${input.folder ? ours` below ${input.folder}` : ''}${when}.`;
    return ours`${shown.map((h) => ours`${h.file}:${own(h.line)} ${cut(h.text.trim())}`).join('\n')}${hits.length > HITS ? ours`\n... and ${broke ? own('at least ') : ''}${own(hits.length - HITS)} more: search for longer text or in a folder` : ''}${early && ours`\n${early}`}`;
  }
  const src = repo.read(path, side);
  if (src == null) return ours`There is no file ${path}${when}.`;
  const count = src.split('\n').length;
  if (name === 'read') {
    const from = Math.max(1, Math.min(Number(input.from) || 1, count)), to = Math.min(count, Math.max(from, Number(input.to) || from), from + LINES - 1);
    return ours`${path}${when}, lines ${own(from)} to ${own(to)} of ${own(count)}\n${numbered(repo.slice(path, from, to, side), from)}`;
  }
  if (!Links.reads(path)) return ours`Who uses what is not known for ${path}: search for the name instead.`;
  const links = await repo.links(side);
  if (name === 'field') {
    const want = bare(String(input.name ?? ''));
    if (!want) return ours('Give the name of a field.');
    const ends = await repo.change.field(side, want, { path, line: Number(input.line) }, { ms: 3000 }), text = (l) => { repo.warm(l.map((x) => x.path), side); return l.map((x) => ours`${x.path}:${own(x.line)}${x.in ? ours` in ${x.in}` : ''} ${cut((repo.slice(x.path, x.line, x.line, side) || '').trim())}`).join('\n'); };
    const told = (title, l) => {
      const sure = l.filter((x) => x.sure), rest = l.filter((x) => !x.sure).sort((a, b) => repo.isTest(a.path) - repo.isTest(b.path) || apart(path, a.path) - apart(path, b.path)), files = [...new Set(rest.map((x) => x.path))], near = files.slice(0, NAMESAKES).map((f) => { const all = rest.filter((x) => x.path === f); return ours`${text(all.slice(0, 1))}${all.length > 1 ? ours`   and in lines ${all.slice(1, 12).map((x) => x.line).join(', ')}${all.length > 12 ? ' ...' : ''}` : ''}`; });
      return [
        ours`${want} IS ${title}${when}${l.length ? '' : own(': nowhere')}`,
        sure.length && ours`Certainly the same thing:\n${text(sure.slice(0, HITS))}${sure.length > HITS ? ours`\n... and ${own(sure.length - HITS)} more` : ''}`,
        near.length && ours`The same name, may be another thing${files.length > near.length ? ours` (in ${own(files.length)} files; the nearest ${own(near.length)})` : ''}:\n${near.join('\n')}`,
      ].filter(Boolean).join('\n');
    };
    return ours`${told(own('SET'), ends.set)}\n\n${told(own('READ'), ends.read)}`;
  }
  if (name === 'who_uses') {
    const want = bare(String(input.name ?? '')), defs = links.defs(path).filter((d) => bare(d.name) === want);
    if (!defs.length) { const all = [...new Set(links.defs(path).map((d) => bare(d.name)))]; return ours`${path} defines nothing called ${want}${when}. It defines ${all.slice(0, HITS).join(', ') || own('nothing by name')}${all.length > HITS ? ours` and ${own(all.length - HITS)} more` : ''}.`; }
    const users = defs.flatMap((d) => links.users(d)), unknown = defs.flatMap((d) => links.unknown(d));
    const line = (u) => ours`${u.file}:${own(u.line)}${u.caller ? ours` in ${u.caller}` : ''}${u.via === 'likely' ? own(' (likely)') : ''} ${cut((repo.slice(u.file, u.line, u.line, side) || '').trim())}`;
    repo.warm(users.slice(0, HITS).map((u) => u.file), side);
    return [
      users.length ? users.slice(0, HITS).map(line).join('\n') : ours`Nothing uses ${want}${when}, as far as imports and types show.`,
      users.length > HITS ? ours`... and ${own(users.length - HITS)} more` : '',
      unknown.length ? ours`${own(unknown.length)} more call${unknown.length === 1 ? '' : own('s')} to something called ${want} could not be followed: ${together(unknown.slice(0, 5).map((u) => ours`${u.from.path}:${own(u.line)}`), ', ')}` : '',
    ].filter(Boolean).join('\n');
  }
  if (name === 'defined_at') {
    const l = Number(input.line), found = links.used(path, [l, l]);
    if (!found.length) return ours`Nothing on ${path}:${own(l)}${when} is defined in this project, or it could not be followed.`;
    repo.warm(found.slice(0, DEFINED).map((d) => d.path), side);
    const rest = found.slice(DEFINED);
    return found.slice(0, DEFINED).map((d) => ours`${d.path}:${own(d.start)} ${d.name}\n${numbered(repo.slice(d.path, d.start, Math.min(d.end, d.start + 40), side), d.start)}${d.end > d.start + 40 ? '\n      ...' : ''}`).join('\n\n') + (rest.length ? ours`\n\n${own(rest.length)} more: ${together(rest.map((d) => ours`${d.name} (${d.path}:${own(d.start)})`), ', ')}` : '');
  }
  return ours`There is no lookup called ${name}.`;
}
