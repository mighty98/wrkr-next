// The element a finding is about, found again when its page is opened once more.
//
// The scan wrote down where it stands (its path) and what it is (its markup, or the beginning of it). Many elements of a page
// begin with the same tag: the first one that does is usually another one. So it is looked for where it stood, and what stands
// there has to be it. When it is not, nobody guesses: the page shows it somewhere else today, or not at all, and that is said.

/** What is known of the element of a finding at one of its places. (An occurrence has markup of its own where it differs from what is kept for the finding.) */
export const placeOf = (f, o) => ({ path: o?.path ?? null, tag: f.tag, excerpt: o?.excerpt ?? f.evidence?.excerpt ?? null });

/**
 * In page: the element, or null. built: the page is of another build than the one that was scanned (with marks in it, or with
 * repairs): names made from the text of the styles are other ones there, and `but` names the attributes the repairs change.
 */
export const HERE = (w, { built = false, but = [] } = {}) => {
  let el = document.documentElement;
  for (const i of w?.path ?? []) el = el?.children[i];
  if (!w?.path || el?.localName !== w.tag) return null;
  // (There is one of each on a page.)
  if ([document.documentElement, document.head, document.body].includes(el)) return el;
  if (!w.excerpt) return null;
  // The way cli/collect.js writes an excerpt: without our own marks; of a long one the opening tag and the beginning of its words, "…" where something is left out.
  const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim(), solid = (t) => t.replace(/\s+/g, '');
  const read = (html) => {
    const open = /^<[^\s>]+(?:\s[^\s=>]+(?:="[^"]*")?)*\s?>/.exec(html)?.[0], end = open?.length ?? (html.indexOf('…') + 1 || html.length), said = html.slice(end).replace(/<[^>]*>/g, ' ');
    return { open: open ?? null, at: new Map([...html.slice(0, end).matchAll(/\s([^\s=>"]+)(?:="([^"]*)")?(?=[\s>])/g)].map((m) => [m[1], m[2] ?? ''])), rest: html.slice(end), cut: said.includes('…'), words: solid(said.replace(/…[^]*/, '')) };
  };
  const now = clean(el.outerHTML), was = read(clean(w.excerpt)), is = read(now), shown = solid(el.innerText ?? '');
  const reads = was.cut || !was.open ? [is.words, shown].some((t) => t.startsWith(was.words)) : was.words === is.words;
  // How it looks (class, style) can change while it stays the same one: a field somebody was in has another class.
  // (Only on one side: beyond where the excerpt was cut off, or, in another build, a bare mark of the styles.)
  const same = (skip) => [...new Set([...was.at.keys(), ...is.at.keys()])].every((k) => skip.includes(k) || was.at.get(k) === is.at.get(k)
    || (!was.open && !was.at.has(k)) || (built && was.at.has(k) !== is.at.has(k) && !(was.at.get(k) || is.at.get(k))));
  const LOOKS = ['class', 'style'];
  if (was.words) return reads || (built && same(but)) ? el : null;
  // Nothing to read on it: then everything else it says has to agree.
  if (is.words && shown && !built) return null;
  // (A repair can put a name inside it.)
  if (built) return same([...LOOKS, ...but]) ? el : null;
  const inside = (t) => t.replace(/\s(class|style)="[^"]*"/g, '');
  if (!was.cut && was.open && inside(was.rest) !== inside(is.rest)) return null;
  if (same([])) return el;
  // Only its looks are other ones: it changed where it stands, unless the one we look for stands somewhere else on the page.
  return same(LOOKS) && ![...document.getElementsByTagName(w.tag)].some((e) => e !== el && read(clean(e.outerHTML)).open === was.open) ? el : null;
};

/** A function in the page that looks elements up: fn(here, arg), where here(place, how) is HERE. */
export const inPage = (page, fn, arg = null) => page.evaluate(`(${fn})(${HERE}, ${JSON.stringify(arg)})`);
export const MISSING = 'it was not found on a fresh load: something else stands in its place, or nothing';
