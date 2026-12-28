// Which pages of the app use the changed code? Those are the ones to walk on. Where the code does not say it, the app's
// own links are followed until it is seen.
//
// Read in is not at work: an app in one bundle reads every page's code on every page, and a list that is empty shows
// nothing of the code that draws it. So there are two ends of this. As long as no page has read the changed code in, every
// link is followed, for without such a page nothing at all is checked. When one has, but it did not work there, it goes on
// only while there is something new: a button, a field or a link in a place where no page before had one (a hundred goods
// have one page), or a kind of address nobody has seen yet.

/** The kind of an address: what comes before its last part, and what it is asked with. (Only for which one comes first, and for what is new.) */
const kindOf = (p) => { const [path, query = ''] = p.split('?'); return `${path.slice(0, path.lastIndexOf('/'))}?${[...new URLSearchParams(query).keys()].sort()}`; };

/**
 * opened: Map address -> page as it was loaded, { outline: { places, sameOrigin }, change: { files, work } }; open(paths)
 * loads some and puts them there. first: the addresses to begin with. over(): is there no time left; at: so many at once.
 * told(n): it goes beyond the first ones, and n links are open.
 * Gives { using: those that read the changed code in, the ones where it worked first; left: links that were not followed;
 * end: why it ended before all were, or null }.
 */
export async function pagesUsing({ opened, open, first, over, told = () => {}, at = 4 }) {
  const reads = () => [...opened].filter(([, x]) => x?.change?.files.length).map(([p]) => p), works = () => reads().filter((p) => opened.get(p).change.work > 0);
  const links = () => [...new Set([...opened.values()].flatMap((x) => x?.outline?.sameOrigin ?? []))].filter((p) => !opened.has(p));
  const known = new Set(), kinds = new Set(), many = new Map();
  /** Did these bring something nobody has seen? */
  const news = (paths) => { let some = false; for (const p of paths) for (const [set, l] of [[known, opened.get(p)?.outline?.places ?? []], [kinds, [kindOf(p)]]]) for (const x of l) if (!set.has(x)) { set.add(x); some = true; } return some; };
  const get = async (paths) => { await open(paths); for (const p of paths) many.set(kindOf(p), (many.get(kindOf(p)) ?? 0) + 1); return news(paths); };
  await get(first.filter((p) => !opened.has(p)));
  news([...opened.keys()]);
  let end = null;
  if (!works().length && links().length) told(links().length);
  for (let next = links(); !works().length && next.length; next = links()) {
    if (over()) { end = 'time'; break; }
    // of the kind least was opened of, first
    const some = [], n = new Map(many);
    for (; some.length < at && next.length;) { const p = next.reduce((a, b) => ((n.get(kindOf(b)) ?? 0) < (n.get(kindOf(a)) ?? 0) ? b : a)); some.push(p); n.set(kindOf(p), (n.get(kindOf(p)) ?? 0) + 1); next = next.filter((x) => x !== p); }
    if (!(await get(some)) && reads().length) { end = 'nothing new'; break; }
  }
  const w = works();
  return { using: [...w, ...reads().filter((p) => !w.includes(p))], left: w.length ? [] : links(), end: w.length ? null : end };
}
