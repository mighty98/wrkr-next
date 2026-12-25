// Integrate the GUI driver into verify: pick the GUI surfaces a change touches, check out
// the base, drive each app on base and head, diff, clean up. Diff-guided, a repo with no
// touched GUI surface does zero extra work. Framework-universal: a surface is drivable if its
// framework has a rich launcher (Electron → DOM diff) OR it has a run command (any framework →
// crash-smoke). One registry + one run path, not one driver per app. Mirrors run-cli/run-library.

import { join, relative, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { checkoutBase } from '../git.js';
import { driveGui, guiDifferences, drivableGuiFrameworks } from './gui.js';
import { ours } from '../../../engine/secrets/index.js';

const idOf = (...p) => createHash('sha1').update(p.join('\u0000')).digest('hex').slice(0, 12);
const relPosix = (root, dir) => { const r = relative(root, dir); return r && r !== '.' ? r.split(sep).join('/') : ''; };
const canDrive = (s, rich) => (s.entry && rich.has(s.framework)) || !!s.run;

/** GUI surfaces we can drive and that a change touched: a rich launcher (Electron) or a run
 * command (generic crash-smoke). Framework-driven, not app-driven. */
export function touchedGuiSurfaces(surfaces, changedFiles, root) {
  const rich = new Set(drivableGuiFrameworks());
  return surfaces.filter((s) => s.kind === 'gui' && canDrive(s, rich)).filter((s) => {
    const prefix = relPosix(root, s.dir);
    return !prefix || changedFiles.some((f) => f === prefix || f.startsWith(`${prefix}/`));
  });
}

/** Drive each touched GUI surface on base vs head; returns { findings, notes }. */
export async function verifyGuiSurfaces({ root, change, surfaces, log = () => {}, checkout = checkoutBase, launch, spawn, install } = {}) {
  const findings = [];
  const notes = [];
  const changed = (change?.files || []).map((f) => f.path ?? f);
  const rich = new Set(drivableGuiFrameworks());

  // GUI surfaces we cannot drive at all (no rich launcher and no run command), named, not driven.
  const undriv = {};
  for (const s of surfaces) if (s.kind === 'gui' && !canDrive(s, rich)) undriv[s.framework] = (undriv[s.framework] || 0) + 1;
  for (const [fw, n] of Object.entries(undriv)) notes.push(ours`GUI: ${n} ${fw} app(s) detected but not driven (no launcher and no run command)`);

  const touched = touchedGuiSurfaces(surfaces, changed, root);
  if (!touched.length) return { findings, notes };

  const dir = join(tmpdir(), `wrkr-verify-gui-${randomBytes(4).toString('hex')}`);
  let base;
  try { base = await checkout(root, change.mergeBase ?? change.base, dir, { install, log }); }
  catch (e) { return { findings, notes: [...notes, ours`GUI check skipped: base checkout failed (${e.message})`] }; }

  try {
    for (const s of touched) {
      const headDir = s.dir;
      const baseDir = join(dir, relPosix(root, s.dir));
      if (!existsSync(baseDir)) { log(`  skip ${s.workspace}: not present on the base`); continue; }
      const tier = (s.entry && rich.has(s.framework)) ? s.framework : 'crash-smoke';
      log(`  gui ${s.workspace} (${s.framework}, ${tier}): ${s.entry || s.run}`);
      const opts = { framework: s.framework, run: s.run, launch, spawn };
      const baseObs = await driveGui(baseDir, s.entry, opts);
      const headObs = await driveGui(headDir, s.entry, opts);
      const fileHint = changed.find((f) => { const p = relPosix(root, s.dir); return p ? f.startsWith(`${p}/`) : true; }) || null;
      findings.push(...guiDifferences(baseObs, headObs, { workspace: s.workspace, idOf, file: fileHint }));
    }
  } finally {
    await base?.remove?.();
  }
  return { findings, notes };
}
