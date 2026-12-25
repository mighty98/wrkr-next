// What a page is made of: the parts it holds from top to bottom, its headings, and where each is written. A finding about the
// whole page stands on <html>, and there is nothing to repair there. And the test for the main part: the check sees that there
// is one, not that it holds the right things. So a second reader, who gets only what the parts say, picks those the page is
// there for, and the repaired page is asked whether its main part holds these and none of the others.

/** In page: { title, address, within, parts, headings }, an element with the marks it carries (`on`: marks.js marksOn). */
export const PARTS = (on) => {
  const words = (e) => (e.innerText ?? '').replace(/\s+/g, ' ').trim();
  const seen = (e) => { const b = e.getBoundingClientRect(); return e.checkVisibility({ visibilityProperty: true }) && (b.width * b.height > 0 || !!words(e)); };
  const it = (e) => ({ tag: e.localName, role: e.getAttribute('role'), marks: on(e) }), under = (e) => [...e.children].filter(seen);
  const within = [];
  let parts = under(document.body);
  // (A box that holds one box and nothing else is only the way to it.)
  while (parts.length === 1 && under(parts[0]).length) { within.push(it(parts[0])); parts = under(parts[0]); }
  return {
    title: document.title, address: location.pathname + location.hash, within,
    parts: parts.map((e) => ({ ...it(e), text: words(e), holds: ['img, svg, canvas, video', 'button, [role="button"]', 'a[href]', 'input, select, textarea'].map((s) => e.querySelectorAll(s).length) })),
    headings: [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')].filter(seen).map((e) => ({ ...it(e), level: Number(e.getAttribute('aria-level')) || Number(e.localName[1]) || null, text: words(e).slice(0, 120) })),
  };
};

const says = (p, room) => {
  const n = p.holds.map((k, i) => k && `${k} ${['picture', 'button', 'link', 'field'][i]}${k === 1 ? '' : 's'}`).filter(Boolean).join(', ');
  return `${p.text ? `"${p.text.slice(0, room)}${p.text.length > room ? ' …' : ''}"` : 'no words'}${n ? ` (${n})` : ''}`;
};
const at = (p) => (p.at.length ? p.at.map((x, i) => `${i ? 'used as' : 'written as'} <${x.tag}> at ${x.path}:${x.line}`).join(', ') : 'nobody knows where it is written: the framework or a library made it');

/** The page in words, for whoever writes the repair. */
export const pageText = (key, page, { headings }) => (headings
  ? [`Headings of ${key}, in order:`, ...page.headings.map((h) => `- level ${h.level ?? '?'}: "${h.text}", ${at(h)}`)]
  : [`What ${key} holds, from top to bottom:`, ...page.within.map((p) => `inside <${p.tag}>, ${at(p)}`), ...page.parts.map((p, i) => `${i + 1}. <${p.tag}>${p.role ? ` role="${p.role}"` : ''}, ${at(p)}: ${says(p, 160)}`)]).join('\n');

/** The places a repair may touch. */
export const placesIn = (page, { headings }) => (headings ? page.headings : [...page.within, ...page.parts]).flatMap((p) => p.at);

// (The words of the HTML standard for what does not belong in <main>.)
const PICK = `You get the parts a web page is made of, from top to bottom, with what each of them says. Which of them hold what this page is there for?

- Leave out what the pages of a site repeat: links to get around, copyright, the logo, a search for the whole site.
- It can be one part or several. Answer with their numbers, like "2" or "2, 3", or "none" when what you see does not tell.`;

/** The question for one page, or a text, why nobody can be asked. `right`: { ok, main: { page, held, out } }. */
export function partsRequest(key, page, schema) {
  if (!page) return `${key} was not opened with marks in it`;
  if (page.parts.length < 2) return `${key} is one single part: nothing to leave out`;
  return {
    request: { system: PICK, schema: schema('the numbers of the parts, or "none"'), maxTokens: 1000, effort: 'low', user: `Page "${page.title}", address ${page.address}.\n\n${page.parts.map((p, i) => `${i + 1}. ${says(p, 500)}`).join('\n')}` },
    wrong: (r) => { const no = (String(r?.answer ?? '').match(/\d+/g) ?? []).find((n) => !page.parts[Number(n) - 1]); return no ? `there is no part ${no}, the last one is ${page.parts.length}` : null; },
    right: (r) => {
      const n = new Set((String(r?.answer ?? '').match(/\d+/g) ?? []).map(Number)), text = (l) => l.map((p) => p.text).filter(Boolean), held = page.parts.filter((_, i) => n.has(i + 1)), out = page.parts.filter((_, i) => !n.has(i + 1));
      const ok = held.length > 0 && n.size === held.length && held.every((p) => p.text);
      return { ok, said: r?.answer || 'nothing', why: r?.why ?? '', main: { page: key, held: text(held), out: text(out) } };
    },
    no: (x) => (/\d/.test(x.said) ? `on ${key} a second reader picked parts without words (${x.said}), which cannot be found again after the repair` : `a second reader could not say which part of ${key} it is there for: ${x.why}`),
  };
}

/** In page, repaired: what is wrong with its main part, or null. */
export const MAIN_NOW = ({ held, out }) => {
  const words = (e) => (e.innerText ?? '').replace(/\s+/g, ' ').trim(), short = (t) => `"${t.slice(0, 60)}"`;
  const mains = [...document.querySelectorAll('main, [role="main"]')].filter((e) => e.checkVisibility({ visibilityProperty: true }));
  if (mains.length !== 1) return `it has ${mains.length} main parts`;
  const inside = new Set([mains[0], ...mains[0].querySelectorAll('*')].map(words)), less = held.find((t) => !inside.has(t)), more = out.find((t) => inside.has(t));
  return less ? `its main part does not hold ${short(less)}` : more ? `its main part also holds ${short(more)}` : null;
};
