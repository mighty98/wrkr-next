// Tasks and their context packs.
//
// Group: one task per (source line x rule), and for a colour per line that sets it. One component line renders many
// instances (every row of a list, every page that shows it); one fix there
// covers all of them.
//
// Context pack (target 2-4k input tokens), per task:
//   - the component source around the line, numbered; the CSS rules that
//     target the element for style rules; the texts this component uses, in
//     every language, when new text must go through i18n
//   - the element's accessibility-snapshot excerpt and a screenshot crop,
//     from the running app
//   - the rendered markup and what the checker said
//   - the deterministic fixer's advice (why it was not automatic)
// The WCAG criterion, the recipe and the repo conventions are in the stable
// prefix (prompts.js), not here.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { inPage, MISSING, placeOf } from '../../cli/find.js';
import { openKey } from '../prove.js';
import { selectorTargets } from '../css.js';
import { lineOf } from '../source.js';
import { familyOf, isLarge } from '../fixers.js';
import { nearestPassing, parseColor, ratio, luminance, sameTint, seenOn, toHex } from '../color.js';
import { textWindows } from './texts.js';
import { recipeFor } from './recipes.js';
import { AROUND, aroundText } from './colours.js';
import { FIELDS } from './fields.js';
import { pageText, placesIn } from './parts.js';
import { LOOK, PICTURE, picturesOf } from './pictures.js';

export const STYLE_FAMILIES = new Set(['contrast', 'target', 'focus']);
export const TEXT_FAMILIES = new Set(['name', 'label', 'alt']);
const AROUND_PLACE = 6; // lines shown on both sides of a place the page's parts are written at

// Findings the deterministic fixers did not fix, grouped by where they are written.
export function groupTasks(report, fixes, ctx) {
  const byKey = new Map();
  const skipped = [];
  for (const fx of fixes) {
    if (fx.mode === 'auto') continue;
    const f = report.findings.find((x) => x.fingerprint === fx.fingerprint);
    // (A contrast nobody could measure on the pixels gives a reader nothing to go by. A sign that was measured does: signs in index.js.)
    const sign = familyOf(f.rule) === 'contrast' && f.kind === 'review';
    if (sign && !f.measure?.sign) { skipped.push({ fingerprint: f.fingerprint, rule: f.rule, why: 'its contrast could not be measured' }); continue; }
    if (fx.noFault || (fx.family === 'reach' && !ctx.reach?.(f)?.fault)) { skipped.push({ fingerprint: f.fingerprint, rule: f.rule, why: fx.noFault ? 'no fault: the keyboard gets to it, or to one that does the same' : 'whether the keyboard misses something there is not known' }); continue; }
    if (!recipeFor(f.rule) && !fx.drop) { skipped.push({ fingerprint: f.fingerprint, rule: f.rule, why: 'no recipe for this rule' }); continue; }
    const m = ctx.locate(f);
    if (m.status !== 'mapped') { skipped.push({ fingerprint: f.fingerprint, rule: f.rule, why: `source ${m.status}: ${m.reason}` }); continue; }
    // (A colour is repaired where it is written: elements that take it from one line are one task, wherever they stand.)
    const col = familyOf(f.rule) === 'contrast' ? ctx.colour?.(f) : null, key = `${col?.decl ? `${col.sheet.rel}:${col.decl.start}` : `${m.rel}:${m.line}`}\u0000${f.rule}${sign ? ' sign' : ''}`;
    const t = byKey.get(key) ?? { id: `${m.rel}:${m.line} ${f.rule}${sign ? ' (sign)' : ''}`, sign, rule: f.rule, family: familyOf(f.rule), rel: m.rel, line: m.line, m, findings: [], det: [] };
    t.findings.push(f);
    t.det.push(fx);
    byKey.set(key, t);
  }
  const tasks = [...byKey.values()];
  for (const t of tasks) {
    t.instances = t.findings.reduce((n, f) => n + f.occurrences.length, 0);
    t.pages = [...new Set(t.findings.flatMap((f) => f.occurrences.map((o) => o.page)))];
  }
  return { tasks, skipped };
}

// Live facts per task from the running app: the accessibility-snapshot
// excerpt around the element and a screenshot of the element itself (for an
// image: the image, which alt text is written from).
export async function probeTasks(tasks, serverUrl, viewport, reportDir, states = null) {
  const browser = await chromium.launch(launchOptions());
  try {
    // (By page key: a finding in an explored state is probed in that state's world.)
    const byKey = new Map();
    for (const t of tasks) { const k = t.findings[0].occurrences[0].page; byKey.set(k, [...(byKey.get(k) ?? []), t]); }
    for (const [key, ts] of byKey) {
      let opened = null;
      try {
        opened = await openKey(browser, serverUrl, key, { viewport, states });
        const { page } = opened;
        for (const t of ts) {
          const f = t.findings[0];
          t.live = {};
          try {
            const place = placeOf(f, f.occurrences[0]);
            const found = await inPage(page, (here, place) => {
              const el = here(place);
              document.querySelectorAll('[data-wrkr-agent]').forEach((e) => e.removeAttribute('data-wrkr-agent'));
              if (!el) return false;
              el.setAttribute('data-wrkr-agent', 'el');
              (el.parentElement ?? el).setAttribute('data-wrkr-agent', el.parentElement ? 'parent' : 'el');
              el.scrollIntoView({ block: 'center' });
              return true;
            }, place);
            if (!found) { t.live.note = MISSING; continue; }
            t.live.aria = (await page.locator('[data-wrkr-agent="parent"]').first().ariaSnapshot({ timeout: 3000 }).catch(() => '')).slice(0, 1200);
            // (Contrast: the text's colour and its links', which a darker text may bring within 3:1 of.)
            if (PICTURE.has(t.rule)) t.live.picture = await picturesOf(page, browser, { places: t.findings.flatMap((x) => x.occurrences.filter((o) => o.page === key && o.path).map((o) => placeOf(x, o))), seed: t.id }).catch((e) => ({ none: e.message.split('\n')[0] }));
            if (t.family === 'contrast') t.live.around = await inPage(page, AROUND, place).catch(() => null);
            if (t.family === 'contrast') t.live.links = await page.evaluate(() => {
              const el = document.querySelector('[data-wrkr-agent="el"]');
              const links = [...el.querySelectorAll('a[href]')].slice(0, 6);
              return links.length ? { text: getComputedStyle(el).color, links: links.map((a) => ({ name: (a.textContent ?? '').trim().slice(0, 40), color: getComputedStyle(a).color, underline: /underline/.test(getComputedStyle(a).textDecorationLine) })) } : null;
            }).catch(() => null);
            // (Target size and focus: the stylesheet rules that set the property on the element or the nearest ancestor
            // that sets it, the cascade's winner first. Which one sets the colour, the browser said itself: places.js. Of a contrast: the
            // rules that paint what is behind the text, for that can be what has to change.)
            if (STYLE_FAMILIES.has(t.family)) t.live.setBy = await page.evaluate(([props, behind]) => {
              const spec = (sel) => { const s = sel.replace(/::?[\w-]+(\([^)]*\))?/g, (m) => (m.startsWith('::') ? ' x' : ' .x')); return [(s.match(/#[\w-]+/g) ?? []).length, (s.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length, (s.match(/(^|[\s>+~])[a-z][\w-]*/gi) ?? []).length]; };
              const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
              const rules = [];
              const walk = (list) => { for (const r of list) { if (r.cssRules && !r.selectorText) { try { walk(r.cssRules); } catch {} } else if (r.selectorText) rules.push(r); } };
              for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch {} }
              const has = (r) => props.map((x) => r.style.getPropertyValue(x)).find(Boolean), clear = (e) => /^(transparent|rgba\(.*, 0\))$/.test(getComputedStyle(e).backgroundColor);
              for (let el = document.querySelector('[data-wrkr-agent="el"]'), depth = 0; el && (behind || depth < 6); el = el.parentElement, depth++) {
                if (behind && clear(el)) continue;
                const hits = [];
                rules.forEach((r, i) => {
                  if (!has(r)) return;
                  for (const sel of r.selectorText.split(',')) { try { if (el.matches(sel.trim())) hits.push({ selector: r.selectorText, matched: sel.trim(), spec: spec(sel.trim()), i, value: has(r) }); } catch {} }
                });
                if (behind && !hits.length) return null; // (a style of its own, or nobody's)
                if (hits.length) return { depth, rules: hits.sort((a, b) => cmp(b.spec, a.spec) || b.i - a.i).slice(0, 3).map(({ selector, value }) => ({ selector, value })) };
              }
              return null;
            }, t.family === 'contrast' ? [['background-color', 'background'], true] : [[t.family === 'focus' ? 'outline' : 'min-height'], false]).catch(() => null);
            const el = page.locator('[data-wrkr-agent="el"]').first();
            const box = await el.boundingBox();
            if (box && box.width > 1 && box.height > 1) {
              const pad = t.family === 'alt' ? 0 : 24;
              const clip = { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: Math.min(box.width + 2 * pad, 640), height: Math.min(box.height + 2 * pad, 480) };
              // (Under a welcome or a question about cookies the picture is one of that: it is the same without the element.)
              const shot = () => page.screenshot({ clip, type: 'png' }), hide = (x) => el.evaluate((e, x) => { if (x) { window.__wrkrOwn = e.getAttribute('style'); e.style.setProperty('visibility', 'hidden', 'important'); } else { e.setAttribute('style', window.__wrkrOwn ?? ''); if (window.__wrkrOwn === null) e.removeAttribute('style'); } }, x);
              const as = await shot(); await hide(true); const without = await shot().finally(() => hide(false));
              if (as.equals(without)) { t.live.under = true; continue; }
              const buf = await page.screenshot({ clip, type: 'jpeg', quality: 70 });
              t.live.image = { data: buf.toString('base64'), mediaType: 'image/jpeg', width: Math.round(clip.width), height: Math.round(clip.height), what: t.family === 'alt' ? 'the image itself, as rendered' : 'the element with 24px around it' };
            }
          } catch (e) { t.live.note = `probe failed: ${e.message.split('\n')[0]}`; }
        }
      } catch (e) {
        for (const t of ts) t.live ??= { note: `page did not load: ${e.message.split('\n')[0]}` };
      } finally { await opened?.close(); }
    }
    await probePlaces(tasks, (key) => openKey(browser, serverUrl, key, { viewport, states }));
  } finally { await browser.close(); }
  // No live crop: the scan's own element screenshot.
  for (const t of tasks) {
    if (t.live?.image || t.live?.under) continue;
    const shot = t.findings[0].evidence.screenshot && join(reportDir, t.findings[0].evidence.screenshot);
    if (shot && existsSync(shot)) (t.live ??= {}).image = { data: readFileSync(shot).toString('base64'), mediaType: 'image/jpeg', width: 300, height: 200, what: 'the scan\'s screenshot of the element' };
  }
}

// What is written about a field, a language or a picture goes to every place its line draws, so every one is looked at: t.live.places =
// [{ page, seen }], seen null where it could not be. (On a page that has it as loaded, its explored states are the same element.)
async function probePlaces(tasks, open) {
  const spots = tasks.filter((t) => ['label', 'autocomplete', 'lang'].includes(t.family) || PICTURE.has(t.rule)).flatMap((t) => {
    const plain = new Set(t.pages.filter((p) => !p.includes(' @')));
    return ((t.live ??= {}).places = t.findings.flatMap((f) => f.occurrences.filter((o) => !o.page.includes(' @') || !plain.has(o.page.split(' @')[0])).map((o) => ({ page: o.page, place: placeOf(f, o), seen: null })))).map((s) => ({ s, what: PICTURE.has(t.rule) ? LOOK : FIELDS }));
  });
  for (const [key, l] of Map.groupBy(spots, (x) => x.s.page)) {
    let opened = null;
    try {
      opened = await open(key);
      for (const { s, what } of l) s.seen = await inPage(opened.page, what, s.place).catch(() => null);
    } catch { /* the page did not load: not seen */ } finally { await opened?.close(); }
  }
  for (const t of tasks) if (t.live?.picture && t.live.places) Object.assign(t.live.picture, { looks: new Set(t.live.places.map((x) => x.seen).filter(Boolean)).size, places: t.live.places.length, unseen: t.live.places.filter((x) => !x.seen).length });
}

const numbered = (text, from, to) => text.split('\n').slice(from - 1, to).map((l, i) => `${String(from + i).padStart(4)}| ${l}`).join('\n');

// Contrast: the app's own colours first. The tokens that pass on the measured
// background and are the same colour, lighter or darker (another colour that
// passes changes what the text looks like: grey text turned green), and the theme block where
// a new token belongs when none does (a window: the model may add one there).
function themeColours(f, ctx, bg, windows) {
  const out = [];
  const st = f.evidence?.styles ?? {};
  const own = parseColor(st.color), fg = own && bg ? seenOn(own, bg) : own;
  const target = isLarge(st) ? 3 : 4.5;
  // (Those that hold at this element, with their value there: a name given under another part of the page is nothing here.)
  const tokens = ctx.colours(f).map((o) => ({ name: o.name, o }));
  if (bg && tokens.length) {
    const near = (t) => (fg ? Math.abs(luminance(t.o.color) - luminance(fg)) : 0);
    const pass = tokens.map((t) => ({ ...t, r: ratio(t.o.color, bg) })).filter((t) => t.r >= target).sort((a, b) => near(a) - near(b)), list = (l) => l.slice(0, 6).map((t) => `${t.name} = ${t.o.original} (${t.r.toFixed(2)}:1, used for ${ctx.where(t.name).slice(0, 6).join(', ') || 'nothing yet'})`).join('; ');
    const same = fg ? pass.filter((t) => sameTint(fg, t.o.color)) : [], other = pass.filter((t) => !same.includes(t)), best = fg && nearestPassing(fg, bg, target);
    out.push(same.length ? `Colour tokens that are ${toHex(fg)} lighter or darker and reach ${target}:1 on this background (nearest first): ${list(same)}`
      : `No colour token that is ${fg ? toHex(fg) : 'this colour'} lighter or darker reaches ${target}:1 on this background: add one in the theme block below${best ? `, with the nearest value that does: ${toHex(best.color)} (${best.ratio.toFixed(2)}:1)` : ''}.`);
    if (other.length) out.push(`Tokens of another colour that reach it: ${list(other)}. Take one of these only when this is the kind of text it is meant for.`);
  }
  // The block a new name goes into: where the one this text has its colour from is given, for that holds here; else the one with the most names.
  const from = Object.values(ctx.colour(f)?.tokens ?? {})[0];
  let best = from ? { sh: from.sheet, r: from.rule, n: 1 } : null;
  if (!best) for (const sh of ctx.sheets) for (const r of sh.rules) {
    const n = r.decls.filter((d) => d.prop.startsWith('--')).length;
    if (n && (!best || n > best.n)) best = { sh, r, n };
  }
  if (best) {
    const { sh, r } = best;
    const b = lineOf(sh.text, r.close).line;
    const a = Math.max(lineOf(sh.text, r.selStart).line, b - 40);
    if (!windows.some((w) => w.rel === sh.rel && w.from <= a && w.to >= b)) {
      windows.push({ rel: sh.rel, file: sh.file, from: a, to: b });
      out.push(`
--- ${sh.rel} lines ${a}-${b} (the theme's tokens; a new token goes here) ---
${numbered(sh.text, a, b)}`);
    }
  }
  return out;
}

// The source a task may touch: [{ rel, from, to }] (the plan must stay inside these windows).
export function contextPack(t, ctx, conv, { radius = 18 } = {}) {
  const f = t.findings[0];
  const text = t.m.text;
  const lines = text.split('\n').length;
  const tagEnd = lineOf(text, t.m.tag.end).line;
  const from = Math.max(1, t.line - radius), to = Math.min(lines, Math.max(tagEnd, t.line) + radius);
  const windows = [{ rel: t.rel, file: t.m.file, from, to }];
  const parts = [];
  parts.push(`Finding: ${f.rule} (${t.instances} instance(s) on ${t.pages.join(', ')})`);
  parts.push(`Checker says: ${(f.occurrences[0].details ?? []).map((d) => (typeof d === 'string' ? d : d.message ?? JSON.stringify(d))).join(' | ').slice(0, 500) || f.locator}`);
  parts.push(`Rendered element: ${f.evidence.excerpt.slice(0, 500)}`);
  parts.push(`Written at ${t.rel}:${t.line} ${t.m.drawn ? ', where the part of a library that draws it is used' : ''}.`);
  // (The same element on several pages: whether it is this line on each of them was seen, and a reader cannot know it.)
  const on = t.findings.flatMap((x) => ctx.locate(x).on ?? []), here = [...new Set(on.filter((x) => x.at).map((x) => x.page))], not = on.filter((x) => x.why && !here.includes(x.page));
  if (t.pages.length > 1 && here.length) parts.push(`Seen in the running app: this line draws it on ${here.join(', ')}.${not.length ? ` Where it is written on ${[...new Set(not.map((x) => x.page))].join(', ')} was not seen (${not[0].why}).` : ''}`);
  parts.push(`\n--- ${t.rel} lines ${from}-${to} ---\n${numbered(text, from, to)}`);

  if (t.family === 'structure') {
    const what = { headings: /head/.test(t.rule) }, open = t.pages.map((k) => [k, ctx.page(k)]).filter(([, p]) => p), near = new Map();
    for (const [k, p] of open) parts.push(`\n${pageText(k, p, what)}`);
    for (const p of open.flatMap(([, x]) => placesIn(x, what))) if (p.path !== t.rel || p.line < from || p.line > to) near.set(p.path, new Set([...near.get(p.path) ?? [], p.line]));
    for (const [rel, on] of near) {
      const file = join(ctx.root, rel), src = readFileSync(file, 'utf8'), last = src.split('\n').length, spans = [];
      for (const l of [...on].sort((a, b) => a - b)) { const a = Math.max(1, l - AROUND_PLACE), b = Math.min(last, l + AROUND_PLACE); if (spans.length && a <= spans.at(-1)[1] + 1) spans.at(-1)[1] = b; else spans.push([a, b]); }
      for (const [a, b] of spans) { windows.push({ rel, file, from: a, to: b }); parts.push(`\n--- ${rel} lines ${a}-${b} of ${last} ---\n${numbered(src, a, b)}`); }
    }
  }
  if (STYLE_FAMILIES.has(t.family)) {
    const el = ctx.element(f, t.m);
    const rules = [];
    // The rules that set the property (of a colour the one the browser named, else t.live.setBy, the winner first), then others that target the element.
    const norm = (s) => String(s).replace(/\s+/g, ' ').replace(/\s*([>+~,])\s*/g, '$1').trim();
    const winners = (t.live?.setBy?.rules ?? []).map((r) => norm(r.selector));
    const add = (sh, r, why) => {
      const a = lineOf(sh.text, r.selStart).line, b = lineOf(sh.text, r.close).line;
      if (b - a > 25 || rules.some((x) => x.rel === sh.rel && x.from === a)) return;
      rules.push({ rel: sh.rel, file: sh.file, from: a, to: b, text: numbered(sh.text, a, b), why });
    };
    const own = t.family === 'contrast' && ctx.colour(f);
    if (own?.rule) { add(own.sheet, own.rule, 'the rule that sets it, as the browser applies it'); for (const x of Object.values(own.tokens)) if (!x.rule.selector.includes(':root')) add(x.sheet, x.rule, `gives ${x.decl.prop} here`); }
    // The same name can get another value in another place (a dark theme): a new name beside it needs one there too.
    const elsewhere = new Map();
    for (const x of Object.values(own?.tokens ?? {})) for (const sh of ctx.sheets) for (const r of sh.rules) for (const d of r.decls) if (d.prop === x.decl.prop && !(sh.rel === x.sheet.rel && d.vStart === x.decl.vStart)) {
      const l = lineOf(sh.text, d.vStart).line, k = `${sh.rel}:${l}`;
      if (!elsewhere.has(k)) elsewhere.set(k, { rel: sh.rel, file: sh.file, from: Math.max(lineOf(sh.text, r.selStart).line, l - 1), to: Math.min(lineOf(sh.text, r.close).line, l + 1), sh, why: `\`${r.selector}\` gives ${d.prop} another value there` });
    }
    for (const w of winners) for (const sh of ctx.sheets) for (const r of sh.rules) if (r.selector !== '&' && norm(r.selector) === w) add(sh, r, t.family === 'contrast' ? w === winners[0] ? 'the rule that paints what is behind the text' : 'another rule that paints it, which this one beats' : w === winners[0] ? `the rule that sets it${t.live.setBy.depth ? ` (on an ancestor, ${t.live.setBy.depth} up: the element inherits it)` : ''}, as the browser applies it` : 'another rule that sets it, which this one beats');
    for (const sh of ctx.sheets) for (const r of sh.rules) {
      if (rules.length >= 4 || r.selector === '&' || !selectorTargets(r.selector, el)) continue;
      add(sh, r, 'a rule that targets the element');
    }
    for (const { sh, ...w } of elsewhere.values()) rules.push({ ...w, text: numbered(sh.text, w.from, w.to) });
    for (const r of rules) { windows.push(r); parts.push(`\n--- ${r.rel} lines ${r.from}-${r.to} (${r.why}) ---\n${r.text}`); }
    const probe = ctx.probe(f);
    if (probe?.bg) parts.push(`Measured background: rgb(${probe.bg.r}, ${probe.bg.g}, ${probe.bg.b})`);
    if (t.family === 'contrast') parts.push(...themeColours(f, ctx, probe?.bg, windows));
  }
  if (TEXT_FAMILIES.has(t.family) && conv.i18n) {
    const at = textWindows(conv.i18n, text.split('\n').slice(from - 1, to).join('\n'), text);
    for (const w of at) { windows.push(w); parts.push(`\n--- ${w.rel} lines ${w.from}-${w.to} (${w.why}; you may add a key: these lines are in every plan already) ---\n${numbered(readFileSync(w.file, 'utf8'), w.from, w.to)}`); }
    if (!at.length) parts.push(`\nWhere the texts of ${conv.i18n.fn} are kept was not found, so a key cannot be added.`);
  }
  if (t.live?.aria) parts.push(`\nAccessibility snapshot (the element's parent):\n${t.live.aria}`);
  if (t.live?.under) parts.push('No picture of it: when the page has just opened it is not to be seen: something else lies on it, or it is hidden.');
  if (t.live?.around) parts.push(aroundText(t.live.around));
  if (t.live?.links) parts.push(`Links inside the element (text colour ${t.live.links.text}): ${t.live.links.links.map((l) => `"${l.name}" ${l.color}${l.underline ? ', underlined' : ', not underlined'}`).join('; ')}.`);
  if (t.live?.note) parts.push(`Live probe: ${t.live.note}`);
  const images = [t.live?.image, t.live?.picture?.with, t.live?.picture?.without].filter(Boolean);
  if (images.length) parts.push(`Attached: ${images.map((x) => x.what).join('; ')}.`);
  else if (t.family === 'alt') parts.push('No image could be captured: you have not seen it.');
  const advice = [...new Set(t.det.map((d) => d.advice).filter(Boolean))];
  if (advice.length) parts.push(`Why the rule-based fixer did not fix it: ${advice.join(' / ').slice(0, 400)}`);
  return { text: parts.join('\n'), windows, images };
}
