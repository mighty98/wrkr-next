// The checker's current keyword rules as classifiers over gold inputs, so the
// decision model is compared with exactly what it would replace.
//   node engine/decide/baselines.js  -> engine/decide/results/baselines.json
//
// The lists and patterns are read from engine/dom-checks.js at run time (not
// copied), and the language rule is render-checks' franc comparison. Each rule
// gives `fail` (the checker reports a failure) and `flag` (fail or review).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { francAll } from 'franc-min';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'dom-checks.js'), 'utf8');
const literal = (re) => { const m = src.match(re); if (!m) throw new Error(`dom-checks.js changed: ${re}`); return (0, eval)(m[1]); };
const GENERIC = new Set(literal(/const GENERIC = new Set\((\[[^\]]*\])\)/));
const GENERIC_TITLES = new Set(literal(/const GENERIC_TITLES = new Set\((\[[^\]]*\])\)/));
const SENSORY = literal(/const SENSORY = (\/.*\/i);/);
const ALT_FILE = [literal(/if \((\/\\\.\(png[^/]*\/)\.test\(alt\)/), literal(/\|\| (\/\^\(img\|dsc[^/]*\/)\.test\(alt\)/)];
const ALT_GENERIC = new Set(literal(/else if \((\[[^\]]*\])\.includes\(alt\)\)/));
const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// render-checks.js languageOfParts: same comparison and cut-offs.
const ISO = { en: 'eng', fr: 'fra', de: 'deu', es: 'spa', it: 'ita', pt: 'por', nl: 'nld', sv: 'swe', da: 'dan', nb: 'nob', no: 'nob', fi: 'fin', pl: 'pol', cs: 'ces', ru: 'rus', uk: 'ukr', tr: 'tur', ar: 'arb', hi: 'hin', ja: 'jpn', zh: 'cmn', ko: 'kor' };
const mismatch = (text, lang) => {
  if (!lang || !ISO[lang]) return false;
  const ranked = francAll(text, { minLength: 10 });
  const [best] = ranked[0];
  if (best === 'und' || best === ISO[lang] || (ranked[1] && ranked[1][1] > 0.9)) return false;
  const declared = ranked.find(([l]) => l === ISO[lang])?.[1] ?? 0;
  return declared <= 0.75;
};

// item -> { fail, flag } or null when the checker has no rule for the question.
export function baseline(item) {
  const f = item.fields;
  switch (item.type) {
    case 'link-descriptive':
    case 'link-in-context-descriptive': {
      const generic = GENERIC.has(norm(f.link)) && !f.description;
      const words = norm(f.context).replace(norm(f.link), '').split(' ').filter((w) => /[a-z0-9]/i.test(w)).length;
      return { fail: generic && !words, flag: generic };
    }
    case 'page-title-descriptive': { const g = GENERIC_TITLES.has(norm(f.title)); return { fail: g, flag: g }; }
    case 'image-name-descriptive': {
      const alt = norm(f.name);
      const file = ALT_FILE.some((re) => re.test(alt));
      return { fail: file, flag: file || ALT_GENERIC.has(alt) };
    }
    case 'visual-reference-has-alternative': { const s = SENSORY.test(f.text ?? ''); return { fail: false, flag: s }; }
    case 'text-in-declared-language': {
      const lang = norm(f.declared).split(' ')[0].split('-')[0];
      // Whole page: fail; parts: review (render-checks). Parts there need 40+ characters of own text.
      const m = mismatch(f.text ?? '', lang);
      return item.scope === 'html' ? { fail: m, flag: m } : { fail: false, flag: m };
    }
    default: return null;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // ACT gold (committed) and, when present, the large gold set (gitignored inputs).
  const read = (p) => readFileSync(p, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const sets = [['baselines.json', join(here, '..', '..', 'bench', 'gold', 'gold.jsonl')], ['baselines-large.json', join(here, '..', '..', 'bench', 'gold', 'large', 'gold.jsonl')]];
  mkdirSync(join(here, 'results'), { recursive: true });
  for (const [name, path] of sets) {
    let gold;
    try { gold = read(path); } catch { continue; }
    const out = gold.map((g) => ({ id: g.id, type: g.type, split: g.split, fails: g.fails, baseline: baseline(g) }));
    writeFileSync(join(here, 'results', name), JSON.stringify(out, null, 1));
    console.log(`baselines for ${out.length} items -> engine/decide/results/${name}`);
  }
}
