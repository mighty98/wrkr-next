// The text of a picture. The check sees that one is there, not that it is right. So it is tried the way a reader meets it:
// somebody sees the page with the picture and without it, and says what is lost. Nothing: it needs no text. Something: it needs
// one, and a reader who gets only the text has to find the picture by it among the pictures of the page.
import { letter, lot } from './names.js';

const SHOW = 12; // pictures to pick from on one sheet, its own included: a limit of size, said in docs/HEURISTICS.md
export const PICTURE = new Set(['axe/image-alt', 'axe/svg-img-alt', 'axe/role-img-alt', 'wrkr/alt-is-filename', 'wrkr/alt-is-generic', 'wrkr/decorative-image-with-title']);

// In page: marks the pictures one source line draws, and the others that can be seen. (A path is the one the scan wrote down.)
const MARK = ({ paths, tag }) => {
  const at = (path) => { let el = document.documentElement; for (const i of path) el = el?.children[i]; return el?.localName === tag ? el : null; };
  const seen = (e) => { const b = e.getBoundingClientRect(); return b.width > 1 && b.height > 1 && e.checkVisibility?.({ visibilityProperty: true }) !== false; };
  const all = [...document.querySelectorAll('img, svg, [role="img"]')].filter((e) => seen(e) && !e.parentElement?.closest('svg, [role="img"]')), its = paths.map(at).filter((e) => e && all.includes(e));
  if (!its.length) return null;
  const looks = new Set(its.map((e) => e.currentSrc || e.outerHTML)).size;
  its.forEach((e, i) => e.setAttribute('data-wrkr-its', String(i)));
  const rest = all.filter((e) => !its.includes(e));
  rest.forEach((e, i) => e.setAttribute('data-wrkr-other', String(i)));
  its[0].scrollIntoView({ block: 'center' });
  const control = its[0].closest('a[href], button, [role="button"], [role="link"]');
  return { title: document.title, address: location.pathname + location.hash, nth: all.indexOf(its[0]) + 1, of: all.length, others: rest.length, looks, control: !!control && !control.innerText.trim() };
};

/** What the readers need of a task's pictures, from the page as it is: { title, ..., with, without, sheet, which } or { none }. */
export async function picturesOf(page, browser, { paths, tag, seed }) {
  const place = await page.evaluate(MARK, { paths, tag });
  if (!place) return { none: 'the picture could not be seen on the page' };
  const size = page.viewportSize(), shot = async (what) => ({ data: (await page.screenshot({ type: 'jpeg', quality: 70 })).toString('base64'), mediaType: 'image/jpeg', ...size, what });
  const hide = (on) => page.evaluate((x) => document.querySelectorAll('[data-wrkr-its]').forEach((e) => { if (x) e.style.setProperty('visibility', 'hidden', 'important'); else e.style.removeProperty('visibility'); }), on);
  try {
    const seen = await shot('the part of the page it is in');
    await hide(true);
    const without = await shot('the same part without it').finally(() => hide(false));
    const others = lot([...Array(place.others).keys()], `${place.address}${seed}`, String).slice(0, SHOW - 1), list = lot(['its', ...others], seed, String), pics = [];
    for (const k of list) { const buf = await page.locator(k === 'its' ? '[data-wrkr-its="0"]' : `[data-wrkr-other="${k}"]`).screenshot({ type: 'png', timeout: 3000 }).catch(() => null); if (buf) pics.push([k, buf.toString('base64')]); }
    const sheet = pics.length > 1 && pics.some(([k]) => k === 'its') ? await draw(browser, pics) : null;
    return { ...place, with: seen, without, sheet, which: pics.findIndex(([k]) => k === 'its'), pictures: pics.length };
  } finally { await page.evaluate(() => document.querySelectorAll('[data-wrkr-its], [data-wrkr-other]').forEach((e) => { e.removeAttribute('data-wrkr-its'); e.removeAttribute('data-wrkr-other'); })).catch(() => {}); }
}

async function draw(browser, pics) {
  const p = await browser.newPage({ viewport: { width: 720, height: 200 } });
  try {
    // (On grey: a white picture on white, or a black one on black, would be an empty place.)
    await p.setContent(`<body style="margin:8px;background:#bbb;font:bold 20px sans-serif;display:grid;grid-template-columns:repeat(3,1fr);gap:12px">${pics.map(([, d], i) => `<div style="border:1px solid #000;padding:6px"><b>${letter(i)}</b><br><img src="data:image/png;base64,${d}" style="max-width:200px;max-height:200px"></div>`).join('')}</body>`);
    await p.waitForFunction(() => [...document.images].every((i) => i.complete));
    const buf = await p.screenshot({ fullPage: true, type: 'jpeg', quality: 80 }), height = await p.evaluate(() => document.documentElement.scrollHeight);
    return { data: buf.toString('base64'), mediaType: 'image/jpeg', width: 720, height };
  } finally { await p.close(); }
}

const LOSE = `You get the same part of a web page twice: first with a picture, then without it. You say what somebody who gets only the second one does not learn.

- What the words on the page say as well is not lost, and neither is what is only there to look good.
- Answer "nothing" when nothing is lost. Else say in a few words what is.`;
const FIND = `Somebody who cannot see a web page hears a text in place of a picture. You get that text and pictures of the page, each with a letter. Which picture does the text stand for? When it fits two equally well, or none, answer "none".`;

/** The questions for what was written ({ alt, 'aria-label', 'aria-hidden', title }, see fields.js), or a text, why nobody can be asked. */
export function pictureRequests(wrote, seen, schema) {
  if (!seen) return 'the picture could not be found again on the page';
  if (seen.none) return seen.none;
  if (seen.control) return 'it is all a control shows, so its text has to say what the control does';
  const text = wrote['aria-hidden'] === 'true' ? '' : wrote.alt ?? wrote['aria-label'];
  if (text === undefined || wrote.title) return 'the edit does not say plainly which text the picture gets';
  if (text && seen.looks > 1) return `this line shows ${seen.looks} different pictures on the page, and one text cannot be right for all of them`;
  if (text && !seen.sheet) return 'it is the only picture on the page: nothing to take it for instead';
  const say = (r) => String(r?.answer ?? '').trim(), head = `Page "${seen.title}", address ${seen.address}. Picture ${seen.nth} of ${seen.of}.`, ask = (system, user, says, images) => ({ system, schema: schema(says), user, maxTokens: 1000, effort: 'low', images });
  const lose = { request: ask(LOSE, `${head}\n\nThe first image shows it with the picture, the second without. What is lost?`, 'what is lost, or "nothing"', [seen.with, seen.without]),
    right: (r) => ({ ok: !!say(r) && /^nothing\b/i.test(say(r)) === !text, said: say(r) || 'nothing at all', why: r?.why ?? '' }),
    no: (x) => (text ? `a second reader, who saw the page with and without it, misses nothing: ${x.why}` : `a second reader, who saw the page with and without it, misses something: ${x.said}`) };
  if (!text) return [lose];
  return [lose, { of: seen.pictures, request: ask(FIND, `${head.replace(/ Picture .*/, '')}\n\nThe text: "${text}"`, 'the letter of the picture, or "none"', [seen.sheet]),
    right: (r) => ({ ok: say(r).replace(/[.\s].*$/, '').toUpperCase() === letter(seen.which), said: say(r) || 'nothing', why: r?.why ?? '' }),
    no: (x) => `a reader who got only the text did not find the picture by it among ${seen.pictures}: ${x.why}` }];
}
