// The names a line of a settings file goes by: the setting itself, and the one of the surroundings that is put in there.

/** `mail:\n  key: ${MAIL_KEY:none}` on its second line is mail.key and MAIL_KEY; `KEY=value` is KEY. */
export function settingsOn(path, source, line) {
  const rows = source.replace(/\r\n/g, '\n').split('\n'), row = rows[line - 1] ?? '', out = [];
  if (/\.ya?ml$/i.test(path)) {
    const key = (r) => /^(\s*)(?:- )?["']?([\w.-]+)["']?\s*:/.exec(r), m = key(row);
    if (!m) return [];
    const names = [m[2]];
    for (let i = line - 2, deep = m[1].length; i >= 0 && deep > 0; i--) { const u = key(rows[i]); if (u && u[1].length < deep) { names.unshift(u[2]); deep = u[1].length; } }
    out.push(names.join('.'));
  } else if (/(^|\/)\.env[^/]*$|\.(env|properties|ini|conf|cfg)$/i.test(path)) { const m = /^\s*(?:export\s+)?([\w.-]+)\s*[=:]/.exec(row); if (m) out.push(m[1]); } else return [];
  for (const m of row.matchAll(/\$\{([\w.-]+)/g)) out.push(m[1]);
  return out;
}
