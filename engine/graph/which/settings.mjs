// The settings of a project say where a name leads. One of them that is not understood may send it elsewhere, so what hangs on it
// is not decided, and the entry is the place to look at: { path, line, what }.

/** The entry that goes by these words, one inside the other, in the text of a settings file. */
export function entry(path, text, words, what) {
  let at = 0;
  for (const w of words) { const is = new RegExp(`(?<![\\w-])["']?${w.replace(/[^\w]/g, '\\$&')}["']?\\s*[:={(]`, 'g'); is.lastIndex = at; const m = is.exec(text); if (!m) break; at = m.index; }
  return { path, line: at || words.length ? text.slice(0, at).split('\n').length : 0, what: what || `what ${words.at(-1)} does is not worked out here` };
}
/** Every text in a value of JSON or YAML, also those that are the name of an entry. */
export function texts(v) { return typeof v === 'string' ? [v] : v && typeof v === 'object' ? [...(Array.isArray(v) ? [] : Object.keys(v)), ...Object.values(v).flatMap(texts)] : []; }
/** The folders around a path, the nearest first; '' is the project itself. */
export function * above(path) { for (let d = path; d;) { d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : ''; yield d; } }
