// Library surface runner, integrates the library driver (library.js) into verify:
// check out the base, run each touched library's own test suite on base and head, and
// return findings. Diff-guided (only library workspaces with a changed file are driven)
// so a web/api/cli repo pays nothing. Additive and best-effort: a failure here never
// blocks the other surfaces' verdict.

import { join, relative, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { checkoutBase } from '../git.js';
import { driveLibrary, libraryDifferences } from './library.js';
import { ours } from '../../../engine/secrets/index.js';

const idOf = (...p) => createHash('sha1').update(p.join('\u0000')).digest('hex').slice(0, 12);
const relPosix = (root, dir) => { const r = relative(root, dir); return r && r !== '.' ? r.split(sep).join('/') : ''; };

/** Library surfaces that hold a changed file AND carry a test command (any ecosystem). The
 * registry only emits a library surface when it has a runnable testCmd. */
export function touchedLibrarySurfaces(surfaces, changedFiles, root) {
  return surfaces.filter((s) => s.kind === 'library' && s.testCmd).filter((s) => {
    const prefix = relPosix(root, s.dir);
    return !prefix || changedFiles.some((f) => f === prefix || f.startsWith(`${prefix}/`));
  });
}

/** Run every touched library's tests on base and head. Returns { findings, notes }.
 * `checkout` and `run` are injectable for tests. */
export async function verifyLibrarySurfaces({ root, change, surfaces, log = () => {}, checkout = checkoutBase, run = null, install = null }) {
  const changed = change.files.map((f) => f.path);
  const touched = touchedLibrarySurfaces(surfaces, changed, root);
  if (!touched.length) return { findings: [], notes: [] };
  log(`library surfaces: running ${touched.length} test suite${touched.length > 1 ? 's' : ''} (base vs head)`);
  const dir = join(tmpdir(), `wrkr-verify-lib-${change.mergeBase.slice(0, 8)}-${randomBytes(3).toString('hex')}`);
  let co;
  try { co = checkout(root, change.mergeBase, dir, { install, log }); }
  catch (e) { return { findings: [], notes: [ours`library check skipped: could not check out the base (${e.message})`] }; }
  const findings = [];
  try {
    for (const s of touched) {
      const headDir = s.dir;
      const baseDir = join(dir, relPosix(root, s.dir));
      if (!existsSync(baseDir)) { log(`  skip ${s.workspace}: not present on the base`); continue; }
      const fileHint = changed.find((f) => { const p = relPosix(root, s.dir); return p ? f.startsWith(`${p}/`) : true; }) || null;
      const obs = driveLibrary(baseDir, headDir, s.testCmd, { run });
      findings.push(...libraryDifferences(obs, { workspace: s.workspace, idOf, file: fileHint }));
    }
  } finally { try { co?.remove?.(); } catch { /* best effort */ } }
  const notes = [findings.length
    ? `library surface: ${findings.length} regression${findings.length > 1 ? 's' : ''} caught across ${touched.length} librar${touched.length > 1 ? 'ies' : 'y'}`
    : `library surface: ${touched.length} librar${touched.length > 1 ? 'ies' : 'y'} tested, none broken`];
  return { findings, notes };
}
