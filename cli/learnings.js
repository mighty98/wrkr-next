// Learning from dismissals.
// `wrkr dismiss <id> "<reason>"` keeps the finding with its code and the reason in .wrkr/learnings.json, committed with
// the code: every laptop and CI read the same file, a teammate reviews a new learning in the PR that adds it, and no CI
// cache can evict it. The same finding means the same thing found in the same code (exactly): it stays dismissed. For any
// other one an AI reads whether one of the reasons holds for it (engine/review/src/check/dismissed.js), and what is held
// back is named with that reason.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { languageOf, openGraph } from '../engine/graph/index.mjs';
import { hide } from '../engine/secrets/index.js';
import { linesAround } from '../engine/review/src/source/around.js';

export const LEARNINGS_FILE = '.wrkr/learnings.json';
const norm = (c) => String(c || 'review').replace('agent-readiness', 'agent_readiness');

/** The text of a file at a commit, or as it is here; null when there is none. */
export function textAt(root, file, at = null) {
  if (!at || at === 'WORKTREE') { try { return readFileSync(join(root, file), 'utf8'); } catch { return null; } }
  const r = spawnSync('git', ['show', `${at}:${file}`], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
  return r.status === 0 ? r.stdout : null;
}

/** What was seen of a finding, uncut: { of, alone: that is all there is to it, whatever stands around it }. Never kept: a run shows a piece of it. */
export const SEEN = Symbol('seen');
/**
 * What each finding is, to the letter, as `exact`: what was found and measured, and the code it was found in, which is
 * the function (or type, or value) around its line and the line's place in it, or the whole file where none stands
 * around it. Whatever of this changes makes it another finding. One whose file cannot be read gets none.
 */
export async function exactly(root, findings, at = null) {
  const texts = new Map([...new Set(findings.map((f) => f.file).filter(Boolean))].map((p) => [p, textAt(root, p, at)?.replace(/\r\n/g, '\n') ?? null]));
  const files = [...texts].flatMap(([path, text]) => (text !== null && languageOf(path) ? [{ path, text }] : [])), graph = files.length ? await openGraph(files) : null, unread = new Set(graph?.failed.map((x) => x.path));
  const codeIn = ({ file, line }) => {
    const lines = texts.get(file).split('\n'), defs = line && languageOf(file) && !unread.has(file) ? graph.defsIn(file) : [];
    const { start, end } = defs.filter((d) => d.start <= line && line <= d.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] ?? { start: 1, end: lines.length };
    return [lines.slice(start - 1, end).join('\n'), line ? line - start : null];
  };
  for (const f of findings) {
    const { of, alone } = f[SEEN] ?? { of: f.evidence ?? f.snippet ?? null };
    if (f.file && !alone && texts.get(f.file) === null) continue;
    f.exact = createHash('sha256').update(JSON.stringify(alone ? [f.id, of] : [f.id, f.title, f.message, f.url ?? null, of, f.file ? codeIn(f) : null])).digest('hex').slice(0, 32);
  }
  return findings;
}
/** Is it the very finding somebody dismissed: the same thing found in the same code? */
export const isSame = (f, l) => !!l.exact && f.exact === l.exact;

export const learningId = (check, fp, title, file) => createHash('sha1').update(`${check}\u0000${fp ?? ''}\u0000${title}\u0000${file ?? ''}`).digest('hex').slice(0, 8);

/** The lines around a finding in the files as they are, for whoever asks later whether the reason holds elsewhere. */
export function codeOf(root, f) {
  try { return (f.file && linesAround(readFileSync(join(root, f.file), 'utf8'), f.line)) || null; } catch { return null; }
}

/** A learning from a dismissed finding, with its code. */
export function learningFrom(f, reason, { by = null, at = new Date().toISOString(), code = null } = {}) {
  const check = norm(f.check);
  return {
    id: learningId(check, f.id, f.title, f.file), check, title: f.title ?? '', file: f.file ?? null, line: f.line ?? null, ...(f.rule ? { rule: f.rule } : {}),
    ...(f.message ? { why: f.message } : {}), ...(f.url ? { url: f.url } : {}), ...(code ? { code } : f.snippet ? { seen: f.snippet } : {}), reason, by, at, fingerprint: f.id ?? null, ...(f.exact ? { exact: f.exact } : {}),
  };
}

/** The learnings in a repository (.wrkr/learnings.json: a list, or { version, learnings }), as it is here or `at` a commit. */
export function readLearnings(root, at = null) {
  let data;
  try { data = JSON.parse(textAt(root, LEARNINGS_FILE, at)); } catch { return []; }
  if (!data) return [];
  const list = Array.isArray(data) ? data : Array.isArray(data?.learnings) ? data.learnings : [];
  // (Up to version 1 the title, the rule and the folder were a pattern.)
  return list.filter((l) => l && typeof l === 'object' && typeof l.reason === 'string' && l.reason)
    .map(({ pattern: p, ...l }) => ({ ...l, check: norm(l.check), title: l.title || p?.title || '', file: l.file ?? (p?.path === '**' ? null : p?.path) ?? null, ...(l.rule ?? p?.rule ? { rule: l.rule ?? p.rule } : {}) }))
    .filter((l) => l.title || l.rule || l.fingerprint).map((l) => ({ ...l, id: l.id ?? learningId(l.check, l.fingerprint, l.title, l.file) }));
}

function write(root, learnings) {
  mkdirSync(join(root, '.wrkr'), { recursive: true });
  // .wrkr/ is local state (runs, raw reports) except the learnings, which are committed.
  const ignore = join(root, '.wrkr', '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '# local wrkr state; the learnings are shared with your team and CI\n*\n!.gitignore\n!learnings.json\n');
  writeFileSync(join(root, LEARNINGS_FILE), `${JSON.stringify(hide({ version: 2, learnings }), null, 2)}\n`);
}

/** Adds (or replaces) the learning for a finding; returns it. */
export function addLearning(root, finding, reason, opts = {}) {
  const l = learningFrom(finding, reason, opts);
  write(root, [...readLearnings(root).filter((x) => x.id !== l.id), l]);
  return l;
}

/** Picks a learning by its number in the listing or by (a prefix of) its id. */
export function pickLearning(learnings, key) {
  const k = String(key ?? '').trim().replace(/^#/, '');
  if (/^\d{1,3}$/.test(k)) return learnings[Number(k) - 1] ?? null;
  if (k.length < 4) return null;
  const found = learnings.filter((l) => String(l.id).startsWith(k));
  return found.length === 1 ? found[0] : null;
}

export function deleteLearning(root, key) {
  const all = readLearnings(root);
  const l = pickLearning(all, key);
  if (!l) return null;
  write(root, all.filter((x) => x !== l));
  return l;
}

const LABEL = { review: 'Code review', security: 'Security', accessibility: 'Accessibility', agent_readiness: 'Agent readiness', verify: 'Test & verify' };
/** What it was about, in a few words: "title" in file. */
export const aboutText = (l) => `"${l.title || l.rule || l.fingerprint}"${l.file ? ` in ${l.file}` : ''}`;

/** `wrkr learnings`: the list, for people. */
export function learningsText(learnings) {
  if (!learnings.length) return `No learnings yet. \`wrkr dismiss <id> "<reason>"\` adds one to ${LEARNINGS_FILE}; commit it to share it with your team and CI.`;
  return [`${learnings.length} learning${learnings.length === 1 ? '' : 's'} in ${LEARNINGS_FILE} (the same finding in unchanged code stays dismissed; another one is held back when the reason holds for it too):`,
    ...learnings.map((l, i) => `  ${i + 1}. ${LABEL[l.check] ?? l.check}: ${aboutText(l)}: ${l.reason}${l.by ? ` (${l.by})` : ''}  [${l.id}]`),
    '', 'Delete one with: wrkr learnings delete <number>'].join('\n');
}
