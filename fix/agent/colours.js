// Which of a project's colours belongs to a text is a question of meaning: what the names say, what each is used for, what
// stands around the text. No rule of ours answers it. The model that writes the edit chooses one; a second reader, who is not
// told which, sees the place with every colour it could get and chooses too. Where the two come to the same, it is applied.
import { inPage, MISSING, placeOf } from '../../cli/find.js';
import { openKey } from '../prove.js';
import { isLarge } from '../fixers.js';
import { nearestPassing, parseColor, ratio, seenOn, toHex } from '../color.js';
import { letter, lot } from './names.js';

const text = { type: 'string' };

// A sign that is no text (engine/render-checks.js says which), and hard to see: a fault when it tells something, none when it only decorates. That the check cannot say.
const SIGN = `A web app shows a sign: something other than a letter or a digit, or a letter that stands for a shape on a control that is read out by another name. It is hard to see against what is behind it. You see the place, and what is written around the sign. Somebody who does not see the sign: do they miss something?

- "yes" when the sign tells something the words around it do not say: a state, a direction, what a control does, that something is chosen.
- "no" when it only decorates, or the words beside it say the same.
- "cannot tell" when the place does not show which.`;
export const SIGN_SCHEMA = { type: 'object', additionalProperties: false, required: ['tells', 'why'], properties: { tells: { type: 'string', enum: ['yes', 'no', 'cannot tell'] }, why: { ...text, description: 'one short sentence: what is missed, or what says the same' } } };
export const signRequest = (t) => {
  const f = t.findings[0];
  return { system: SIGN, schema: SIGN_SCHEMA, maxTokens: 1000, effort: 'low', images: [t.live.image],
    user: [`The sign: ${f.evidence.excerpt.slice(0, 300)}`, `Measured on the pixels: contrast ${f.measure.is}:1, where a text needs ${f.measure.needs}:1. Its colour: ${f.evidence.styles?.color}.`, aroundText(t.live.around), t.live.aria ? `What a screen reader gets there:\n${t.live.aria}` : '', '\nThe attached picture shows the place. Does somebody who does not see the sign miss something?'].filter(Boolean).join('\n') };
};

export const BELONGS_SCHEMA = { type: 'object', additionalProperties: false, required: ['belongs', 'why'], properties: { belongs: { ...text, description: 'the letter of the colour, or "none"' }, why: { ...text, description: 'one short sentence' } } };

const BELONGS = `You choose the colour of a text in a web app. The one it has is too close to what is behind it: many people cannot read it. You see the place as it is, with a red line around the text, and then the same place with each colour the text could get. You also get the names the project has for its colours, and where it uses them.

Which one belongs to this text?
- The name of a colour says what it is meant for, and where it is used shows it. A date that steps back beside a title still has to step back; a link still has to look like the links around it.
- Where several would do, the one that changes least of what the text says by its looks.
- "none" when no colour here belongs to it, or only somebody who knows the app can say.`;

/** In page, of the element of a finding (cli/find.js inPage): what stands around it, up to the first part of the page that has other text too. */
export const AROUND = (here, place) => {
  const el = here(place);
  if (!el) return null;
  const own = el.innerText?.trim() ?? '';
  let box = el;
  while (box.parentElement && box !== document.body && (box.innerText?.trim() ?? '') === own) box = box.parentElement;
  const kinds = new Map(), walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const e = n.parentElement, said = n.data.replace(/\s+/g, ' ').trim();
    if (!said || !e.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })) continue;
    const cs = getComputedStyle(e), k = [cs.color, cs.fontSize, cs.fontWeight, el.contains(e)].join();
    if (!kinds.has(k)) kinds.set(k, { text: said.slice(0, 80), tag: e.localName, color: cs.color, size: cs.fontSize, weight: cs.fontWeight, it: el.contains(e) });
  }
  const depth = (() => { let n = 0; for (let e = el; e !== box; e = e.parentElement) n++; return n; })();
  return { up: depth, texts: [...kinds.values()] };
};
export const aroundText = (a) => (a?.texts.length > 1 ? `What stands around it (one of each kind): ${a.texts.map((t) => `${t.it ? 'the text itself, ' : ''}<${t.tag}> "${t.text}" ${toHex(parseColor(t.color))}, ${t.size}${t.weight === '400' ? '' : `, weight ${t.weight}`}`).join('; ')}.` : '');

/**
 * The colours a text could get: the project's own that hold there and can be read on what is behind it, those that look the same
 * as one, and one new colour: `now` when that is none of them, else the nearest to the old one. [{ color, names: [{ name, where }] }]
 */
export function choices(f, ctx, now) {
  const st = f.evidence?.styles ?? {}, bg = ctx.probe(f)?.bg, own = parseColor(st.color), target = isLarge(st) ? 3 : 4.5;
  if (!bg || !own) return [];
  const by = new Map();
  for (const t of ctx.colours(f)) if (ratio(seenOn(t.color, bg), bg) >= target) { const k = toHex(t.color), c = by.get(k) ?? { color: t.color, names: [] }; c.names.push({ name: t.name, where: ctx.where(t.name) }); by.set(k, c); }
  const fresh = by.has(toHex(now)) ? nearestPassing(seenOn(own, bg), bg, target)?.color : now;
  if (fresh && !by.has(toHex(fresh))) by.set(toHex(fresh), { color: fresh, names: [] });
  return [...by.values()];
}

const same = (a, b) => ['r', 'g', 'b'].every((k) => Math.abs(a[k] - b[k]) <= 1);

/** The question for the second reader, and right(answer): did it choose the colour that was written? */
export function belongsRequest({ task, options, now, around, picture }) {
  const f = task.findings[0], list = lot(options, task.id, (o) => toHex(o.color));
  return {
    list,
    request: { system: BELONGS, schema: BELONGS_SCHEMA, maxTokens: 1500, effort: 'medium', images: [picture].filter(Boolean),
      user: [`The text: ${f.evidence.excerpt.slice(0, 300)}`, `Its colour now: ${f.evidence.styles.color}.`, aroundText(around), '\nThe colours it could get:',
        ...list.map((o, i) => `${letter(i)}. ${toHex(o.color)}: ${o.names.length ? o.names.map((n) => `\`${n.name}\`, ${n.where.length ? `used for ${n.where.slice(0, 6).join(', ')}${n.where.length > 6 ? ` and ${n.where.length - 6} more` : ''}` : 'used nowhere yet'}`).join('; also ') : 'a new colour, for this text'}`),
        '\nThe attached picture shows the place now and with each of them, under its letter. Which one belongs to this text?'].filter(Boolean).join('\n') },
    right(answer) {
      const said = String(answer?.belongs ?? 'none').trim().replace(/[.\s].*$/, '').toUpperCase(), o = list.find((_, i) => letter(i) === said);
      return { ok: !!o && list.length > 1 && same(o.color, now), of: list.length, chose: o ? `${toHex(o.color)}${o.names.length ? ` (${o.names.map((n) => `\`${n.name}\``).join(', ')})` : ', a colour of its own'}` : null, why: answer?.why ?? '' };
    },
  };
}

/**
 * One picture of a place as it is and with every colour, each under its letter: asks = [{ task, list }]; a picture is set on each
 * ask, or `none`, why there is no picture. All elements the task repairs on that page change together.
 */
export async function drawChoices(asks, { browser, serverUrl, viewport, states = null }) {
  for (const [key, l] of Map.groupBy(asks, (a) => a.task.findings[0].occurrences[0].page)) {
    let opened;
    try { opened = await openKey(browser, serverUrl, key, { viewport, states }); } catch (e) { for (const a of l) a.none = `its page could not be opened: ${e.message.split('\n')[0]}`; continue; }
    const { page, close } = opened;
    try {
      await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
      for (const a of l) {
        const at = a.task.findings.flatMap((f) => f.occurrences.filter((o) => o.page === key && o.path).map((o) => placeOf(f, o)));
        a.around = at.length ? await inPage(page, AROUND, at[0]) : null;
        if (!a.around) { a.none = MISSING; continue; }
        const clip = await inPage(page, (here, { at, up }) => {
          const els = at.map((x) => here(x)).filter(Boolean);
          let box = els[0]; for (let i = 0; i < up; i++) box = box.parentElement;
          els[0].scrollIntoView({ block: 'center' });
          const own = els.map((e) => e.getAttribute('style'));
          window.__wrkrPaint = (c) => els.forEach((e, i) => { if (c === null) { e.setAttribute('style', own[i] ?? ''); if (own[i] === null) e.removeAttribute('style'); } else if (c === 'now') { if (!i) e.style.setProperty('outline', '2px solid #e00000', 'important'); } else { e.style.removeProperty('outline'); if (c) e.style.setProperty('color', c, 'important'); else e.style.removeProperty('color'); } });
          const r = box.getBoundingClientRect(), x = Math.max(0, r.left), y = Math.max(0, r.top);
          return { x, y, width: Math.min(innerWidth, r.right) - x, height: Math.min(innerHeight, r.bottom) - y };
        }, { at, up: a.around.up });
        if (!(clip.width >= 1 && clip.height >= 1)) { a.none = 'nothing of the place is to be seen'; continue; }
        const shots = [];
        for (const [name, c] of [['now', 'now'], ...a.list.map((o, i) => [letter(i), toHex(o.color)])]) { await page.evaluate((x) => window.__wrkrPaint(x), c); shots.push([name, (await page.screenshot({ clip, type: 'png' })).toString('base64')]); }
        await page.evaluate(() => window.__wrkrPaint(null));
        const sheet = await browser.newPage({ viewport: { width: Math.ceil(clip.width) + 80, height: 200 } });
        try {
          await sheet.setContent(`<body style="margin:8px;background:#fff;font:bold 20px sans-serif">${shots.map(([n, d]) => `<div style="display:flex;gap:12px;margin:0 0 8px;border-top:1px solid #000"><b style="width:48px">${n}</b><img src="data:image/png;base64,${d}"></div>`).join('')}`);
          await sheet.waitForFunction(() => [...document.images].every((i) => i.complete));
          const buf = await sheet.screenshot({ fullPage: true, type: 'jpeg', quality: 85 }), size = await sheet.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
          a.picture = { data: buf.toString('base64'), mediaType: 'image/jpeg', width: size[0], height: size[1], what: 'the place now and with each colour' };
        } finally { await sheet.close(); }
      }
    } catch (e) { for (const a of l) if (!a.picture) a.none ??= `no picture of it could be taken: ${e.message.split('\n')[0]}`; } finally { await close(); }
  }
}
