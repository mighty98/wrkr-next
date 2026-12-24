// One place for 'is this the same error on base and head?': the two sides run on different ports and their error texts
// quote their own address. Used by the walk, the engine flows and anything that compares what a page threw or failed.

/**
 * The problems of one page, with this side's OWN address blanked wherever it appears (any scheme, any host, bare
 * host:port too; a loopback app also under its other loopback names): the two sides run on different ports and
 * their errors quote them, so the same error on both must read the same. Kept in the cache blanked.
 */
export function blankOwn(w, origin) {
  let hosts = [];
  try { const u = new URL(origin); hosts = [u.host]; if (/^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/i.test(u.hostname) && u.port) hosts.push(...['127.0.0.1', 'localhost', '[::1]', '0.0.0.0'].map((h) => `${h}:${u.port}`)); } catch { return w; }
  const re = new RegExp(`(?<![\\w.-])(?:${[...new Set(hosts)].map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w])`, 'gi');
  const f = (a = []) => a.map((x) => String(x).replace(re, 'app'));
  return { thrown: f(w.thrown), console: f(w.console), failed: f(w.failed) };
}

// The two sides run on different ports, and error texts quote their address ("Refused to execute script from
// http://127.0.0.1:8081/base.js"): the same error on both is not a new one. Compared with the address blanked.
export const sameAddress = (s) => String(s).replace(/(https?:\/\/)(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):\d+/gi, '$1app');
const newOnes = (b = [], h = []) => { const have = new Set(b.map(sameAddress)); return h.filter((x) => !have.has(sameAddress(x))); };
/** What head has that base did not: { thrown, console, failed }. origins { b, h }: each side's own address, blanked first (problems already blanked are unharmed). */
export function newProblems(b, h, origins = {}) {
  const bb = origins.b && b ? blankOwn(b, origins.b) : b;
  const hh = origins.h && h ? blankOwn(h, origins.h) : h;
  return { thrown: newOnes(bb?.thrown, hh?.thrown), console: newOnes(bb?.console, hh?.console), failed: newOnes(bb?.failed, hh?.failed) };
}
