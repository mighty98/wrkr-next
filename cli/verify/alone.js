// The project running on copies of its own, to put requests to: for security, which asks whether somebody gets at a thing
// that is not theirs, and whether a hole was there before the change. Requests may save and delete, so it is never the
// project's folder that runs, and never anything the wrkr did not start.
import { statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { copyRepo, removeCopy } from '../../fix/copy.js';
import { gitRoot } from '../start.js';
import { ownApp, startApp, startVersions } from './apps.js';
import { changes } from './git.js';
import { shared } from './data.js';
import { prove, proveRequests } from './prove.js';

/** Of what the copies talk to or write into (data.js): what is somebody's. A file of the copy is not, nor one that came only after it was started, like the log that npm writes at home: nothing of anybody is in it. */
export const somebodys = (list, copies, began) => list.filter((x) => {
  if (!x.startsWith('/')) return true;
  if (copies.some((dir) => x.startsWith(join(dir, '/')))) return false;
  try { return !(statSync(x).birthtimeMs >= began); } catch { return false; /* gone already */ }
});

/**
 * How this project can be asked: { why } when it cannot, else { ask, stop }.
 * ask(tests): the same with `proof` (prove.js), sent one after the other. What is asked is started at the first call and
 * anew at each one after it, so that nobody meets what somebody else's test changed or deleted. When it does not start,
 * they come back without a proof and with `untested`.
 *
 * A copy has files of its own but no database of its own: it would write into the one its settings name, which is
 * somebody's. So nothing is sent to a project that keeps a connection to a server nobody here started, and that is said.
 * It is seen by the connections it has, when it is up and after each test: an app that first turns to its database when
 * something is saved is noticed after that, and the first request may have changed something there.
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
  let up = null, sent = false, theirs = null;
  /** The servers the copies talk to that they did not start themselves. (Asked with one app twice: what both use is what it uses. On Linux the files it writes are among them.) */
  const servers = async ({ running, copies, began }) => somebodys([...new Set((await Promise.all(running.map((x) => shared(x.child.pid, x.child.pid)))).flat())], copies, began);
  const refused = () => `${app.said} was started on a copy, and it talks to ${theirs.join(', ')}, which the wrkr did not start: a request could change or delete what is kept there, so ${sent ? 'no more was sent. The first one may have changed something there' : 'none was sent'}`;
  const begin = async () => {
    log(`  the project starts with ${app.said}, on a copy`);
    const began = Date.now(), { dir } = copyRepo(top); undo.push(() => removeCopy(dir));
    const now = await startApp({ cmd: app.start, cwd: join(dir, where), name: 'copy', log }); undo.push(() => now.stop());
    const v = change ? await startVersions({ root: top, mergeBase: change.mergeBase, start: app.start, dir: app.dir, headUrl: now.url, log, keep: (f) => undo.push(f) }) : { base: null, apps: {} };
    return { head: now.url, base: v.base, running: [now, ...Object.values(v.apps)], copies: [dir, v.old, v.now].filter(Boolean), began };
  };
  const found = async (at) => { const l = await servers(at); return l.length ? l : null; };
  return {
    async ask(suspicions) {
      // (a piece of code called on both versions needs nothing started)
      if (change) suspicions = await prove({ root: top, mergeBase: change.mergeBase, suspicions, log });
      if (!suspicions.some((s) => s.test?.kind === 'request' && s.test.holds && !s.proof)) return suspicions;
      let at;
      try { if (up) await Promise.all((await up).running.map((x) => x.again())); at = await (up ??= begin()); } catch (e) { return suspicions.map((s) => ({ ...s, untested: `${app.said} was tried on a copy, and ${e.message.split('\n')[0].slice(0, 200)}` })); }
      const open = (s) => (s.test?.kind === 'request' && !s.proof ? { ...s, untested: refused(), refused: true } : s), out = [];
      theirs ??= await found(at);
      for (const s of suspicions) {
        if (theirs) { out.push(open(s)); continue; }
        out.push(...await proveRequests({ head: at.head, base: at.base, suspicions: [s], log }));
        if (s.test?.kind === 'request') { sent = true; theirs = await found(at); }
      }
      return out;
    },
    async stop() {
      try { await up; } catch { /* it never ran */ }
      for (const f of undo.splice(0).reverse()) try { await f(); } catch { /* a file still held open: it lies in the temporary folder */ }
    },
  };
}
