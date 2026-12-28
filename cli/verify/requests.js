// The addresses of an app, as its code names them: which are pages, where / is none, and which requests lead to the changed
// code. An app without screens is used by its requests, and what was asked of it on both sides is what was checked.
import { WORKTREE, openProject, readMany, readNow, treeOf } from '../../engine/graph/project.mjs';
import { isPage, languageOf } from '../../engine/graph/load.mjs';
import { entries } from './open.js';
import { changedLines } from './ran.js';
import { routeOfFile, touchedRoutes } from './routes.js';

/** The routes of both versions, and those that lead to the change: one that was taken out is in the old version only. lost: what of the change the graph could not follow. */
async function routesOf(root, base, files) {
  const all = [], change = new Set(), lost = new Set(), lines = changedLines(root, base, files);
  for (const [side, ref] of [['base', base], ['head', WORKTREE]]) {
    const graph = await openProject(root, ref), got = graph.impact(new Map([...lines].map(([p, l]) => [p, l[side]])));
    all.push(...graph.ports().filter((p) => p.side === 'gives'));
    for (const { port } of got.ports) if (port.side === 'gives') change.add(port.title);
    for (const c of got.unseen.calls) lost.add(`${c.path}:${c.line}`); if (got.unseen.left) lost.add(`${got.unseen.left} functions`);
  }
  return { all, change, lost };
}

/** What of the change stands behind requests, which nobody asks of the two versions today, for the list of what is open (open.js). */
export async function behindRequests(root, base, files) {
  try {
    const { change, lost } = await routesOf(root, base, files);
    return change.size ? entries(change, 'a request that leads to the change, not asked of the two versions') : entries(lost, 'what uses the change there could not be followed, so a request that leads to it may be missing here');
  } catch (e) { return entries(['the requests that lead to the change'], `which they are could not be read: ${e.message}`); }
}

/** A text in the code that is an address of this app: '/desk'. (Whether it is one, the app says.) */
const WRITTEN = /(["'`])(\/(?!\/)[^"'`\s<>\\{}$*]*)\1/g;
/**
 * The addresses an app may have pages at, where it has none at /, each once: `near`, those that lead to the change; `far`,
 * its other routes and files; `written`, what its code only writes and reads like one. drawn: those a file of a page stands
 * for; what any other does when it is asked, only its server knows. holes: routes with a value in them, which only a link
 * can fill in.
 */
async function addresses(root, base, files) {
  const near = new Set(), far = new Set(), written = new Set(), drawn = new Set(), holes = new Set(), put = (to, path) => { if (path === '/') return; if (path.includes('[')) holes.add(path); else to.add(path); };
  for (const t of touchedRoutes(root, files).routes) { put(near, t.route); drawn.add(t.route); }
  try {
    const { all, change } = await routesOf(root, base, files);
    for (const p of all) if (!p.method || /^(GET|ALL|ANY)$/i.test(p.method)) put(change.has(p.title) ? near : far, p.name.map((x) => (typeof x === 'string' ? x : `[${x.hole ?? ''}]`)).join(''));
  } catch { /* its files and its words are left */ }
  for (const [ref, read] of [[base, (l) => readMany(root, base, l)], [WORKTREE, readNow(root)]]) {
    const paths = treeOf(root, ref).map((f) => f.path); for (const p of paths) { const r = routeOfFile(p); if (r) { put(far, r); drawn.add(r); } }
    for (const text of read(paths.filter((p) => languageOf(p) || isPage(p))).values()) for (const [, , at] of text.matchAll(WRITTEN)) put(written, at.split('#')[0]);
  }
  const [a, b, c] = [near, far, written].map((l, i, all) => [...l].filter((x) => !all.slice(0, i).some((m) => m.has(x))));
  return { near: a, far: b, written: c, drawn, holes: [...holes] };
}

/**
 * The pages of an app that has none at /. ask(address, signal): what each version says is there, as answersWith gives it (apps.js);
 * over(): is there no time left. Those that lead to the change are all asked; the others until one is a page, for what it
 * links to is followed from there. theirs: somebody else runs one of the two. Asking alone may sign out or delete there, so
 * only what a file of a page stands for is asked. Gives { pages: those both have first; asked: how many; open: what is not
 * known: where no page was found, all of it; and always what did not answer, `led: false` where another page than one of the change stands for it }.
 */
export async function pagesServed({ root, base, files, ask, theirs = false, over = () => false, at = 4 }) {
  const { drawn, holes, ...all } = await addresses(root, base, files), pages = [], silent = [], away = [], had = new Set();
  const [near, far, written] = [all.near, all.far, all.written].map((l) => (theirs ? l.filter((p) => drawn.has(p)) : l)), spared = theirs ? [...all.near, ...all.far, ...all.written].filter((p) => !drawn.has(p)) : [];
  // `at` of them at once, each with its own time: one that does not answer keeps nobody waiting who does not need it. With a page
  // found, those that were asked with it get as long again as it took, so it is not chance which of them are found.
  const go = async (list, until) => {
    const enough = new AbortController(), t0 = Date.now(); let next = 0;
    await Promise.all(Array.from({ length: at }, async () => {
      while (next < list.length && !until() && !over()) {
        const path = list[next++], said = await ask(path, enough.signal);
        had.add(path);
        if (said.includes('page')) pages.push({ path, both: said.every((x) => x === 'page'), n: list.indexOf(path) }); else if (said.includes(null)) silent.push(path); else if (said.includes('away')) away.push(path);
        if (until()) setTimeout(() => enough.abort(), Date.now() - t0);
      }
    }));
  };
  await go(near, () => false); await go([...far, ...written], () => pages.length);
  const left = [...near, ...far, ...written].filter((p) => !had.has(p));
  return { pages: pages.sort((a, b) => b.both - a.both || a.n - b.n).map((p) => p.path), asked: had.size, open: [...[true, false].flatMap((is) => entries(silent.filter((p) => far.includes(p) !== is), 'it did not say whether there is a page', is ? {} : { led: false })), ...pages.length ? [] : [...entries(left, 'whether there is a page was not asked before the time was over'), ...entries(away, 'it sends whoever asks to another server, which was not asked'),
    ...entries(spared, 'not asked, because this server was running already and asking may change something there; with --start the wrkr runs one of its own'), ...entries(holes, 'an address with a value in it, so whether there is a page was not asked')]] };
}
