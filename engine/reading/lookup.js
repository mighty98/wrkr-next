// What a reader may look up while deciding whether a suspect is real: any file, before or after the change, a search
// through the code, who uses something, and where what a line uses is defined. Read only; the answers come from git
// and from the code graph.
import { restore } from '../secrets/index.js';
import { Links, bare } from '../review/src/graph/links.js';
import { apart } from './parts.js';

const LINES = 160;   // of one file at a time
const HITS = 40;     // of one search
const WIDE = 220;    // characters of one line
const DEFINED = 6;   // things used on one line, shown with their first lines
const NAMESAKES = 12; // files that share a name and nothing more: the nearest are worth a look, a long list is not

const before = { type: 'boolean', description: 'true to look at the code as it was before this change; otherwise after it' };
const tool = (name, description, properties, required) => ({ name, description, input_schema: { type: 'object', additionalProperties: false, properties, required } });

export const LOOKUPS = [
  tool('read', `Lines of one file, numbered. At most ${LINES} at a time.`, { path: { type: 'string' }, from: { type: 'integer' }, to: { type: 'integer' }, before }, ['path', 'from', 'to']),
  tool('search', `The lines of the project that contain this exact text (case counts), with file and line: the first ${HITS}, and how many more there are.`, { text: { type: 'string' }, folder: { type: 'string', description: 'only below this folder or in this file' }, before }, ['text']),
  tool('who_uses', `Who calls or uses a function, method, class or constant, followed through imports and types, not by its name alone: one place for each function that does, the first ${HITS}, and how many more there are.`, { path: { type: 'string', description: 'the file it is defined in' }, name: { type: 'string' }, before }, ['path', 'name']),
  tool('field', 'Both ends of a field, a property or a key: where something is put under this name, and where it is taken out. Ask from a line that sets or reads it. What is certainly the same thing comes first; the rest only has the same name and may be something else.', { path: { type: 'string' }, line: { type: 'integer' }, name: { type: 'string' }, before }, ['path', 'line', 'name']),
  tool('defined_at', `Where the things used on a line are defined: the first ${DEFINED} with their first lines, any others by name and place.`, { path: { type: 'string' }, line: { type: 'integer' }, before }, ['path', 'line']),
];

const cut = (t) => (t.length > WIDE ? `${t.slice(0, WIDE)} ...` : t);
const numbered = (text, from) => text.split('\n').map((l, i) => `${String(from + i).padStart(5)} ${cut(l)}`).join('\n');
const clean = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.?\//, '');

/** Answer one lookup in words. A question that cannot be answered says why. */
export async function lookUp(repo, name, asked) {
  const input = restore(asked);   // a reader may look for a key by the word that stands for it
  const side = input.before ? 'base' : 'head', path = clean(input.path), when = input.before ? ' before the change' : '';
  if (name === 'search') {
    const text = String(input.text ?? '');
    if (text.trim().length < 2) return 'Give at least two characters to search for.';
    const { hits: all, broke } = await repo.find(text, clean(input.folder), side), shown = all.slice(0, HITS), early = broke ? `The search broke off (${broke}): there may be more than this. Search for longer text or in a folder.` : '';
    if (!all.length) return early ? `Nothing found so far. ${early}` : `"${text}" is nowhere${input.folder ? ` below ${input.folder}` : ''}${when}.`;
    return `${shown.map((h) => `${h.file}:${h.line} ${cut(h.text.trim())}`).join('\n')}${all.length > HITS ? `\n... and ${broke ? 'at least ' : ''}${all.length - HITS} more: search for longer text or in a folder` : ''}${early && `\n${early}`}`;
  }
  const src = repo.read(path, side);
  if (src == null) return `There is no file ${path}${when}.`;
  const count = src.split('\n').length;
  if (name === 'read') {
    const from = Math.max(1, Math.min(Number(input.from) || 1, count)), to = Math.min(count, Math.max(from, Number(input.to) || from), from + LINES - 1);
    return `${path}${when}, lines ${from} to ${to} of ${count}\n${numbered(repo.slice(path, from, to, side), from)}`;
  }
  if (!Links.reads(path)) return `Who uses what is not known for ${path}: search for the name instead.`;
  const links = await repo.links(side);
  // a file the graph does not have says nothing of what is in it, and what is missing is not nowhere
  const shut = (p) => (repo.change.out.has(p) ? 'there was not enough memory to open it' : links.graph.failed.find((x) => x.path === p)?.reason ?? null);
  const unread = (what) => { const why = shut(path); return why && `${path} is not in the code graph: ${why}. So ${what} is not known${when}: search for the name instead.`; };
  const partly = () => (repo.change.unseen ? `This may not be all, not every file was looked at (${repo.change.unseen}): search for the name to be sure.` : '');
  if (name === 'field') {
    const want = bare(String(input.name ?? ''));
    if (!want) return 'Give the name of a field.';
    const ends = await repo.change.field(side, want, { path, line: Number(input.line) }, { ms: 3000 }), text = (l) => { repo.warm(l.map((x) => x.path), side); return l.map((x) => `${x.path}:${x.line}${x.in ? ` in ${x.in}` : ''} ${cut((repo.slice(x.path, x.line, x.line, side) || '').trim())}`).join('\n'); };
    const told = (title, l) => {
      const sure = l.filter((x) => x.sure), rest = l.filter((x) => !x.sure).sort((a, b) => repo.isTest(a.path) - repo.isTest(b.path) || apart(path, a.path) - apart(path, b.path)), files = [...new Set(rest.map((x) => x.path))], near = files.slice(0, NAMESAKES).map((f) => { const all = rest.filter((x) => x.path === f); return `${text(all.slice(0, 1))}${all.length > 1 ? `   and in lines ${all.slice(1, 12).map((x) => x.line).join(', ')}${all.length > 12 ? ' ...' : ''}` : ''}`; });
      return [
        `${want} IS ${title}${when}${l.length ? '' : ': nowhere'}`,
        sure.length && `Certainly the same thing:\n${text(sure.slice(0, HITS))}${sure.length > HITS ? `\n... and ${sure.length - HITS} more` : ''}`,
        near.length && `The same name, may be another thing${files.length > near.length ? ` (in ${files.length} files; the nearest ${near.length})` : ''}:\n${near.join('\n')}`,
      ].filter(Boolean).join('\n');
    };
    const missed = ends.paths.filter(shut);
    return [told('SET', ends.set), told('READ', ends.read), missed.length && `NOT LOOKED AT: ${missed.slice(0, NAMESAKES).join(', ')}${missed.length > NAMESAKES ? ` and ${missed.length - NAMESAKES} more` : ''}. The name ${want} is in ${missed.length === 1 ? 'this file' : 'these files'} too, and ${missed.length === 1 ? 'it' : 'they'} could not be opened: read or search there.`].filter(Boolean).join('\n\n');
  }
  if (name === 'who_uses') {
    const want = bare(String(input.name ?? '')), defs = links.defs(path).filter((d) => bare(d.name) === want), none = unread(`what it defines and who uses ${want}`);
    if (none) return none;
    if (!defs.length) { const all = [...new Set(links.defs(path).map((d) => bare(d.name)))]; return `${path} defines nothing called ${want}${when}. It defines ${all.slice(0, HITS).join(', ') || 'nothing by name'}${all.length > HITS ? ` and ${all.length - HITS} more` : ''}.`; }
    const users = defs.flatMap((d) => links.users(d)), unknown = defs.flatMap((d) => links.unknown(d));
    const line = (u) => `${u.file}:${u.line}${u.caller ? ` in ${u.caller}` : ''}${u.via === 'likely' ? ' (likely)' : ''} ${cut((repo.slice(u.file, u.line, u.line, side) || '').trim())}`;
    repo.warm(users.slice(0, HITS).map((u) => u.file), side);
    return [
      users.length ? users.slice(0, HITS).map(line).join('\n') : partly() ? `No use of ${want}${when} was found.` : `Nothing uses ${want}${when}, as far as imports and types show.`,
      users.length > HITS ? `... and ${users.length - HITS} more` : '',
      unknown.length ? `${unknown.length} more call${unknown.length === 1 ? '' : 's'} to something called ${want} could not be followed: ${unknown.slice(0, 5).map((u) => `${u.from.path}:${u.line}`).join(', ')}` : '',
      partly(),
    ].filter(Boolean).join('\n');
  }
  if (name === 'defined_at') {
    const l = Number(input.line), found = links.used(path, [l, l]), none = unread(`what line ${l} uses`);
    if (none) return none;
    if (!found.length) return `Nothing on ${path}:${l}${when} is defined in this project, or it could not be followed.${partly() && ` ${partly()}`}`;
    repo.warm(found.slice(0, DEFINED).map((d) => d.path), side);
    const rest = found.slice(DEFINED);
    return found.slice(0, DEFINED).map((d) => `${d.path}:${d.start} ${d.name}\n${numbered(repo.slice(d.path, d.start, Math.min(d.end, d.start + 40), side), d.start)}${d.end > d.start + 40 ? '\n      ...' : ''}`).join('\n\n') + (rest.length ? `\n\n${rest.length} more: ${rest.map((d) => `${d.name} (${d.path}:${d.start})`).join(', ')}` : '');
  }
  return `There is no lookup called ${name}.`;
}
