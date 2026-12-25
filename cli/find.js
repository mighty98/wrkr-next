// The element a finding is about, found again when its page is opened once more.
//
// The scan wrote down where it stands (its path) and what it is (its markup, or the beginning of it). Many elements of a page
// begin with the same tag: the first one that does is usually another one. So it is looked for where it stood, and what stands
// there has to be it. When it is not, nobody guesses: the page shows it somewhere else today, or not at all, and that is said.
//
// In a build with repairs it can stand somewhere else because of one of them: a <main> that was written around the content moves
// everything in it one step down. What such a repair does not change is which of the links (texts, buttons) of the page it is.

/** What is known of the element of a finding at one of its places. (An occurrence has markup of its own where it differs from what is kept for the finding.) */
export const placeOf = (f, o) => ({ path: o?.path ?? null, tag: f.tag, ...(o?.nth && { nth: o.nth }), excerpt: o?.excerpt ?? f.evidence?.excerpt ?? null });

/**
 * In page: the element, or null. built: the page is of another build than the one that was scanned (with marks in it, or with
 * repairs): names made from the text of the styles are other ones there, and `but` names the attributes the repairs change.
 * There it is the same one of all with its tag (nth: [which, of how many]), while there are as many of them as there were; else
 * the one where it stood; else the only one on the page that is what it was.
 */
export const HERE = (w, { built = false, but = [] } = {}) => {
  if (!w?.path) return null;
  let there = document.documentElement;
  for (const i of w.path) there = there?.children[i];
  // (There is one of each on a page.)
  if (there?.localName === w.tag && [document.documentElement, document.head, document.body].includes(there)) return there;
  if (!w.excerpt || (!built && there?.localName !== w.tag)) return null;
  // The way cli/collect.js writes an excerpt: without our own marks; of a long one the opening tag and the beginning of its words, "…" where something is left out.
  const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim(), solid = (t) => t.replace(/\s+/g, '');
  const read = (html) => {
    const open = /^<[^\s>]+(?:\s[^\s=>]+(?:="[^"]*")?)*\s?>/.exec(html)?.[0], end = open?.length ?? (html.indexOf('…') + 1 || html.length), said = html.slice(end).replace(/<[^>]*>/g, ' ');
    return { open: open ?? null, at: new Map([...html.slice(0, end).matchAll(/\s([^\s=>"]+)(?:="([^"]*)")?(?=[\s>])/g)].map((m) => [m[1], m[2] ?? ''])), rest: html.slice(end), cut: said.includes('…'), words: solid(said.replace(/…[^]*/, '')) };
  };
  const was = read(clean(w.excerpt)), all = () => [...document.getElementsByTagName(w.tag)];
  const fits = (el, moved = false) => {
    const is = read(clean(el.outerHTML)), shown = solid(el.innerText ?? '');
    const reads = was.cut || !was.open ? [is.words, shown].some((t) => t.startsWith(was.words)) : was.words === is.words;
    // How it looks (class, style) can change while it stays the same one: a field somebody was in has another class.
    // (Only on one side: beyond where the excerpt was cut off, or, in another build, a bare mark of the styles.)
    const same = (skip) => [...new Set([...was.at.keys(), ...is.at.keys()])].every((k) => skip.includes(k) || was.at.get(k) === is.at.get(k)
      || (!was.open && !was.at.has(k)) || (built && was.at.has(k) !== is.at.has(k) && !(was.at.get(k) || is.at.get(k))));
    const LOOKS = ['class', 'style'];
    if (was.words) return reads || (built && !moved && same(but));
    // Nothing to read on it: then everything else it says has to agree.
    if (is.words && shown && !built) return false;
    // (A repair can put a name inside it.)
    if (built) return same([...LOOKS, ...but]);
    const inside = (t) => t.replace(/\s(class|style)="[^"]*"/g, '');
    if (!was.cut && was.open && inside(was.rest) !== inside(is.rest)) return false;
    if (same([])) return true;
    // Only its looks are other ones: it changed where it stands, unless the one we look for stands somewhere else on the page.
    return same(LOOKS) && !all().some((e) => e !== el && read(clean(e.outerHTML)).open === was.open);
  };
  if (!built) return fits(there) ? there : null;
  const l = all(), nth = w.nth?.[1] === l.length ? l[w.nth[0]] : null, one = [nth, there?.localName === w.tag ? there : null].find((e) => e && fits(e));
  if (one) return one;
  // (Looked for on the whole page it has to say what it said: a text without attributes is like any other.)
  const others = l.filter((e) => fits(e, true));
  return others.length === 1 ? others[0] : null;
};

/** A function in the page that looks elements up: fn(here, arg), where here(place, how) is HERE. */
export const inPage = (page, fn, arg = null) => page.evaluate(`(${fn})(${HERE}, ${JSON.stringify(arg)})`);
/** In page, for inPage: the CSS path of each of these elements, null where it is not found. l: [[place, how]]. */
export const PATHS = (here, l) => l.map(([place, how]) => {
  const e = here(place, how ?? {}), steps = [];
  for (let x = e; x && x !== document.documentElement; x = x.parentElement) steps.unshift(`:nth-child(${[...x.parentElement.children].indexOf(x) + 1})`);
  return e && [':root', ...steps].join(' > ');
});
export const MISSING = 'it was not found on a fresh load: something else stands in its place, or nothing';
