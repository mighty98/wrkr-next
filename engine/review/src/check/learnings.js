// Learnings: findings this repository's team dismissed before (`@wrkr dismiss`, .wrkr/learnings.json).
// Two uses:
//   - retrieval: each review unit gets the few learnings that concern its files and its
//     change, in its own prompt, rather than one long list for the whole PR;
//   - a feedback-similarity filter: a finding that restates a dismissed one (same place,
//     same issue in other words) is dropped before it is posted.

import { matchesAny } from '../config/config.js';

const STOP = new Set('the and for with that this from when will into than then not are was were has have had but can may its any all one two new old use used uses using does doesn only also should would could there their them which what where while been being because about after before over under same other more most some such each very just like make makes made call calls called return returns value values code line lines file files function method class field null undefined true false'.split(' '));
export const terms = (s) => new Set((String(s || '').toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) || []).filter((w) => !STOP.has(w)));

const reviewLearnings = (cfg) => (cfg.learnings || []).filter((x) => x && (x.check || 'review') === 'review' && (x.pattern?.title || x.title));
const titleOf = (l) => String(l.pattern?.title || l.title || '');
const pathOf = (l) => l.pattern?.path || l.path || '**';
const pathHit = (l, file) => { const p = pathOf(l); return !p || p === '**' || matchesAny(file, [p]) || file === p; };

function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / Math.min(a.size, b.size);
}

/** The learnings that concern this unit: path match first, then words shared with the changed lines. */
export function relevantLearnings(cfg, unitFiles, k = 8) {
  const ls = reviewLearnings(cfg);
  if (!ls.length) return [];
  const paths = unitFiles.map((f) => f.path);
  const changed = terms(unitFiles.flatMap((f) => f.hunks.flatMap((h) => h.lines.filter((l) => l.type === '+').map((l) => l.text))).join('\n'));
  return ls.map((l) => {
    const onPath = paths.some((p) => pathHit(l, p)) ? 1 : 0;
    const specific = pathOf(l) !== '**' && onPath ? 1 : 0;
    const words = overlap(terms(titleOf(l) + ' ' + (l.reason || '')), changed);
    return { l, score: specific * 2 + onPath + words * 2 };
  }).filter((x) => x.score >= 1.5).sort((a, b) => b.score - a.score).slice(0, k).map((x) => x.l);
}

export function learningsUnitText(list) {
  if (!list.length) return '';
  return '\n\nTHIS TEAM DISMISSED THESE BEFORE, in or near these files (known and accepted here; do not report a finding that restates one, even in other words):\n'
    + list.map((x) => `- "${titleOf(x).slice(0, 160)}"${pathOf(x) !== '**' ? ` in ${pathOf(x)}` : ''}: ${String(x.reason || '').slice(0, 200)}`).join('\n');
}

/** The learning a finding restates, if any: same path pattern and mostly the same words. */
export function dismissedBy(finding, cfg, threshold = 0.6) {
  const f = terms(`${finding.title} ${finding.title}`);
  for (const l of reviewLearnings(cfg)) {
    if (!pathHit(l, finding.file)) continue;
    const t = terms(titleOf(l));
    if (t.size >= 2 && overlap(t, f) >= threshold) return l;
  }
  return null;
}
