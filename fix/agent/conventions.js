// How this repository already does things, read once per run: its component
// library, its i18n function and where its texts are kept, how it writes aria-label, its
// colour tokens, a visually-hidden class. Deterministic (sorted, bounded), so
// the text is byte-identical run to run and stays in the prompt cache.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { told } from './taken.js';
import { textPlaces, textsOf } from './texts.js';

const LIBS = ['@mui/material', '@material-ui/core', 'react-admin', 'antd', '@chakra-ui/react', '@mantine/core', 'react-bootstrap', 'bootstrap', 'vuetify', 'element-plus', 'quasar', '@angular/material', 'primeng', 'primevue', 'svelte-material-ui', 'flowbite', '@headlessui/react', '@radix-ui/react-dialog', 'tailwindcss', 'styled-components', '@emotion/react', '@fortawesome/fontawesome-svg-core', 'react-icons', 'lucide-react'];

// The forms a text is put through a function in, and the packages that bring each. A form alone says nothing: `t('...')` can be anything.
// It is one of texts when the project keeps texts under the names it is given, or has such a package; and which library it
// is, the import says (taken.js), or the package.
const FORMS = [
  { fn: 't', name: 't', re: /(?<![\w.$])t\(\s*['"`][\w.:-]+['"`]/g, dep: /i18next/ },
  { fn: '$t', name: '$t', re: /\$t\(\s*['"`][\w.:-]+['"`]/g, dep: /vue-i18n|svelte(kit)?-i18n/ },
  { fn: '$_', name: '$_', re: /\$_\(\s*['"`][\w.:-]+['"`]/g, dep: /svelte-i18n/ },
  { fn: '| translate', name: null, re: /['"][\w.:-]+['"]\s*\|\s*translate/g, dep: /@ngx-translate/ },
  { fn: '$localize / i18n attribute', name: null, re: /\$localize`|\si18n(-[\w-]+)?=/g, dep: /@angular\/localize/ },
  { fn: 'intl.formatMessage / <FormattedMessage>', name: 'FormattedMessage', re: /formatMessage\(|<FormattedMessage\b/g, dep: /react-intl/ },
  { fn: 't`…` / <Trans>', name: 'Trans', re: /\bt`|<Trans\b/g, dep: /@lingui/ },
];

/** taken: where files have their names from (taken.js Taken). */
export async function conventions(root, ctx, taken = null) {
  const pkg = existsSync(join(root, 'package.json')) ? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) : {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const libraries = LIBS.filter((l) => deps[l]);
  const files = ctx.index.files;
  const all = files.map((f) => f.text).join('\n') + ctx.index.scriptStyles.map((f) => f.text).join('\n');

  let i18n = null;
  for (const c of FORMS.map((c) => ({ ...c, uses: (all.match(c.re) ?? []).length })).filter((c) => c.uses).sort((a, b) => b.uses - a.uses)) {
    const packages = Object.keys(deps).filter((d) => c.dep.test(d)), call = new RegExp(c.re), sets = await textsOf(root, files.map((f) => f.text), call);
    if (!packages.length && !sets.length) continue;
    const at = files.find((f) => f.text.search(c.re) >= 0)?.rel, how = taken && c.name && at ? taken.how(c.name, `${dirname(at)}/another${extname(at)}`) : null, by = how?.ways.length ? taken.library(c.name, at) : [];
    i18n = { library: (by.length ? by : packages).join(', ') || null, fn: c.fn, name: c.name, uses: c.uses, how, examples: [], call, sets };
    for (const f of files) for (const line of f.text.split('\n')) {
      if (i18n.examples.length >= 4) break;
      c.re.lastIndex = 0;
      if (c.re.test(line) && line.trim().length < 160) i18n.examples.push(`${f.rel}: ${line.trim()}`);
    }
    break;
  }

  const ariaLabels = [];
  for (const f of files) for (const m of f.text.matchAll(/<[\w.-]+[^<>]*?\saria-label=(?:"[^"]*"|\{[^}]*\})[^<>]*?\/?>/g)) {
    if (ariaLabels.length >= 5) break;
    if (m[0].length < 180) ariaLabels.push(`${f.rel}: ${m[0].replace(/\s+/g, ' ')}`);
  }

  const named = [...ctx.tokens().entries()].sort(([a], [b]) => a.localeCompare(b)), tokens = named.slice(0, 40).map(([name, list]) => `${name}: ${list[0].original} (${[...new Set(list.map((x) => x.rel))].join(', ')})`);
  if (named.length > 40) tokens.push(`and ${named.length - 40} more`);
  const srOnly = /\.(sr-only|visually-hidden|visuallyhidden|screen-reader-text|a11y-hidden)\b/.exec(ctx.sheets.map((s) => s.text ?? '').join('\n') + all)?.[1] ?? (libraries.includes('@mui/material') ? 'MUI visuallyHidden' : null);

  return { libraries, i18n, ariaLabels, tokens, srOnly, frameworks: [...new Set(files.map((f) => f.kind))].sort() };
}

export function conventionsText(c) {
  const L = [];
  L.push(`Frameworks (file kinds): ${c.frameworks.join(', ') || 'unknown'}`);
  L.push(`Component and style libraries: ${c.libraries.join(', ') || 'none detected'}`);
  if (c.i18n) {
    L.push(`i18n: function ${c.i18n.fn}, ${c.i18n.uses} uses${c.i18n.library ? ` (${c.i18n.library})` : ''}. Every new user-facing string (aria-label, alt, label text) must go through it.`);
    if (c.i18n.how?.files) L.push(`  ${told(c.i18n.name, c.i18n.how, '')}`);
    for (const e of c.i18n.examples) L.push(`  e.g. ${e}`);
    L.push(c.i18n.sets.length ? `  texts under the names it is given stand in (how many of them): ${textPlaces(c.i18n.sets).join('; ')}. A new key goes into every language that is kept up.` : '  where its texts are kept was not found');
  } else L.push('i18n: none detected; new strings are literal, in the language of the page.');
  if (c.ariaLabels.length) { L.push('How this repo writes aria-label:'); for (const a of c.ariaLabels) L.push(`  ${a}`); }
  if (c.tokens.length) L.push(`Colour tokens, and the files that give them a value (one holds only where that file does): ${c.tokens.join('; ')}`);
  L.push(`Visually-hidden helper: ${c.srOnly ?? 'none detected'}`);
  return L.join('\n');
}
