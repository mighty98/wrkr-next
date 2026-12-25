// Small apps as people write them, each with what once made two equal versions look different. The changed version is
// served late (fixtures/small/server.js). A harmless change says nothing, a break is told once. What the checks of them
// (small-*.test.mjs) share.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerText, openOf, openText } from './answers.js';
import { verifyLocal } from './index.js';

export const SMALL = fileURLToPath(new URL('./fixtures/small/', import.meta.url));
export const skip = !!process.env.WRKR_SKIP_BROWSER;

export const logs = new WeakMap();   // what each check said while it ran
let many = 0;

/** Verify one change of a small app: `was` becomes `now` in a file of it. It says where the time went, one step after another: a person waits for this. */
export async function changed(app, file, was, now, { log = () => {}, more = () => {}, ...o } = {}) {
  const said = [], steps = [], t0 = Date.now(), before = process.env.WRKR_DEBUG;
  const top = mkdtempSync(join(tmpdir(), 'wrkr-small-')), dir = join(top, app);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir }).status, 0, a.join(' '));
  try {
    cpSync(join(SMALL, app), dir, { recursive: true }); cpSync(join(SMALL, 'server.js'), join(dir, 'server.js')); more(dir);
    git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
    const text = readFileSync(join(dir, file), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(text.includes(was), `${file} says ${was}`);
    writeFileSync(join(dir, file), text.replace(was, () => now)); git('commit', '-qam', 'two');
    process.env.WRKR_DEBUG = '1';
    const r = await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', calls: false, world: false, ...o, log: (x) => { said.push(x); if (/^ {0,2}\S/.test(x)) steps.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${x.trim()}`); log(x); } });
    console.log(`TIME ${app}, ${now.trim().split('\n')[0].slice(0, 60)}: ${steps.join(' | ')}`);
    logs.set(r, said);
    // (WRKR_LOGS: a folder for all that was said, also by what went well: where the time went can be read there.)
    if (process.env.WRKR_LOGS) { mkdirSync(process.env.WRKR_LOGS, { recursive: true }); writeFileSync(join(process.env.WRKR_LOGS, `${app}-${process.pid}-${++many}.log`), [`${app}, ${file}: ${was} -> ${now}`, ...said].join('\n')); }
    return r;
  } finally {
    if (before === undefined) delete process.env.WRKR_DEBUG; else process.env.WRKR_DEBUG = before;
    rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
}
export const titles = (r) => r.findings.map((f) => `${f.title} | ${f.message}`);
export async function quiet(...a) { const r = await changed(...a); assert.deepEqual(titles(r), []); assert.deepEqual([r.exercised.state, r.compared], ['ran', true]); console.log(`HARMLESS ${a[0]}: ${openText(openOf(r.lines, r.unread, r)) ?? 'nothing found'}`); return r; }
/** Nothing found, and nothing said to be left out: whoever reads that takes the change for checked. */
export const silent = (r) => !r.findings.length && !r.not_compared && !r.open?.length && !r.meant?.length && !r.unread?.length && !r.walks?.some((w) => w.stopped || w.not_compared?.length) && (r.lines ?? []).every((l) => l.answer === 'same' && !l.unmet && !l.alike?.at && !l.alike?.unknown);
/** A planted break is one finding. When it is not, the failure says whether it was passed over in silence, and what was done. */
export function one(r) {
  assert.equal(r.findings.length, 1, [r.findings.length ? `${r.findings.length} findings:` : silent(r) ? 'PASSED OVER IN SILENCE: a planted break, no finding, and every changed line is said to be the same' : 'NOT FOUND, and said to be not checked', ...titles(r), ...(r.lines ?? []).map(answerText), ...r.notes ?? [], '--- the walk', ...(logs.get(r) ?? [])].join('\n'));
  return r.findings[0];
}
export async function once(...a) { return one(await changed(...a)); }
