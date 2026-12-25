// Tasks and their context packs.
//
// Group: one task per (source line x rule), and for a colour per line that sets it. One component line renders many
// instances (every row of a list, every page that shows it); one fix there
// covers all of them.
//
// Context pack (target 2-4k input tokens), per task:
//   - the component source around the line, numbered; the CSS rules that
//     target the element for style rules; a locale file's head when new text
//     must go through i18n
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
import { openKey } from '../prove.js';
import { selectorTargets } from '../css.js';
import { lineOf } from '../source.js';
import { familyOf, isLarge } from '../fixers.js';
import { nearestPassing, parseColor, ratio, luminance, sameTint, seenOn, toHex } from '../color.js';
import { recipeFor } from './recipes.js';
import { ours, own, together } from '../../engine/secrets/index.js';

const STYLE_FAMILIES = new Set(['contrast', 'target', 'focus']);
const TEXT_FAMILIES = new Set(['name', 'label', 'alt']);

// Findings the deterministic fixers did not fix, grouped by where they are written.
export function groupTasks(report, fixes, ctx) {
  const byKey = new Map();
  const skipped = [];
  for (const fx of fixes) {
    if (fx.mode === 'auto') continue;
    const f = report.findings.find((x) => x.fingerprint === fx.fingerprint);
    // A contrast "review" is an uncertain pixel measurement, not a failure: nothing to fix yet.
    if (familyOf(f.rule) === 'contrast' && f.kind && f.kind !== 'fail') { skipped.push({ fingerprint: f.fingerprint, rule: f.rule, why: ours`a ${f.kind} contrast measurement, not a failure` }); continue; }
    if (!recipeFor(f.rule)) { skipped.push({ fingerprint: f.fingerprint, rule: f.rule, why: ours('no recipe for this rule') }); continue; }
    const m = ctx.locate(f);
    if (m.status !== 'mapped') { skipped.push({ fingerprint: f.fingerprint, rule: f.rule, why: ours`source ${m.status}: ${m.reason}` }); continue; }
    // (A colour is repaired where it is written: elements that take it from one line are one task, wherever they stand.)
    const col = familyOf(f.rule) === 'contrast' ? ctx.colour?.(f) : null, key = ours`${col?.decl ? ours`${col.sheet.rel}:${col.decl.start}` : ours`${m.rel}:${m.line}`}\u0000${f.rule}`;
    const t = byKey.get(key) ?? { id: ours`${m.rel}:${m.line} ${f.rule}`, rule: f.rule, family: familyOf(f.rule), rel: m.rel, line: m.line, m, findings: [], det: [] };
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
            const found = await page.evaluate((excerpt) => {
              const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim();
              const open = excerpt.slice(0, excerpt.indexOf('>') + 1);
              const tag = /^<([\w-]+)/.exec(open)?.[1];
              const el = tag && [...document.getElementsByTagName(tag)].find((e) => clean(e.outerHTML).startsWith(open));
              document.querySelectorAll('[data-wrkr-agent]').forEach((e) => e.removeAttribute('data-wrkr-agent'));
              if (!el) return false;
              el.setAttribute('data-wrkr-agent', 'el');
              (el.parentElement ?? el).setAttribute('data-wrkr-agent', el.parentElement ? 'parent' : 'el');
              el.scrollIntoView({ block: 'center' });
              return true;
            }, f.evidence.excerpt);
            if (!found) { t.live.note = ours('element not found on a fresh load'); continue; }
            t.live.aria = (await page.locator('[data-wrkr-agent="parent"]').first().ariaSnapshot({ timeout: 3000 }).catch(() => '')).slice(0, 1200);
            // (Contrast: the text's colour and its links', which a darker text may bring within 3:1 of.)
            if (t.family === 'contrast') t.live.links = await page.evaluate(() => {
              const el = document.querySelector('[data-wrkr-agent="el"]');
              const links = [...el.querySelectorAll('a[href]')].slice(0, 6);
              return links.length ? { text: getComputedStyle(el).color, links: links.map((a) => ({ name: (a.textContent ?? '').trim().slice(0, 40), color: getComputedStyle(a).color, underline: /underline/.test(getComputedStyle(a).textDecorationLine) })) } : null;
            }).catch(() => null);
            // (Target size and focus: the stylesheet rules that set the property on the element or the nearest ancestor
            // that sets it, the cascade's winner first. Which one sets the colour, the browser said itself: places.js.)
            if (STYLE_FAMILIES.has(t.family) && t.family !== 'contrast') t.live.setBy = await page.evaluate((prop) => {
              const spec = (sel) => { const s = sel.replace(/::?[\w-]+(\([^)]*\))?/g, (m) => (m.startsWith('::') ? ' x' : ' .x')); return [(s.match(/#[\w-]+/g) ?? []).length, (s.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length, (s.match(/(^|[\s>+~])[a-z][\w-]*/gi) ?? []).length]; };
              const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
              const rules = [];
              const walk = (list) => { for (const r of list) { if (r.cssRules && !r.selectorText) { try { walk(r.cssRules); } catch {} } else if (r.selectorText) rules.push(r); } };
              for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch {} }
              for (let el = document.querySelector('[data-wrkr-agent="el"]'), depth = 0; el && depth < 6; el = el.parentElement, depth++) {
                const hits = [];
                rules.forEach((r, i) => {
                  if (!r.style.getPropertyValue(prop)) return;
                  for (const sel of r.selectorText.split(',')) { try { if (el.matches(sel.trim())) hits.push({ selector: r.selectorText, matched: sel.trim(), spec: spec(sel.trim()), i, value: r.style.getPropertyValue(prop) }); } catch {} }
                });
                if (hits.length) return { depth, rules: hits.sort((a, b) => cmp(b.spec, a.spec) || b.i - a.i).slice(0, 3).map(({ selector, value }) => ({ selector, value })) };
              }
              return null;
            }, t.family === 'focus' ? 'outline' : 'min-height').catch(() => null);
            const el = page.locator('[data-wrkr-agent="el"]').first();
            const box = await el.boundingBox();
            if (box && box.width > 1 && box.height > 1) {
              const pad = t.family === 'alt' ? 0 : 24;
              const clip = { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: Math.min(box.width + 2 * pad, 640), height: Math.min(box.height + 2 * pad, 480) };
              const buf = await page.screenshot({ clip, type: 'jpeg', quality: 70 });
              t.live.image = { data: buf.toString('base64'), mediaType: 'image/jpeg', width: Math.round(clip.width), height: Math.round(clip.height), what: t.family === 'alt' ? ours('the image itself, as rendered') : ours('the element with 24px around it') };
            }
          } catch (e) { t.live.note = ours`probe failed: ${e.message.split('\n')[0]}`; }
        }
      } catch (e) {
        for (const t of ts) t.live ??= { note: ours`page did not load: ${e.message.split('\n')[0]}` };
      } finally { await opened?.close(); }
    }
  } finally { await browser.close(); }
  // No live crop: the scan's own element screenshot.
  for (const t of tasks) {
    if (t.live?.image) continue;
    const shot = t.findings[0].evidence.screenshot && join(reportDir, t.findings[0].evidence.screenshot);
    if (shot && existsSync(shot)) (t.live ??= {}).image = { data: readFileSync(shot).toString('base64'), mediaType: 'image/jpeg', width: 300, height: 200, what: ours('the scan\'s screenshot of the element') };
  }
}

const numbered = (text, from, to) => text.split('\n').slice(from - 1, to).map((l, i) => ours`${own(String(from + i).padStart(4))}| ${l}`).join('\n');

// Contrast: the app's own colours first. The tokens that pass on the measured
// background and are the same colour, lighter or darker (another colour that
// passes changes what the text looks like: grey text turned green), and the theme block where
// a new token belongs when none does (a window: the model may add one there).
function themeColours(f, ctx, bg, windows) {
  const out = [];
  const st = f.evidence?.styles ?? {};
  const drawn = parseColor(st.color), fg = drawn && bg ? seenOn(drawn, bg) : drawn;
  const target = isLarge(st) ? 3 : 4.5;
  // (Those that hold at this element, with their value there: a name given under another part of the page is nothing here.)
  const tokens = ctx.colours(f).map((o) => ({ name: o.name, o }));
  if (bg && tokens.length) {
    const near = (t) => (fg ? Math.abs(luminance(t.o.color) - luminance(fg)) : 0);
    const pass = tokens.map((t) => ({ ...t, r: ratio(t.o.color, bg) })).filter((t) => t.r >= target).sort((a, b) => near(a) - near(b)), list = (l) => together(l.slice(0, 6).map((t) => ours`${t.name} = ${t.o.original} (${own(t.r.toFixed(2))}:1, used for ${ctx.uses(t.name).join(', ') || own('nothing yet')})`), '; ');
    const same = fg ? pass.filter((t) => sameTint(fg, t.o.color)) : [], other = pass.filter((t) => !same.includes(t)), best = fg && nearestPassing(fg, bg, target);
    out.push(same.length ? ours`Colour tokens that are ${own(toHex(fg))} lighter or darker and reach ${own(target)}:1 on this background (nearest first): ${list(same)}`
      : ours`No colour token that is ${fg ? own(toHex(fg)) : own('this colour')} lighter or darker reaches ${own(target)}:1 on this background: add one in the theme block below${best ? ours`, with the nearest value that does: ${own(toHex(best.color))} (${own(best.ratio.toFixed(2))}:1)` : ''}.`);
    if (other.length) out.push(ours`Tokens of another colour that reach it: ${list(other)}. With one of these the text looks different, which only a person can decide.`);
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
      out.push(ours`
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
  parts.push(ours`Finding: ${f.rule} (${own(t.instances)} instance(s) on ${t.pages.join(', ')})`);
  parts.push(ours`Checker says: ${(f.occurrences[0].details ?? []).map((d) => (typeof d === 'string' ? d : d.message ?? JSON.stringify(d))).join(' | ').slice(0, 500) || f.locator}`);
  parts.push(ours`Rendered element: ${f.evidence.excerpt.slice(0, 500)}`);
  parts.push(ours`Written at ${t.rel}:${own(t.line)} ${t.m.drawn ? own(', where the part of a library that draws it is used') : ''}.`);
  parts.push(ours`\n--- ${t.rel} lines ${own(from)}-${own(to)} ---\n${numbered(text, from, to)}`);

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
    const sets = t.family === 'contrast' && ctx.colour(f);
    if (sets?.rule) { add(sets.sheet, sets.rule, ours('the rule that sets it, as the browser applies it')); for (const x of Object.values(sets.tokens)) if (!x.rule.selector.includes(':root')) add(x.sheet, x.rule, ours`gives ${x.decl.prop} here`); }
    for (const w of winners) for (const sh of ctx.sheets) for (const r of sh.rules) if (r.selector !== '&' && norm(r.selector) === w) add(sh, r, w === winners[0] ? ours`the rule that sets it${t.live.setBy.depth ? ours` (on an ancestor, ${own(t.live.setBy.depth)} up: the element inherits it)` : ''}, as the browser applies it` : ours('another rule that sets it, which this one beats'));
    for (const sh of ctx.sheets) for (const r of sh.rules) {
      if (rules.length >= 4 || r.selector === '&' || !selectorTargets(r.selector, el)) continue;
      add(sh, r, ours('a rule that targets the element'));
    }
    for (const r of rules) { windows.push(r); parts.push(ours`\n--- ${r.rel} lines ${own(r.from)}-${own(r.to)} (${r.why}) ---\n${r.text}`); }
    const probe = ctx.probe(f);
    if (probe?.bg) parts.push(ours`Measured background: rgb(${own(probe.bg.r)}, ${own(probe.bg.g)}, ${own(probe.bg.b)})`);
    if (t.family === 'contrast') parts.push(...themeColours(f, ctx, probe?.bg, windows));
  }
  if (TEXT_FAMILIES.has(t.family) && conv.i18n?.localeFiles?.length) {
    const rel = conv.i18n.localeFiles[0];
    const lt = readFileSync(join(ctx.root, rel), 'utf8');
    const n = lt.split('\n').length;
    windows.push({ rel, file: join(ctx.root, rel), from: 1, to: Math.min(n, 30) });
    parts.push(ours`\n--- ${rel} lines 1-${own(Math.min(n, 30))} of ${own(n)} (locale file; you may add a key) ---\n${numbered(lt, 1, Math.min(n, 30))}`);
  }
  if (t.live?.aria) parts.push(ours`\nAccessibility snapshot (the element's parent):\n${t.live.aria}`);
  if (t.live?.links) parts.push(ours`Links inside the element (text colour ${t.live.links.text}): ${together(t.live.links.links.map((l) => ours`"${l.name}" ${l.color}${l.underline ? own(', underlined') : own(', not underlined')}`), '; ')}.`);
  if (t.live?.note) parts.push(ours`Live probe: ${t.live.note}`);
  if (t.live?.image) parts.push(ours`Attached image: ${t.live.image.what}.`);
  else if (t.family === 'alt') parts.push(ours('No image could be captured: you have not seen it.'));
  const advice = [...new Set(t.det.map((d) => d.advice).filter(Boolean))];
  if (advice.length) parts.push(ours`Why the rule-based fixer did not fix it: ${advice.join(' / ').slice(0, 400)}`);
  return { text: parts.join('\n'), windows, images: t.live?.image ? [t.live.image] : [] };
}
