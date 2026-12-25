// One place for 'is this the same on base and head?', where it says an address: the two sides run on different ports, and
// error texts, links to be shared, fields and requests quote their own. Used by the walk, the engine flows and anything
// that compares what a page showed, threw or failed.

const LOOPS = ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0'];
const plain = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What finds an address in a text: any scheme, bare host:port too, a loopback app under its other loopback names, and written for an address (`localhost%3A5173`). */
function finder(origin) {
  let u; try { u = new URL(origin); } catch { return null; }
  if (!u.port) return new RegExp(`(?<![\\w.-])${plain(u.host)}(?![\\w])`, 'gi');
  return new RegExp(`(?<![\\w.-])(?:${[...new Set([u.hostname, ...(LOOPS.includes(u.hostname) ? LOOPS : [])])].map(plain).join('|')})(?::|%3A)${u.port}(?!\\w)`, 'gi');
}
/** A text with this side's own address blanked. */
export function blankText(text, origin) { const re = finder(origin); return re ? String(text).replace(re, 'app') : String(text); }

/** The problems of one page, with this side's OWN address blanked wherever it appears: the same error on both must read the same. */
export function blankOwn(w, origin) {
  const f = (a = []) => a.map((x) => blankText(x, origin));
  return { thrown: f(w.thrown), console: f(w.console), failed: f(w.failed) };
}

// In page, before the app: window.__wrkrOwn(text), the text with the page's own address blanked. In the page, so that it
// is done before a long text is cut.
const OWN = (source) => { const re = source && new RegExp(source, 'gi'); window.__wrkrOwn = (t) => (re ? t.replace(re, 'app') : t); };
export const OWN_SCRIPT = (origin) => `(${OWN})(${JSON.stringify(finder(origin)?.source ?? null)});`;

// The two sides run on different ports, and error texts quote their address ("Refused to execute script from
// http://127.0.0.1:8081/base.js"): the same error on both is not a new one. Compared with the address blanked.
export const sameAddress = (s) => String(s).replace(/(https?:\/\/)(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):\d+/gi, '$1app');
const newOnes = (b = [], h = [], often) => { const have = new Map(); for (const x of b.map(sameAddress)) have.set(x, (have.get(x) ?? 0) + 1); return h.filter((x) => { const k = sameAddress(x), n = have.get(k) ?? 0; if (often && n) have.set(k, n - 1); return !n; }); };
/** What head has that base did not: { thrown, console, failed }. origins { b, h }: each side's own address, blanked first (problems already blanked are unharmed). often: one that came once and comes twice now is new as well; only where both stand at the same moment, for what comes every second comes more often to who waits longer. */
export function newProblems(b, h, origins = {}, often = false) {
  const bb = origins.b && b ? blankOwn(b, origins.b) : b;
  const hh = origins.h && h ? blankOwn(h, origins.h) : h;
  return { thrown: newOnes(bb?.thrown, hh?.thrown, often), console: newOnes(bb?.console, hh?.console, often), failed: newOnes(bb?.failed, hh?.failed, often) };
}
