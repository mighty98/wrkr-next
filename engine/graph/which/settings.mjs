// The settings of a project say where a name leads. One of them that is not understood may send it elsewhere, so what hangs on it
// is not decided, and the entry is the place to look at: { path, line, what }.
import { posix } from 'node:path';

/** The entry that goes by these words, one inside the other, in the text of a settings file. */
export function entry(path, text, words, what) {
  let at = 0;
  for (const w of words) { const is = new RegExp(`(?<![\\w-])["']?${w.replace(/[^\w]/g, '\\$&')}["']?\\s*[:={(]`, 'g'); is.lastIndex = at; const m = is.exec(text); if (!m) break; at = m.index; }
  return { path, line: at || words.length ? text.slice(0, at).split('\n').length : 0, what: what || `what ${words.at(-1)} does is not worked out here` };
}
/** JSON with comments and commas at the end, as plain JSON; text inside strings ("@/*") is left alone. */
const plain = (t) => t.replace(/^\uFEFF/, '').replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, s) => s || '').replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (m, s, end) => s || end);
/** The object that a settings file holds; null when it cannot be read as one. */
export function object(text) { try { const v = JSON.parse(plain(text)); return v && typeof v === 'object' ? v : null; } catch { return null; } }
/** Every text in a value of JSON or YAML, also those that are the name of an entry. */
export function texts(v, keys = () => true) { return typeof v === 'string' ? [v] : v && typeof v === 'object' ? [...(Array.isArray(v) ? [] : Object.keys(v).filter(keys)), ...Object.values(v).flatMap((x) => texts(x, keys))] : []; }
/** The folders around a path, the nearest first; '.' is the project itself. */
export function * above(path) { for (let d = path; d !== '.';) yield d = posix.dirname(d); }
/** Is a path in a folder, or the folder itself? */
export const under = (dir, path) => dir === '.' || path === dir || path.startsWith(`${dir}/`);
