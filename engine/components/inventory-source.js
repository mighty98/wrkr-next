// Components declared in an app's source files, and their inputs: props,
// record fields read (record.x, record?.x) and data-bound attributes
// (source="x", react-admin's field binding). Text only, no parser: a
// declaration is a capitalised function or const in a file with markup.
//
// files: Map(relative path -> text) (a checkout, or a source map's sourcesContent).
const MARKUP_FILE = /\.(jsx|tsx|vue|svelte)$/;
const DECL = /^(?:export\s+(?:default\s+)?)?(?:const|let)\s+([A-Z]\w*)\s*(?::[^=\n]+)?=\s*(?:\(|async\s*\(|\w+\s*=>|(?:React\.)?(?:memo|forwardRef)\s*\()|^(?:export\s+(?:default\s+)?)?function\s+([A-Z]\w*)\s*[(<]/gm;

export function sourceInventory(files) {
  const out = [];
  for (const [file, text] of files) {
    if (!MARKUP_FILE.test(file)) continue;
    if (/\.(vue|svelte)$/.test(file)) {
      // One component per file.
      const name = file.split('/').pop().replace(/\.\w+$/, '');
      out.push({ key: `${file}#${name}`, file, name, line: 1, inputs: inputsOf(text) });
      continue;
    }
    const decls = [...text.matchAll(DECL)].map((m) => ({ name: m[1] ?? m[2], at: m.index }));
    decls.forEach((d, i) => {
      const body = text.slice(d.at, decls[i + 1]?.at ?? text.length);
      // A component returns markup.
      if (!/<[A-Za-z][\w.]*[\s/>]/.test(body)) return;
      out.push({ key: `${file}#${d.name}`, file, name: d.name, line: text.slice(0, d.at).split('\n').length, inputs: inputsOf(body) });
    });
  }
  return out;
}

function inputsOf(body) {
  const set = new Set();
  for (const m of body.matchAll(/\brecord\??\.\s*(\w+)/g)) set.add(`record.${m[1]}`);
  for (const m of body.matchAll(/\bsource=["'{]\s*["']?([\w.]+)/g)) set.add(`source ${m[1]}`);
  for (const m of body.matchAll(/\bprops\.(\w+)/g)) set.add(`prop ${m[1]}`);
  const destr = /(?:=\s*\(|function\s+\w+\s*\()\s*\{([^}]*)\}/.exec(body);
  for (const p of destr?.[1].split(',') ?? []) { const n = p.trim().split(/[\s:=]/)[0]; if (/^\w+$/.test(n)) set.add(`prop ${n}`); }
  return [...set].sort();
}
