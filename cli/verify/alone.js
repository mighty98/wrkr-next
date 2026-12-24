// The project running on copies of its own, to put requests to: for security, which asks whether somebody gets at a thing
// that is not theirs, and whether a hole was there before the change. Requests may save and delete, so it is never the
// project's folder that runs, and never anything the wrkr did not start.
import { join, relative, resolve } from 'node:path';
import { copyRepo, removeCopy } from '../../fix/copy.js';
import { gitRoot } from '../start.js';
import { ownApp, startApp, startVersions } from './apps.js';
import { changes } from './git.js';
import { prove, proveRequests } from './prove.js';

/**
 * How this project can be asked: { why } when it cannot, else { ask, stop }.
 * ask(tests): the same with `proof` (prove.js), sent one after the other. What is asked is started at the first call and
 * anew at each one after it, so that nobody meets what somebody else's test changed or deleted (what the project keeps in
 * a database stays). When it does not start, they come back without a proof and with `untested`.
 * @param start how to run it, when somebody said so; else the project says it itself
 * @param base what the change is compared with: then the version before it is asked too
 */
export function alone(root, { start = null, base = null, log = () => {} } = {}) {
  let top = resolve(root), change = null;
  if (base) try { top = gitRoot(top) ?? top; change = changes(top, base); } catch (e) { return { why: e.message }; }
  const app = start ? { start, dir: resolve(root), said: `\`${start}\`` } : ownApp(top, change?.files.map((f) => f.path) ?? []);
  if (!app) return { why: 'the project does not say how one app of it is started (give --start)' };
  if (app.barred) return { why: `${app.barred}. Give --start to run it anyway` };
  const undo = [], where = relative(top, app.dir);
  let up = null;
  const begin = async () => {
    log(`  the project starts with ${app.said}, on a copy`);
    const { dir } = copyRepo(top); undo.push(() => removeCopy(dir));
    const now = await startApp({ cmd: app.start, cwd: join(dir, where), name: 'copy', log }); undo.push(() => now.stop());
    const v = change ? await startVersions({ root: top, mergeBase: change.mergeBase, start: app.start, dir: app.dir, headUrl: now.url, log, keep: (f) => undo.push(f) }) : { base: null, apps: {} };
    return { head: now.url, base: v.base, running: [now, ...Object.values(v.apps)] };
  };
  return {
    async ask(suspicions) {
      // (a piece of code called on both versions needs nothing started)
      if (change) suspicions = await prove({ root: top, mergeBase: change.mergeBase, suspicions, log });
      if (!suspicions.some((s) => s.test?.kind === 'request' && s.test.holds && !s.proof)) return suspicions;
      let at;
      try { if (up) await Promise.all((await up).running.map((x) => x.again())); at = await (up ??= begin()); } catch (e) { return suspicions.map((s) => ({ ...s, untested: `${app.said} was tried on a copy, and ${e.message.split('\n')[0].slice(0, 200)}` })); }
      return proveRequests({ head: at.head, base: at.base, suspicions, log });
    },
    async stop() {
      try { await up; } catch { /* it never ran */ }
      for (const f of undo.splice(0).reverse()) try { await f(); } catch { /* a file still held open: it lies in the temporary folder */ }
    },
  };
}
