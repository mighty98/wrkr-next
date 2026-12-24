// One way as a text for a reader: where it begins, on which page and under which words, and the code it runs, the nearest
// first. What does not fit is named, so that whoever reads can ask for it.

const ROOM = 260;    // lines of code in one text
const AROUND = 4;    // lines around an element: its label stands beside it

const said = (w) => w.says || w.on.address || w.on.key || w.on.command || w.on.code || '';
/** What a way is, in one line, by the words of the page. */
export function nameOf(w) {
  const { on } = w, words = said(w) ? ` "${String(said(w)).slice(0, 120)}"` : '';
  const row = w.row ? `, for the entry ${JSON.stringify(Object.fromEntries(Object.entries(w.row.fields).filter(([, v]) => typeof v !== 'string' || v.length < 160))).slice(0, 500)}` : '';
  if (w.kind === 'page') return on.address ? `The page ${on.address}` : w.says ? `The page "${w.says}"` : 'What is there as soon as the product is opened';
  if (w.kind === 'address') return `The address ${on.address} of the server`;
  if (w.kind === 'command') return `The command ${on.command}`;
  if (w.kind === 'key') return `The key ${on.key || (on.keys || []).join(', ') || ''}, ${on.events?.join(' or ') || 'pressed'}, anywhere on the page`;
  return `${on.tag ? `<${on.tag}>` : on.code}${words}${on.key ? `, the key ${on.key}` : ''}${on.events ? `, on ${on.events.join(', ')}` : ''}${row}`;
}

/**
 * @param all the ways, for the pages it stands on and the addresses it asks
 * @param linesOf (path) => the lines of a file
 * @param more [{ path, line, endLine, name }] asked for by the reader
 * @returns { text, left: [{ name, path, line, endLine }] what did not fit, shown: [{ path, line, endLine }] }
 */
export function textOf(w, all, linesOf, more = []) {
  const by = new Map(all.map((x) => [x.id, x])), out = [], shown = [], left = [];
  let room = ROOM + more.reduce((n, x) => n + x.endLine - x.line + 1, 0);
  const put = (path, from, to, why, must = false, name = null) => {
    const lines = linesOf(path), a = Math.max(1, from), b = Math.min(to, lines.length);
    if (b < a || shown.some((x) => x.path === path && x.line <= a && b <= x.endLine)) return;
    if (b - a + 1 > room && !must) { if (name) left.push({ name, path, line: a, endLine: b }); return; }
    const end = Math.min(b, a + Math.max(room, 1) - 1);
    room -= end - a + 1; shown.push({ path, line: a, endLine: end });
    out.push(`-- ${path}, lines ${a} to ${end}${end < b ? ` of ${a} to ${b}` : ''}: ${why}\n${lines.slice(a - 1, end).map((l, i) => `${String(a + i).padStart(5)} ${l.length > 300 ? `${l.slice(0, 300)} ...` : l}`).join('\n')}`);
  };
  const page = (w.pages || []).map((id) => by.get(id)).filter(Boolean), isPage = w.kind === 'page';
  if (!isPage || !w.code.length) put(w.path, w.line - (w.kind === 'act' || w.kind === 'link' ? AROUND : 0), w.endLine + (w.kind === 'act' ? AROUND : 0), 'where it begins', true);
  for (const p of w.parts) put(p.path, p.line - 2, p.line + 3, `a field of it${p.says ? `, "${p.says}"` : ''}`);
  if (w.row) put(w.row.path, w.row.line, w.row.endLine, 'the entry it is for', true);
  for (const x of more) put(x.path, x.line, x.endLine, `${x.name}, asked for`, true);
  const code = w.code.filter((c) => !c.top || isPage), asked = w.asks.map((id) => by.get(id)).filter(Boolean);
  for (const c of code.filter((x) => x.far < 2)) put(c.path, c.line, c.endLine, c.name || 'what it runs', false, c.name);
  for (const a of asked) for (const c of a.code.slice(0, 1)) put(c.path, c.line, c.endLine, `answers ${a.on.address}`, false, c.name);
  for (const c of code.filter((x) => x.far >= 2)) put(c.path, c.line, c.endLine, c.name || 'run by it', false, c.name);
  for (const a of asked) for (const c of a.code.slice(1)) put(c.path, c.line, c.endLine, `${c.name}, run by ${a.on.address}`, false, c.name);
  for (const r of w.reads) if (r.endLine - r.line < 60) put(r.path, r.line, r.endLine, `${r.name}, read by it`, false, r.name); else left.push(r);
  const head = [`THE THING: ${nameOf(w)}`, page.length && `IT STANDS ON: ${page.slice(0, 4).map((p) => nameOf(p)).join('; ')}${page.length > 4 ? ` and ${page.length - 4} more` : ''}`, w.heads.length && `UNDER THE WORDS: ${w.heads.map((h) => `"${h}"`).join(', ')}`, w.to !== undefined && `IT LEADS TO: ${w.to}`].filter(Boolean);
  return { text: `${head.join('\n')}\n\nITS CODE\n\n${out.join('\n\n')}${left.length ? `\n\nNOT SHOWN, ask by name: ${[...new Set(left.map((x) => x.name))].slice(0, 40).join(', ')}` : ''}\n`, left, shown };
}
