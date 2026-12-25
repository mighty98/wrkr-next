// wrkr checks that need rendering or interaction: contrast measured on real
// pixels, text spacing and text resize overflow, hover/focus content, layers
// (dialogs, menus) that open without taking focus, and language of parts.
// Findings go to window.__wrkr.findings, like every other check.
import { PNG } from 'pngjs';
import { textLines } from './text-in-pixels.js';
import { francAll } from 'franc-min';
import { atRest, installIdleTracker, settle, baseline, overBudget, deadline, SETTLE_BUDGET_MS } from './idle.js';

const push = (page, finding, selectorAttr, value) => page.evaluate(([f, attr, v]) => {
  const el = document.querySelector(`[${attr}="${v}"]`);
  if (el) window.__wrkr.findings.push({ ...f, el });
}, [finding, selectorAttr, value]);

/**
 * What a check tried, of what it had to try. A check that presses or clicks and gets to nothing finds nothing, and that is no
 * clean result: what it left, and why, goes into the report, and when it tried nothing at all the check has not run (an error of
 * the check, for its own rules). `none`: answered without trying (what takes no focus, Enter does not start).
 */
export function tally(page, check, rules) {
  let tried = 0;
  const left = new Map(), aside = new Map(), say = (what, why) => process.env.WRKR_DEBUG && console.log(`  ${check}: left out ${what}: ${why}`);
  const words = (m) => [...m].map(([why, k]) => `${k} ${why}`).join(', ');
  return {
    /** (-1: it was begun, and could not be ended.) */
    tried(n = 1) { tried += n; },
    /** What there was nothing to find out about: with its reason too, and no gap. */
    none(what, why) { aside.set(why, (aside.get(why) ?? 0) + 1); say(what, why); },
    left(what, why, n = 1) { if (n <= 0) return; left.set(why, (left.get(why) ?? 0) + n); say(what, why); },
    /** bind: a check that may leave out some and still answers for its rules (keyboardChecks) binds none of them. */
    async done({ bind = true } = {}) {
      const n = [...left.values()].reduce((a, b) => a + b, 0);
      if (!n && !aside.size) return;
      const t = { check, tried, of: tried + n, why: words(left), rules: n && (bind || !tried) ? rules : [], ...(aside.size ? { aside: words(aside) } : {}), ...([...left.keys()].some((w) => w.includes(OVER)) && { over: true }) };
      // (told: all that was left out are controls that did not come, and those are named already, under "copy".)
      await page.evaluate(([t, apart]) => { if (apart && window.__wrkr.tried?.some((x) => x.check === 'copy')) t.told = true; if (t.over) t.over = window.__wrkr.seconds; (window.__wrkr.tried ??= []).push(t); if (!t.tried && t.of) window.__wrkr.checkErrors.push({ check: t.check, error: `tried 0 of ${t.of}: ${t.why}`, rules: t.rules }); }, [t, n > 0 && [...left.keys()].every((w) => w === APART)]).catch(() => {});
    },
  };
}
const OVER = 'when the time for it was over', APART = 'not found in the copy of the page that is acted on';

/**
 * In page: a style attribute that is changed to measure something, and put back as it was: the author's own text, and no attribute
 * where there was none. (Changed through el.style, Chrome writes the attribute only when somebody asks for it; taking it away before
 * that leaves style="", which a rule for [style] matches. So it is written first.)
 */
const KEEP = () => {
  const kept = (window.__wrkrKept ??= new Map());
  window.__wrkrKeep = (el) => { if (!kept.has(el)) kept.set(el, el.getAttribute('style')); };
  window.__wrkrBack = (el, done = false) => {
    if (!kept.has(el)) return;
    const was = kept.get(el);
    el.setAttribute('style', was ?? '');
    if (was === null) el.removeAttribute('style');
    if (done) kept.delete(el);
  };
};

// ---------- 1.4.3 contrast over gradients and images, measured on pixels ----------
// Text whose background isn't one flat colour (an image or gradient behind
// it), and text axe left open for another reason (one character, something
// lying near it). Measured as ACT rule afw4f7 defines it, per visible character:
//   foreground colours = the pixels of the character that change colour when
//     the CSS color property changes (anti-aliased pixels included): the
//     difference between a capture with the text painted and one with its
//     colour made transparent;
//   background colours = every other pixel in the character's bounding box
//     (plus one pixel on each side);
//   highest possible contrast = the larger of (foreground vs brightest
//     background) and (foreground vs darkest background), where the
//     foreground is the text's colour as rendered (below).
// A character fails when even that best case is below 4.5:1 (3:1 for large
// text). v0.6 took the single worst pixel over the whole line box, which
// counted neighbouring lines, underlines and borders as background
// (CHECKER_ISSUES.md #2: 2 of 14 true). Text that is not painted (visually
// hidden, covered by an overlay) has no foreground pixels and is not measured;
// a region that changes on its own between captures (animation) can't be
// measured and is skipped.
const STILL = 24;
export async function contrastOnPixels(page) {
  const items = await page.evaluate(() => {
    const parse = (c) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const out = [];
    let n = 0;
    const open = new Set((window.__wrkr?.findings ?? []).filter((f) => f.rule === 'axe/color-contrast' && f.kind === 'review').map((f) => f.el));
    for (const el of document.querySelectorAll('body *')) {
      // ACT afw4f7 excepts text that doesn't express anything in human
      // language: nodes with no letter or digit (a lone '.', '|', '-').
      // (One that axe asks about is measured all the same: a sign that can be read needs nobody to look at it.)
      const words = [...el.childNodes].filter((t) => t.nodeType === 3 && /[\p{L}\p{N}]/u.test(t.textContent));
      // A letter that stands for a shape is a sign as well: an X on a button that is read out as "Close". The page says so
      // itself: the control shows this one letter and gives itself a name without it. (A digit says how many, whatever the name is.)
      const said = el.textContent.trim(), by = el.closest('a[href], button, summary, [role]'), name = by?.getAttribute('aria-label')?.trim() || (by?.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => (id && document.getElementById(id)?.textContent) || '').join(' ').trim();
      const shape = open.has(el) && /^\p{L}$/u.test(said) && by?.textContent.trim() === said && name && !name.toLowerCase().split(/[^\p{L}\p{N}]+/u).includes(said.toLowerCase());
      const sign = open.has(el) && (!words.length || !!shape), texts = sign ? [...el.childNodes].filter((t) => t.nodeType === 3 && t.textContent.trim()) : words;
      if (!texts.length || !el.checkVisibility?.()) continue;
      // Walk up until an opaque flat background or an image/gradient is found.
      let complex = false;
      for (let a = el; a; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.backgroundImage !== 'none') { complex = true; break; }
        const bg = parse(cs.backgroundColor);
        if (bg.length >= 3 && (bg[3] ?? 1) === 1) break;
      }
      if (!complex && !open.has(el)) continue;
      const docW = document.documentElement.scrollWidth, docH = document.documentElement.scrollHeight;
      // One box per visible character, in document coordinates.
      const chars = [];
      const range = document.createRange();
      for (const t of texts) {
        const s = t.textContent;
        for (let i = 0, next = 0; i < s.length; i = next) {
          // Letters and digits: punctuation glyphs are thin strokes that
          // rasterise to blends of text and background, and carry the
          // text's meaning only with the letters around them.
          const c = String.fromCodePoint(s.codePointAt(i));
          next = i + c.length;
          if (sign ? !c.trim() : !/[\p{L}\p{N}]/u.test(c)) continue;
          range.setStart(t, i); range.setEnd(t, next);
          const q = range.getBoundingClientRect();
          const x = q.left + scrollX - 1, y = q.top + scrollY - 1, w = q.width + 2, h = q.height + 2;
          if (q.width < 1 || q.height < 1 || x < 0 || y < 0 || x + w > docW || y + h > docH) continue;
          chars.push({ x, y, w, h });
        }
      }
      if (!chars.length) continue;
      const left = Math.floor(Math.min(...chars.map((c) => c.x))), top = Math.floor(Math.min(...chars.map((c) => c.y)));
      const right = Math.ceil(Math.max(...chars.map((c) => c.x + c.w))), bottom = Math.ceil(Math.max(...chars.map((c) => c.y + c.h)));
      const id = String(n++);
      el.setAttribute('data-wrkr-px', id);
      const cs = getComputedStyle(el);
      const size = parseFloat(cs.fontSize);
      const bold = Number(cs.fontWeight) >= 700;
      // Glyph pixels fully covered by the text have exactly the CSS colour
      // when it is opaque and nothing above composites it (opacity, filter,
      // blending): that colour is one of the foreground colours, whatever
      // antialiasing does to thin glyphs at their edges.
      let plain = parse(cs.color)[3] ?? 1;
      for (let a = el; a && plain === 1; a = a.parentElement) {
        const as = getComputedStyle(a);
        if (Number(as.opacity) < 1 || as.filter !== 'none' || as.mixBlendMode !== 'normal') plain = 0;
      }
      out.push({
        id, sign, open: open.has(el), text: el.textContent.trim().slice(0, 30), large: size >= 24 || (bold && size >= 18.66), color: plain === 1 ? parse(cs.color).slice(0, 3) : null,
        box: { x: left, y: top, width: right - left, height: bottom - top },
        chars: chars.map((c) => ({ x: Math.round(c.x - left), y: Math.round(c.y - top), w: Math.round(c.w), h: Math.round(c.h) })),
      });
    }
    return out;
  });
  if (process.env.WRKR_DEBUG) console.log('contrast items', items.length, items.reduce((a, b) => a + b.chars.length, 0), 'chars');
  if (!items.length) return;
  const lum = (d, i) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(d[i]) + 0.7152 * f(d[i + 1]) + 0.0722 * f(d[i + 2]);
  };
  const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(KEEP);
  // Items are measured a viewport at a time: scroll so a group of items is in
  // view, capture the view painted, with the group's text transparent, and
  // painted again (3 captures per viewport instead of per item; capturing
  // beyond the viewport re-lays out the page each time). An item larger than
  // the viewport is captured on its own.
  const capture = async (box, beyond) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip: { ...box, scale: 1 }, captureBeyondViewport: beyond, fromSurface: true });
    return PNG.sync.read(Buffer.from(data, 'base64'));
  };
  // (Without the element's own transitions: a colour that takes 0.2 s to change was caught at its start or at its end, and the
  // same button was a fault in one measurement and nothing in the next. And the style attribute comes back as the author wrote it:
  // KEEP, above.)
  const toggle = (ids, on) => page.evaluate(async ([ids, on]) => {
    const els = ids.map((id) => document.querySelector(`[data-wrkr-px="${id}"]`)).filter(Boolean), kept = window.__wrkrKept;
    for (const el of els) {
      if (on) window.__wrkrKeep(el);
      if (!kept.has(el)) continue;
      window.__wrkrBack(el);
      el.style.setProperty('transition', 'none', 'important');
      if (on) for (const p of ['color', '-webkit-text-fill-color']) el.style.setProperty(p, 'transparent', 'important');
    }
    // (Painted before the next capture: a capture taken at once showed the frame before the
    // change, so the text hidden in "painted again", and every item over a gradient or an image
    // was refused as "changed between captures", unmeasured: ACT afw4f7's gradient case.)
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (!on) for (const el of els) window.__wrkrBack(el, true);
  }, [ids, on]);
  const view = await page.evaluate(() => ({ w: document.documentElement.clientWidth, h: innerHeight, y: scrollY }));
  // Text decorations (underlines) take the text colour but are not
  // characters (their contrast is 1.4.1's question): hidden while measuring,
  // so a white spacer '.' under a blue link underline is not "text".
  await page.addStyleTag({ content: '*{text-decoration-line:none!important}' }).then((h) => h.evaluate((e) => e.setAttribute('data-wrkr-nodeco', ''))).catch(() => {});
  const prof = { cap: 0, px: 0, groups: 0 };
  items.sort((a, b) => a.box.y - b.box.y);
  const groups = [];
  for (const it of items) {
    const g = groups[groups.length - 1];
    const fitsView = it.box.height <= view.h && it.box.x + it.box.width <= view.w;
    if (g && g.fits && fitsView && it.box.y + it.box.height <= g.y + view.h) g.items.push(it);
    else groups.push({ y: it.box.y, fits: fitsView, items: [it] });
  }
  const measure = (it, A, B, A2, ox, oy) => {
    // The item's background must be the same in both painted captures: nothing moved between
    // them (an animation, a carousel). Its glyph pixels (where the text-hidden capture differs)
    // are left out: after the colour is toggled, text over a gradient repaints with other
    // antialiasing (ACT afw4f7's gradient case: a red channel 198 then 142 at a glyph's edge),
    // and exact equality over the whole region left every such item unmeasured. STILL: a few
    // levels of raster noise.
    for (let y = it.box.y - oy; y < it.box.y - oy + it.box.height; y++) {
      const i0 = (y * A.width + it.box.x - ox) * 4;
      const a = A.data.subarray(i0, i0 + it.box.width * 4), a2 = A2.data.subarray(i0, i0 + it.box.width * 4), b = B.data.subarray(i0, i0 + it.box.width * 4);
      if (a.equals(a2)) continue;
      for (let k = 0; k < a.length; k += 4) {
        const glyph = a[k] !== b[k] || a[k + 1] !== b[k + 1] || a[k + 2] !== b[k + 2] || a2[k] !== b[k] || a2[k + 1] !== b[k + 1] || a2[k + 2] !== b[k + 2];
        if (!glyph && (Math.abs(a[k] - a2[k]) > STILL || Math.abs(a[k + 1] - a2[k + 1]) > STILL || Math.abs(a[k + 2] - a2[k + 2]) > STILL)) return null;
      }
    }
    const cssL = it.color ? lum(it.color, 0) : null;
    let worst = Infinity;
    for (const c of it.chars) {
      // Foreground: the character's colour. Antialiased edge pixels are
      // blends of text and background, not the text colour, and taken as
      // foreground extremes they make any character "pass" against a dark
      // pixel nearby; the most covered glyph pixel (largest change between
      // painted and transparent) is the text as rendered, and when nothing
      // composites the text that is exactly its CSS colour.
      let fgL = null, fgDist = -1, bgMin = Infinity, bgMax = -Infinity;
      const x0 = it.box.x + c.x - ox, y0 = it.box.y + c.y - oy;
      for (let y = Math.max(0, y0); y < Math.min(A.height, y0 + c.h); y++) {
        for (let x = Math.max(0, x0); x < Math.min(A.width, x0 + c.w); x++) {
          const i = (y * A.width + x) * 4;
          const d = Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
          if (d > 0) { if (d > fgDist) { fgDist = d; fgL = lum(A.data, i); } } else { const L = lum(A.data, i); bgMin = Math.min(bgMin, L); bgMax = Math.max(bgMax, L); }
        }
      }
      if (fgL === null || bgMin === Infinity) continue; // nothing painted for this character
      if (cssL !== null) fgL = cssL;
      worst = Math.min(worst, Math.max(ratio(fgL, bgMax), ratio(fgL, bgMin)));
    }
    return worst;
  };
  try {
    for (const g of groups) {
      if (overBudget()) break;
      const ids = g.items.map((it) => it.id);
      let box, beyond = !g.fits;
      if (g.fits) {
        const y = await page.evaluate((y) => { window.scrollTo({ left: 0, top: y, behavior: 'instant' }); return scrollY; }, g.y);
        box = { x: 0, y, width: view.w, height: view.h };
        // Scrolling stops at the end of the page: items must still be inside.
        if (g.items.some((it) => it.box.y < y || it.box.y + it.box.height > y + view.h)) beyond = true;
      }
      if (beyond) {
        const ys = g.items.map((it) => it.box.y), ye = g.items.map((it) => it.box.y + it.box.height), xe = g.items.map((it) => it.box.x + it.box.width);
        box = { x: 0, y: Math.min(...ys), width: Math.max(...xe), height: Math.max(...ye) - Math.min(...ys) };
      }
      const t0 = Date.now();
      const look = async () => {
        const A = await capture(box, beyond);
        await toggle(ids, true);
        const B = await capture(box, beyond);
        await toggle(ids, false);
        const A2 = await capture(box, beyond);
        return A.width === B.width && A.height === B.height && A.width === A2.width ? new Map(g.items.map((it) => [it.id, measure(it, A, B, A2, box.x, box.y)])) : null;
      };
      let got;
      try {
        got = await look();
        // (Text that is there with its colour and without it: it is hidden, or the picture was a frame late. Said only when a second look says the same.)
        if (got && [...got.values()].includes(Infinity)) { const second = await look(); for (const [id, was] of got) if (was === Infinity && second) got.set(id, second.get(id)); }
      } catch { await toggle(ids, false).catch(() => {}); continue; }
      prof.cap += Date.now() - t0; prof.groups++;
      const t1 = Date.now();
      if (!got) continue;
      for (const it of g.items) {
        const worst = got.get(it.id);
        if (process.env.WRKR_DEBUG) console.log('item', JSON.stringify(it.text), worst?.toFixed(2), it.color);
        const need = it.large ? 3 : 4.5;
        // (Enhanced contrast, 1.4.6 AAA, from the same measurement: 7:1, 4.5:1 for large text.
        // Text below the minimum fails both; text between the two fails only the enhanced.)
        const needAAA = it.large ? 4.5 : 7;
        const was = worst === null || worst === Infinity ? null : Number(worst.toFixed(2));
        if (was !== null && worst < need && !it.sign) await push(page, { rule: 'wrkr/contrast-on-pixels', kind: 'fail', sc: ['1.4.3', '1.4.6'], detail: `highest possible contrast of the worst character ${worst.toFixed(2)}:1, needs ${need}:1 (ACT afw4f7)`, measure: { what: 'contrast', is: was, needs: need } }, 'data-wrkr-px', it.id);
        else if (was !== null && worst < needAAA && !it.sign) await push(page, { rule: 'wrkr/contrast-enhanced-on-pixels', kind: 'fail', sc: ['1.4.6'], detail: `highest possible contrast of the worst character ${worst.toFixed(2)}:1, enhanced contrast needs ${needAAA}:1 (ACT 09o5cg)` }, 'data-wrkr-px', it.id);
        // What was measured answers axe's "cannot tell" about this element: check.js drops that. A sign that cannot
        // be read well is a question still (it may tell something, or only decorate), and so is what could not be measured: said with it.
        await page.evaluate(([id, open, was, need, asks, why]) => {
          const el = document.querySelector(`[data-wrkr-px="${id}"]`), f = open && window.__wrkr.findings.find((x) => x.el === el && x.rule === 'axe/color-contrast' && x.kind === 'review');
          if (!asks) el?.setAttribute('data-wrkr-px-said', was);
          else if (f && was !== null) Object.assign(f, { detail: `a sign, and no text: ${was}:1 measured on the pixels, where text needs ${need}:1`, measure: { what: 'contrast', is: was, needs: need, sign: true } });
          else if (f) f.detail = `${f.detail ? `${f.detail} ` : ''}On the pixels it could not be measured either: ${why}`;
        }, [it.id, it.open, was, need, was === null || (it.sign && worst < need), worst === null ? 'the place changed by itself while it was looked at' : 'nothing of it is painted when the page opens, so something lies on it or it is hidden']);
      }
      prof.px += Date.now() - t1;
    }
  } finally {
    // (Whatever it stopped at.)
    await page.evaluate(() => { for (const el of [...window.__wrkrKept.keys()]) window.__wrkrBack(el, true); document.querySelectorAll('[data-wrkr-nodeco]').forEach((e) => e.remove()); }).catch(() => {});
    if (process.env.WRKR_DEBUG) console.log('contrast profile', JSON.stringify(prof));
    await cdp.detach().catch(() => {});
  }
}

// ---------- 1.4.11 text field boundaries ----------
// The visual information that identifies a text field (its fill, border or
// shadow) must reach 3:1 against the adjacent colour. The box that shows the
// field may be the field itself or a wrapper drawn around it (a search bar),
// and its border may be per side or a box-shadow (CHECKER_ISSUES.md #10).
// Candidates: the field and its "tight" wrappers, i.e. ancestors that hold no
// other field and no text outside their controls. Indicators per box: its
// opaque fill, each painted border side, each box-shadow colour. Adjacent
// colour: the most common colour of the pixels in a one-pixel ring just
// outside the box, measured on the page (v0.6 read ancestors'
// background-color, which missed backgrounds drawn by other elements). The
// field passes if any indicator of any of its boxes reaches 3:1. A field that
// shares its wrapper with a button (a search bar) can be identified by that
// bar, which the Understanding document leaves to judgement: review.
export async function fieldBoundary(page) {
  const fields = await page.evaluate(() => {
    const parse = (c) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const opaque = (c) => { const v = parse(c); return v.length >= 3 && (v[3] ?? 1) === 1 ? v.slice(0, 3) : null; };
    const FIELD = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=image]):not([type=reset]):not([type=range]):not([type=color]):not([type=file]), select, textarea';
    const CONTROL = 'button, [role=button], label, input[type=submit], input[type=button], input[type=image]';
    const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable="true"]';
    const ownText = (a) => {
      const w = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (n.textContent.trim() && n.parentElement.checkVisibility() && !n.parentElement.closest(CONTROL)) return true;
      return false;
    };
    const indicators = (e) => {
      const cs = getComputedStyle(e);
      const out = [];
      const fill = opaque(cs.backgroundColor);
      if (fill && cs.backgroundImage === 'none') out.push({ what: 'fill', c: fill });
      // A gradient or image fill has no single colour to compare: not measured.
      if (cs.backgroundImage !== 'none') out.unmeasurable = true;
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
        if (parseFloat(cs[`border${side}Width`]) > 0 && !['none', 'hidden'].includes(cs[`border${side}Style`])) {
          const c = opaque(cs[`border${side}Color`]);
          if (c) out.push({ what: `border-${side.toLowerCase()}`, c });
        }
      }
      // An outline is drawn around the box too (CSS UI 4).
      let ext = 0;
      if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) {
        const c = opaque(cs.outlineColor);
        if (c) out.push({ what: 'outline', c });
        ext = parseFloat(cs.outlineWidth) + Math.max(0, parseFloat(cs.outlineOffset) || 0);
      }
      // Outset shadows paint outside the border box: the adjacent ring is
      // measured outside their extent.
      if (cs.boxShadow !== 'none') for (const sh of cs.boxShadow.split(/,(?![^(]*\))/)) {
        const c = opaque(sh.match(/rgba?\([^)]*\)/)?.[0] ?? '');
        const n = (sh.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px/g) ?? []).map(parseFloat);
        if (c && n.some((v) => v !== 0)) out.push({ what: 'box-shadow', c });
        if (!/inset/.test(sh)) ext = Math.max(ext, Math.abs(n[0] ?? 0) + Math.abs(n[1] ?? 0) + (n[2] ?? 0) + Math.max(0, n[3] ?? 0));
      }
      out.ext = Math.ceil(ext);
      return out;
    };
    const out = [];
    let k = 0;
    for (const f of document.querySelectorAll(FIELD)) {
      if (!f.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || f.disabled) continue;
      const boxes = [f];
      // Identified by other means, which the Understanding document leaves
      // to judgement (v0.7 calibration: judges accepted search pills with a
      // placeholder and an icon): review, not fail.
      let bar = !!(f.placeholder && !f.value);
      for (let a = f.parentElement; a && a !== document.body; a = a.parentElement) {
        // A wrapper of the field alone: besides it, only buttons (and its
        // label) and no text of its own.
        if ([...a.querySelectorAll(FOCUSABLE)].some((o) => o !== f && !o.matches(CONTROL) && o.checkVisibility()) || ownText(a)) break;
        boxes.push(a);
        // A button that touches the field (no gap between their boxes) makes
        // one bar with it; a separate button doesn't bound the field.
        const fr = f.getBoundingClientRect();
        for (const btn of a.querySelectorAll('button, [role=button], input[type=submit], input[type=image]')) {
          const br = btn.getBoundingClientRect();
          const gapX = Math.max(br.left - fr.right, fr.left - br.right), gapY = Math.max(br.top - fr.bottom, fr.top - br.bottom);
          if (btn.checkVisibility() && Math.max(gapX, gapY) <= 1) bar = true;
        }
        if (a.querySelector('svg, img')?.checkVisibility()) bar = true;
      }
      const id = String(k++);
      f.setAttribute('data-wrkr-fb', id);
      out.push({ id, bar, boxes: boxes.map((e, level) => {
        const r = e.getBoundingClientRect();
        const ind = indicators(e), d = ind.ext + 1;
        return { level, ext: ind.ext, unmeasurable: !!ind.unmeasurable, x: Math.max(0, Math.floor(r.left + scrollX) - d), y: Math.max(0, Math.floor(r.top + scrollY) - d), width: Math.ceil(r.width) + 2 * d, height: Math.ceil(r.height) + 2 * d, ind, tag: e.tagName.toLowerCase() };
      }).filter((b) => b.width > 2 && b.height > 2) });
    }
    return out;
  });
  if (!fields.length) return;
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const cdp = await page.context().newCDPSession(page);
  try {
    for (const f of fields) {
      if (overBudget()) break;
      if (f.boxes.some((b) => b.unmeasurable)) continue;
      let pass = false, measured = false;
      // Each box captured as laid out (beyond the viewport, no scrolling:
      // measured more faithfully than a scrolled viewport crop, where layout
      // moved on scroll on some pages).
      for (const b of f.boxes) {
        if (!b.ind.length) continue;
        // Ring: the outermost pixel row/column of the capture (one pixel
        // outside the element's painted area).
        let png;
        try {
          const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip: { x: b.x, y: b.y, width: b.width, height: b.height, scale: 1 }, captureBeyondViewport: true, fromSurface: true });
          png = PNG.sync.read(Buffer.from(data, 'base64'));
        } catch { continue; }
        const counts = new Map();
        const at = (x, y) => { const i = (y * png.width + x) * 4; const key = `${png.data[i]},${png.data[i + 1]},${png.data[i + 2]}`; counts.set(key, (counts.get(key) ?? 0) + 1); };
        for (let x = 0; x < png.width; x++) { at(x, 0); at(x, png.height - 1); }
        for (let y = 1; y < png.height - 1; y++) { at(0, y); at(png.width - 1, y); }
        const adjacent = [...counts.entries()].sort((p, q) => q[1] - p[1])[0][0].split(',').map(Number);
        measured = true;
        if (process.env.WRKR_DEBUG) console.log('fb', f.id, b.tag, JSON.stringify(adjacent), b.ind.map((i) => `${i.what}:${i.c}:${ratio(i.c, adjacent).toFixed(2)}`).join(' '));
        if (b.ind.some((i) => ratio(i.c, adjacent) >= 3)) { pass = true; break; }
      }
      if (pass || !measured) continue;
      await push(page, { rule: 'wrkr/field-boundary-contrast', kind: f.bar ? 'review' : 'fail', sc: ['1.4.11'], detail: f.bar ? 'no fill, border or shadow of the field or its search bar reaches 3:1; the bar has a button that may identify it' : 'no fill, border or shadow of the field (or a wrapper drawn around it) reaches 3:1 against the adjacent colour' }, 'data-wrkr-fb', f.id);
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
}

// ---------- 1.4.12 text spacing / 1.4.4 resize text: newly clipped content ----------
// Loss of content = text the user could see before the change and can't see
// after it. Per character: visible when its box is non-empty and its centre
// lies inside every ancestor that clips overflow on that axis (overflow
// hidden / clip; a scrolling ancestor keeps it reachable). v0.6 compared
// scrollWidth/Height, which counted text that was never visible: labels pushed
// out of icon buttons on purpose, screen-reader-only text (CHECKER_ISSUES.md
// #8: 0 of 6 true). Findings: one per clipping element that hides
// previously visible characters, with how many.
function page_visibleChars() {
  const clips = (e) => { const cs = getComputedStyle(e); return { x: ['hidden', 'clip'].includes(cs.overflowX), y: ['hidden', 'clip'].includes(cs.overflowY) }; };
  const cache = new Map();
  const clipOf = (e) => { if (!cache.has(e)) cache.set(e, clips(e)); return cache.get(e); };
  const out = new Map();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  window.__wrkrChars = window.__wrkrChars ?? new WeakMap();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const s = n.textContent;
    if (!s.trim() || !n.parentElement?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const boxes = [];
    for (let a = n.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const c = clipOf(a);
      if (c.x || c.y) boxes.push({ el: a, c, r: a.getBoundingClientRect() });
    }
    if (!boxes.length) continue;
    const visible = [];
    for (let i = 0; i < s.length; i++) {
      if (!s[i].trim()) continue;
      range.setStart(n, i); range.setEnd(n, i + 1);
      const q = range.getBoundingClientRect();
      if (q.width < 1 || q.height < 1) continue;
      const cx = q.left + q.width / 2, cy = q.top + q.height / 2;
      const by = boxes.find(({ c, r }) => (c.x && (cx < r.left || cx > r.right)) || (c.y && (cy < r.top || cy > r.bottom)));
      visible.push(by ? by.el : null);
    }
    out.set(n, visible);
  }
  return out;
}

async function newlyClipped(page, apply, undo, finding) {
  // Measured twice before the change: text whose visibility changes on its
  // own (marquees, tickers, carousels) is not judged.
  await page.evaluate(`window.__wrkrVis = ${page_visibleChars.toString()}; window.__wrkrBefore = window.__wrkrVis();`);
  await page.evaluate(async () => {
    // A rendered frame apart.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const again = window.__wrkrVis();
    for (const [node, vis] of window.__wrkrBefore) {
      const b = again.get(node);
      if (!b || b.length !== vis.length || b.some((x, i) => x !== vis[i])) window.__wrkrBefore.delete(node);
    }
  });
  try {
  await page.evaluate(apply);
  await page.evaluate((f) => {
    const lost = new Map();
    for (const [node, after] of window.__wrkrVis()) {
      const before = window.__wrkrBefore.get(node);
      if (!before) continue;
      // Characters are compared by position among the node's visible-or-not
      // glyphs; spacing doesn't change the text, so indices match.
      for (let i = 0; i < Math.min(before.length, after.length); i++) {
        if (before[i] === null && after[i] !== null) lost.set(after[i], (lost.get(after[i]) ?? 0) + 1);
      }
    }
    for (const [el, n] of lost) window.__wrkr.findings.push({ ...f, el, detail: `${n} character(s) of visible text clipped` });
  }, finding);
  } finally { await page.evaluate(undo).catch(() => {}); }
}

export async function textSpacing(page) {
  await newlyClipped(page,
    () => {
      const s = document.createElement('style');
      s.id = 'wrkr-spacing';
      s.textContent = '*{line-height:1.5!important;letter-spacing:0.12em!important;word-spacing:0.16em!important}p{margin-bottom:2em!important}';
      document.head.append(s);
    },
    () => document.getElementById('wrkr-spacing')?.remove(),
    { rule: 'wrkr/text-spacing-clipped', kind: 'fail', sc: ['1.4.12'] });
}

// Text-only resize to 200%. Full-page zoom usually reflows fine, which also
// satisfies 1.4.4, so clipping here is a review item, not a failure.
export async function textResize(page) {
  await page.evaluate(KEEP);
  await newlyClipped(page,
    () => {
      for (const el of document.querySelectorAll('body, body *')) {
        if (!el.style) continue;
        window.__wrkrKeep(el);
        el.style.setProperty('font-size', `${parseFloat(getComputedStyle(el).fontSize) * 2}px`, 'important');
      }
    },
    () => {
      for (const el of [...window.__wrkrKept.keys()]) window.__wrkrBack(el, true);
    },
    { rule: 'wrkr/text-resize-clipped', kind: 'review', sc: ['1.4.4'] });
}

// ---------- 1.4.13 content on hover or focus ----------
// Triggers: elements targeted by :hover rules, or with mouseenter/mouseover listeners.
export async function hoverContent(page) {
  const triggers = await page.evaluate(() => {
    const sels = new Set();
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const r of rules ?? []) {
        for (const part of (r.selectorText ?? '').split(',')) {
          const i = part.indexOf(':hover');
          if (i > 0) sels.add(part.slice(0, i).trim());
        }
      }
    }
    const els = new Set(document.querySelectorAll('[data-wrkr-hover]'));
    for (const s of sels) { try { document.querySelectorAll(s).forEach((e) => els.add(e)); } catch {} }
    let n = 0;
    return [...els].filter((e) => e.checkVisibility?.() && !e.matches('a[href], button'))
      .map((e) => { const id = String(n++); e.setAttribute('data-wrkr-hv', id); return id; });
  });
  const visible = () => page.evaluate(() => {
    window.__wrkrVis = new Set([...document.querySelectorAll('body *')].filter((e) => e.checkVisibility?.()));
  });
  const shown = () => page.evaluate(() => {
    const now = [...document.querySelectorAll('body *')].filter((e) => e.checkVisibility?.() && !window.__wrkrVis.has(e));
    const tops = now.filter((e) => !now.includes(e.parentElement));
    tops.forEach((e, i) => e.setAttribute('data-wrkr-shown', String(i)));
    return tops.map((e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  });
  const stillShown = () => page.evaluate(() => [...document.querySelectorAll('[data-wrkr-shown]')].some((e) => e.checkVisibility?.()));
  const clear = () => page.evaluate(() => document.querySelectorAll('[data-wrkr-shown]').forEach((e) => e.removeAttribute('data-wrkr-shown')));

  // Move the pointer and let the page finish reacting to it.
  const pointTo = async (x, y, steps = 1) => { const c = await baseline(page); await page.mouse.move(x, y, { steps }); await settle(page, c); };
  // Where to hover: the trigger's centre, scrolled into view, if hit-testing
  // there reaches the trigger (a trigger that is off-screen, covered or
  // zero-size can't be hovered: CHECKER_ISSUES.md #7).
  const aim = (id) => page.evaluate((id) => {
    const t = document.querySelector(`[data-wrkr-hv="${id}"]`);
    if (!t?.checkVisibility()) return null;
    t.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = t.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (!r.width || !r.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
    const hit = document.elementFromPoint(x, y);
    return hit && (hit === t || t.contains(hit)) ? { x, y } : null;
  }, id);
  const anyShown = () => page.evaluate(() => [...document.querySelectorAll('[data-wrkr-shown]')].some((e) => e.checkVisibility?.()));

  const count = tally(page, 'hover', ['wrkr/hover-content', 'wrkr/hover-only-controls']);
  for (const [ti, id] of triggers.entries()) {
    if (overBudget()) { count.left(`triggers from ${id}`, OVER, triggers.length - ti); break; }
    await pointTo(0, 0);
    const at = await aim(id);
    if (!at) continue;
    count.tried();
    await visible();
    await pointTo(at.x, at.y);
    const opened = await shown();
    if (!opened.length) { await clear(); continue; }
    // 1.4.13 is about content the hover (or focus) triggers. Content that
    // appears during the hover on its own (a timed modal, an ad, a newsletter
    // popup) doesn't go away when the pointer leaves and come back when it
    // returns: require exactly that toggle before blaming the hover.
    await pointTo(0, 0);
    const stays = await anyShown();
    await pointTo(at.x, at.y);
    const back = await anyShown();
    if (stays || !back) { await clear(); continue; }
    const problems = [];
    const esc = await baseline(page);
    await page.keyboard.press('Escape');
    await settle(page, esc);
    if (await stillShown()) problems.push('not dismissible with Escape');
    await pointTo(0, 0);
    await pointTo(at.x, at.y);
    // Moving onto the content: a straight path from the trigger (WCAG 1.4.13 hoverable).
    await pointTo(opened[0].x, opened[0].y, 4);
    if (!(await stillShown())) problems.push('disappears when the pointer moves onto it');
    // Keyboard parity (2.1.1): move the pointer away, give keyboard focus to the
    // trigger (or the first focusable inside it) and see if the content appears.
    // Content with links or controls that only the mouse can reveal can't be
    // reached from the keyboard.
    await pointTo(0, 0);
    const keyboardReveals = await page.evaluate((id) => {
      const t = document.querySelector(`[data-wrkr-hv="${id}"]`);
      const f = t?.matches('a[href], button, input, select, textarea, [tabindex]') ? t : t?.querySelector('a[href], button, input, select, textarea, [tabindex]');
      f?.focus();
      return [...document.querySelectorAll('[data-wrkr-shown]')].some((e) => e.checkVisibility?.());
    }, id);
    const holdsControls = await page.evaluate(() => [...document.querySelectorAll('[data-wrkr-shown]')]
      .some((e) => e.matches('a[href], button, input, select, textarea') || e.querySelector('a[href], button, input, select, textarea')));
    if (!keyboardReveals && holdsControls) await push(page, { rule: 'wrkr/hover-only-controls', kind: 'fail', sc: ['2.1.1'], detail: 'links or controls appear on hover but not on keyboard focus' }, 'data-wrkr-hv', id);
    await page.evaluate(() => document.activeElement?.blur());
    if (problems.length) await push(page, { rule: 'wrkr/hover-content', kind: 'fail', sc: ['1.4.13'], detail: problems.join('; ') }, 'data-wrkr-hv', id);
    await clear();
  }
  await page.mouse.move(0, 0);
  await count.done();
}

// ---------- 2.4.3 layers that open without taking focus ----------
// Activate each scripted button with the keyboard; if a dialog/menu appears
// and focus stays outside it, focus order is broken. Runs in a fresh copy of
// the page (reloaded per trigger) so the main page's state is untouched.
// Not tried: links to another page (HTML: activating a hyperlink navigates; a link that opens a layer declares it with
// aria-haspopup / -expanded / -controls). Trying them cost a reload each.
const TRIGGERS = (mark) => `(() => {
  const l = [];
  document.querySelectorAll('button:not([type=submit]), [role=button], [aria-haspopup], [aria-expanded], [onclick], body *').forEach((el, i) => {
    if (!el.matches('button:not([type=submit]), [role=button], [aria-haspopup], [aria-expanded], [onclick]') && !getEventListeners(el).click) return;
    if (${mark}) el.setAttribute('data-wrkr-tr', String(i));
    if (el.checkVisibility?.()) l.push([el, String(i)]);
  });
  return l.filter(([e]) => {
    if (!e.matches('a[href]') || e.matches('[aria-haspopup], [aria-expanded], [aria-controls]')) return true;
    const u = new URL(e.href, location.href), here = new URL(location.href);
    u.hash = ''; here.hash = '';
    return u.href === here.href || !/^https?:/.test(u.protocol);
  }).map(([, id]) => id);
})()`;

/** Marks what could open a layer; which of them are there to be tried. mark: false: only counts them (the page that is checked). */
async function markTriggers(page, mark = true) {
  const cdp = await page.context().newCDPSession(page);
  try { return (await cdp.send('Runtime.evaluate', { includeCommandLineAPI: true, returnByValue: true, expression: TRIGGERS(mark) })).result?.value ?? []; } finally { await cdp.detach().catch(() => {}); }
}

export async function layerFocus(page) {
  // One probe copy, reloaded only after a trigger changed it (v0.6 reloaded
  // after every trigger); navigation is aborted by the probe, not followed.
  const P = await openProbe(page), count = tally(page, 'layers', ['wrkr/layer-opens-without-focus', 'wrkr/layer-control-unreachable']);
  let probe = P.probe;
  try {
    const ids = await markTriggers(probe), known = new Map();
    for (const id of ids) known.set(id, await inIt(probe, KNOW, `[data-wrkr-tr="${id}"]`).catch(() => null));
    // (Of a copy that was loaded again nobody says that the third trigger is still the third one: it is looked for, and marked.)
    const mark = async (id) => {
      const it = known.get(id) && await inIt(probe, FIND, known.get(id)).catch(() => null);
      if (it?.at) await probe.evaluate(([at, id]) => { for (const e of document.querySelectorAll(`[data-wrkr-tr="${id}"]`)) e.removeAttribute('data-wrkr-tr'); document.querySelector(at).setAttribute('data-wrkr-tr', id); }, [it.at, id]);
      return it?.why ?? (it ? null : 'gone after what was tried before it');
    };
    /** Something of the copy, on the checked page; what is only there in the layer is told at the control that opens it. */
    const tell = async (it, trigger, f) => { const on = await inIt(page, FIND, it).catch(() => ({})); await page.evaluate(([at, f]) => { const el = document.querySelector(at); if (el) window.__wrkr.findings.push({ ...f, el }); }, [on.at ?? trigger, on.at ? f : { ...f, detail: `in what it opens, ${it.who.split(' | ').slice(0, 2).filter(Boolean).map((x, i) => (i ? `"${x.slice(0, 60)}"` : `<${x}>`)).join(' ')} ${f.detail ?? 'cannot be reached with Tab'}` }]); };
    if (P.have < P.of) { const n = (await markTriggers(page, false)).length - ids.length; count.left(`${n} on the page`, APART, n); }
    // (All of them, until the time is over: one that takes no focus or opens nothing costs next to nothing.)
    // Each trigger gets an equal share of the time left (run-time budget). The per-leaf clicks for
    // layer-control-unreachable load the page anew each, so they come when every trigger was tried.
    const inLayers = [];
    for (const [ti, id] of ids.entries()) {
      if (overBudget()) { count.left(`triggers from ${id}`, OVER, ids.length - ti); break; }
      const until = Date.now() + (deadline.at - Date.now()) / (ids.length - ti);
      const lost = await mark(id), there = lost ? null : await inIt(page, FIND, known.get(id)).catch(() => ({ why: 'gone from the page meanwhile' }));
      if (lost || there.why) { count.left(`trigger ${id} ${known.get(id)?.who ?? ''}`, lost ?? there.why); continue; }
      const tt = Date.now();
      const ph = [];
      const took = (n) => ph.push(`${n}:${Date.now() - tt}`);
      await installIdleTracker(probe);
      // The trigger must be a control that takes focus: Enter goes to the
      // focused element, so a trigger that can't be focused triggers nothing
      // (CHECKER_ISSUES.md #6: headers and skip links were reported).
      // One visible-element scan before Enter serves both the layer search and
      // the effect record (big pages: each scan is a few hundred ms).
      // Two evaluations per trigger: focus + start recording + arm the idle
      // tracker; then (after Enter) wait in the page for the reaction, stop
      // recording and find the layers, reusing the recorder's visible sets.
      const start = await probe.evaluate((id) => {
        const t = document.querySelector(`[data-wrkr-tr="${id}"]`);
        t?.focus();
        if (!t) return { why: 'gone' };
        if (document.activeElement !== t) return { why: 'focus', tag: `<${t.localName}>` };
        window.__wrkrFx.start();
        window.__wrkrShown = window.__wrkrFxRec.seen;
        const tr = window.__wrkrIdle;
        if (tr) { tr.armed = ++tr.cause; tr.open = 0; }
        return { url: location.href, cause: tr?.cause ?? 0 };
      }, id);
      if (start.why === 'gone') { count.left(`trigger ${id}`, 'gone after what was tried before it'); continue; }
      if (start.why) { count.none(`trigger ${id} ${start.tag}`, 'it takes no focus, so Enter does not start it'); continue; }
      const startUrl = start.url;
      P.state.navs = []; P.state.popups = []; P.state.asked.clear();
      await probe.keyboard.press('Enter');
      took('pre');
      const after = await probe.evaluate(async ([id, cause, budget]) => {
        const tr = window.__wrkrIdle;
        if (tr && cause) {
          tr.armed = 0; tr.open = 0;
          const end = performance.now() + budget;
          await new Promise((resolve) => { const poll = () => (window.__wrkrPending(cause) === 0 || performance.now() > end ? resolve() : tr.setTimeout.call(window, poll, 16)); poll(); });
        }
        const fx = window.__wrkrFx.stop();
        const t = document.querySelector(`[data-wrkr-tr="${id}"]`);
        if (!t) return { fx, res: null, gone: true };
        // A layer is anything the activation made appear (it was not visible
        // before: pre-existing layers are not this trigger's) that floats over
        // the page (fixed/absolute) and can take focus, whatever its role, or
        // a newly shown dialog/menu/listbox. It must be exposed to assistive
        // technology: not aria-hidden or inert (CHECKER_ISSUES.md #6).
        const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
        const exposed = (e) => !e.closest('[aria-hidden="true"], [inert]');
        const rec = window.__wrkrFxRec;
        const appeared = [...rec.now].filter((e) => !rec.seen.has(e) && exposed(e));
        const floating = appeared.filter((e) => ['fixed', 'absolute'].includes(getComputedStyle(e).position) && (e.matches(FOCUSABLE) || e.querySelector(FOCUSABLE)));
        const byRole = appeared.filter((e) => e.matches('dialog[open], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]'));
        const layers = [...new Set([...byRole, ...floating.filter((e) => !floating.some((o) => o !== e && o.contains(e)))])]
          .filter((e) => !e.contains(t));
        if (!layers.length) return { fx, res: null };
        const path = (e) => { const p = []; for (; e && e !== document.body; e = e.parentElement) p.unshift(`${e.tagName.toLowerCase()}:nth-child(${[...e.parentElement.children].indexOf(e) + 1})`); return `body > ${p.join(' > ')}`; };
        window.__wrkrLayers = layers;
        return { fx, res: { focusInside: layers.some((l) => l.contains(document.activeElement)), trigger: path(t), layer: path(layers[0]), layers: layers.map(path) } };
      }, [id, start.cause, SETTLE_BUDGET_MS]).catch(() => ({ fx: { tokens: ['unknown'] }, res: null }));
      took('settle');
      const fx = after.fx;
      if (after.gone) count.left(`trigger ${id}`, 'drawn anew when it was pressed, so what it opened was not looked at'); else count.tried();
      const changed = fx.tokens.length > 0 || P.state.popups.length > 0;
      const res = after.res;
      took('res');
      // Outside so far. An app moves the focus once its layer is drawn, has slid in, or what it shows is there: looked at in between,
      // that is a fault that comes and goes. So it is looked at again at rest; a layer that never comes to rest in the time there is, nobody says anything about.
      const inside = () => probe.evaluate(() => window.__wrkrLayers.some((l) => l.contains(document.activeElement)));
      const rest = async (cause) => { try { return (await atRest(probe, { cause, asked: P.state.asked, until })) ? { inside: await inside() } : null; } catch { return null; } };
      const now = res && !res.focusInside ? await rest(start.cause) : null;
      if (now && !now.inside && await probe.evaluate(() => window.__wrkrLayers.some((l) => l.isConnected && l.checkVisibility?.())).catch(() => false)) {
        // A layer that comes next in the focus order (a disclosure menu right
        // after its button) keeps the order meaningful: one Tab reaches it.
        const tab = await baseline(probe);
        await probe.keyboard.press('Tab');
        const nextInside = (await rest(tab))?.inside ?? true;
        if (!nextInside) {
          const shown = await twin(probe, res.layer, page);
          await page.evaluate((r) => {
            const el = document.querySelector(r.trigger);
            const layer = r.on && document.querySelector(r.on);
            if (el) window.__wrkr.findings.push({ rule: 'wrkr/layer-opens-without-focus', kind: 'fail', sc: ['2.4.3'], el, instances: layer ? [layer] : [], detail: `Enter opens ${r.layer}; focus stays outside it and the next Tab doesn't reach it` });
          }, { trigger: there.at, layer: res.layer, on: shown.at ?? null });
        }
        // Back to where Enter left focus, for the reachability checks below.
        await probe.evaluate((p) => document.querySelector(p)?.focus(), res.trigger).catch(() => {});
      }
      // Every control in the open layer must be reachable with Tab (2.1.1):
      // from where Enter left focus, press Tab as many times as the layer has
      // controls, plus the presses needed to get into it (counted from the
      // trigger's position in document order, capped by the page's focusable
      // count), and record which layer controls ever get focus. v0.6.3
      // pressed Tab once per focusable on the whole page for every layer.
      if (res) {
        const total = await probe.evaluate((layerPath) => {
          const layer = document.querySelector(layerPath);
          const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
          // A disabled control is meant to be skipped by Tab (it takes no input), so it is not owed focus.
          [...(layer?.querySelectorAll(FOCUSABLE) ?? [])].filter((e) => e.checkVisibility?.() && !e.matches(':disabled') && !e.closest('[inert]')).forEach((e, k) => e.setAttribute('data-wrkr-lc', String(k)));
          // The control focus is already on (the layer moved it there on open) is reached.
          window.__wrkrReached = new Set([document.activeElement?.getAttribute?.('data-wrkr-lc')].filter((k) => k != null));
          document.addEventListener('focusin', (e) => { const k = e.target?.getAttribute?.('data-wrkr-lc'); if (k !== null && k !== undefined) window.__wrkrReached.add(k); }, true);
          const all = [...document.querySelectorAll(FOCUSABLE)].filter((e) => e.checkVisibility?.());
          const inLayer = all.filter((e) => layer?.contains(e));
          const from = all.indexOf(document.activeElement);
          const firstIn = inLayer.length ? all.indexOf(inLayer[0]) : -1;
          const toLayer = from >= 0 && firstIn >= 0 ? (firstIn - from + all.length) % all.length : all.length;
          return Math.min(all.length, toLayer) + inLayer.length + 2;
        }, res.layer);
        for (let k = 0; k < total && !overBudget(); k++) await probe.keyboard.press('Tab');
        const unreached = await probe.evaluate(() => [...document.querySelectorAll('[data-wrkr-lc]')]
          .filter((e) => !window.__wrkrReached.has(e.getAttribute('data-wrkr-lc')))
          .map((e) => { const p = []; for (let x = e; x && x !== document.body; x = x.parentElement) p.unshift(`${x.tagName.toLowerCase()}:nth-child(${[...x.parentElement.children].indexOf(x) + 1})`); return `body > ${p.join(' > ')}`; }));
        if (unreached.length) {
          for (const at of unreached) { const it = await inIt(probe, KNOW, at).catch(() => null); if (it) await tell(it, there.at, { rule: 'wrkr/layer-control-unreachable', kind: 'fail', sc: ['2.1.1'] }); }
        }
        // Controls that aren't marked up as controls (a <span> with a click
        // handler delegated to the document): find them by behaviour. Click each
        // labelled, non-focusable leaf in the layer, in a freshly opened copy;
        // if the click changes the page, it's a control the keyboard can't use.
        const leaves = await probe.evaluate((layerPath) => {
          const layer = document.querySelector(layerPath);
          const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
          const path = (e) => { const p = []; for (let x = e; x && x !== document.body; x = x.parentElement) p.unshift(`${x.tagName.toLowerCase()}:nth-child(${[...x.parentElement.children].indexOf(x) + 1})`); return `body > ${p.join(' > ')}`; };
          return [...(layer?.querySelectorAll('*') ?? [])]
            .filter((e) => !e.children.length && e.checkVisibility?.() && !e.closest(FOCUSABLE) && (e.textContent.trim() || e.title || e.getAttribute('aria-label')))
            .map(path);
        }, res.layer);
        const asked = [];
        for (const at of leaves) asked.push(await inIt(probe, KNOW, at).catch(() => null));
        if (asked.length) inLayers.push({ id, on: there.at, leaves, asked });
      }
      // Back to the state before Enter when a layer opened or the URL
      // changed, cheapest way first: Escape, or Enter on the trigger again
      // (disclosures toggle); reload only if the page still differs (same
      // visible elements, same URL). Other changes (an accordion opened) are
      // kept: each trigger is judged against its own before-state, and on
      // busy pages "unchanged" is rarely true (ads, timers), so reloading for
      // them cost ~6 s per trigger.
      // A fragment change (Enter on an in-page link) only scrolls: put the
      // URL back in place.
      took('leaves');
      const moved = await probe.evaluate((url) => {
        if (location.href === url) return false;
        const a = new URL(location.href), b = new URL(url);
        a.hash = ''; b.hash = '';
        if (a.href !== b.href) return true;
        history.replaceState(history.state, '', url);
        return false;
      }, startUrl).catch(() => true);
      if (res || moved || P.state.popups.length) {
        const same = () => probe.evaluate((url) => {
          if (location.href !== url) return false;
          const now = [...document.querySelectorAll('body *')].filter((e) => e.checkVisibility?.());
          return now.length === window.__wrkrShown.size && now.every((e) => window.__wrkrShown.has(e));
        }, startUrl).catch(() => false);
        let back = false;
        // A script navigation (history API) is undone by going back; a layer
        // by Escape or by the trigger again.
        const undos = moved ? [() => probe.evaluate(() => history.back())]
          : [() => probe.keyboard.press('Escape'), async () => { await probe.evaluate((id) => document.querySelector(`[data-wrkr-tr="${id}"]`)?.focus(), id); await probe.keyboard.press('Enter'); }];
        for (const undo of undos) {
          const c = await baseline(probe);
          await undo().catch(() => {});
          await settle(probe, c);
          if ((back = await same())) break;
        }
        if (!back) probe = await P.load();
        took('undo');
      }
      if (process.env.WRKR_DEBUG) console.log('layer trigger', id, ph.join(' '), 'changed', changed, 'layer', !!res, 'moved', moved);
    }
    for (const [i, { id, on, leaves, asked }] of inLayers.entries()) {
      const until = Date.now() + (deadline.at - Date.now()) / (inLayers.length - i);
      for (const [li, leaf] of asked.entries()) {
        if (overBudget() || Date.now() > until) { count.left(`in the layer of trigger ${id}, from ${leaves[li]}`, 'in a layer when the time for it was over', asked.length - li); break; }
        probe = await P.load();
        await installIdleTracker(probe);
        const not = await mark(id);
        if (!leaf || not) { count.left(`${leaves[li]} in the layer of trigger ${id}`, not ?? 'gone from the page meanwhile'); continue; }
        await probe.evaluate((id) => document.querySelector(`[data-wrkr-tr="${id}"]`)?.focus(), id);
        let before = await baseline(probe);
        await probe.keyboard.press('Enter');
        await settle(probe, before);
        const beforeHtml = await probe.evaluate(() => document.body.innerHTML.length + ':' + [...document.querySelectorAll('body *')].filter((e) => e.checkVisibility?.()).length);
        before = await baseline(probe);
        const here = await inIt(probe, FIND, leaf).catch(() => ({ why: APART }));
        if (here.why) { count.left(`${leaves[li]} in the layer of trigger ${id}`, here.why); continue; }
        const clicked = await probe.locator(here.at).click({ timeout: 2000 }).then(() => true).catch(() => false);
        if (!clicked) continue;
        await settle(probe, before);
        const afterHtml = await probe.evaluate(() => document.body.innerHTML.length + ':' + [...document.querySelectorAll('body *')].filter((e) => e.checkVisibility?.()).length);
        if (afterHtml !== beforeHtml) await tell(leaf, on, { rule: 'wrkr/layer-control-unreachable', kind: 'fail', sc: ['2.1.1'], detail: 'acts on click but cannot receive keyboard focus' });
      }
    }
  } finally {
    await count.done();
    await P.close();
  }
}

// ---------- probe pages: a fresh copy of the page to act on ----------
// Checks that click or press keys change the page; they act on a second page
// loaded from the same URL in the same context (so a replayed snapshot is
// replayed again), never on the page being checked. Navigation the probe
// starts is recorded and aborted, so the probe stays on its page; popups are
// recorded and closed.
//
// A copy is ready when it is the page: every control of the checked page stands in it at the same place, and what listens there
// listens here. "load" does not say that: an app draws itself after it, and a check that looked at once found nothing to press, on
// most runs, and said nothing. Who listens, the browser is asked (getEventListeners), of each element and of document, window and
// body: an app that listens for all its buttons at one place has nothing on the buttons, and then that one place is waited for.
// Controls that never come (a page that is another one each time, a state that is not at its address) are waited for until the copy
// is as quiet as a page has to be to be checked (cli/states.js). Then what did come is tried, and what did not is named in the report.
//
// And the one that is pressed has to be the one that is meant: two buttons that changed places stand where the other one stood.
// So a control is known by what it is, not by its place (WHO): its tag, what it says itself, its name, where it leads, and in a
// copy that was marked the line that draws it. One that reads differently now, and stands nowhere else, is left out. Two that agree
// in all of that are not told apart: whichever is pressed, a person could not say which it was either.
const QUIET_BUDGET_MS = 5000;
const WHO = `(e, inner) => {
  const squeeze = (t) => (t ?? '').replace(/\\s+/g, ' ').trim(), text = (n) => (n.nodeType === 3 ? n.data : n.nodeType !== 1 || n.matches('script, style, template') || inner(n) ? '' : [...n.childNodes].map(text).join(''));
  // (The words of controls inside it are theirs.)
  const said = squeeze([...e.childNodes].map(text).join('')), at = ['role', 'type', 'name', 'aria-label', 'title', 'alt', 'placeholder', 'href'].flatMap((a) => (e.hasAttribute(a) ? [a + '=' + squeeze(e.getAttribute(a))] : []));
  return [e.localName, said, ...at, ...e.getAttributeNames().filter((n) => /^data-wrkr-s\\d+$/.test(n)).sort()].join(' | ');
}`;
const CONTROL = 'a[href], button, input, select, textarea, summary, [tabindex], [role], [onclick], [aria-haspopup], [aria-expanded]';
const PLACE = `(e) => { const p = []; for (let x = e; x && x !== document.body && x !== document.documentElement; x = x.parentElement) p.unshift(x.localName + ':nth-child(' + ([...x.parentElement.children].indexOf(x) + 1) + ')'); return e === document.body ? 'body' : e === document.documentElement ? 'html' : ['body', ...p].join(' > '); }`;
const OUTLINE = `(() => {
  const l = (e, ...types) => { const on = getEventListeners(e); return types.flatMap((t) => on[t] ?? []).filter((x) => x.listener !== window.__wrkrIdle?.input).length; };
  const CLICK = ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'], KEYS = ['keydown', 'keyup', 'keypress'], MOVE = ['touchstart', 'touchmove', 'pointermove', 'mousemove'];
  const at = (e) => { const p = []; for (let x = e; x && x !== document.body; x = x.parentElement) p.unshift([...x.parentElement.children].indexOf(x)); return e.localName + ' ' + p.join(); };
  const out = [['document', document], ['window', window], ['body', document.body]].flatMap(([n, e]) => (e ? [['clicks', CLICK], ['keys', KEYS]].flatMap(([k, types]) => Array.from({ length: l(e, ...types) }, (_, i) => 'the ' + n + ' listening to ' + k + ' (' + (i + 1) + ')')) : []));
  const all = new Map();
  for (const e of document.body?.querySelectorAll('*') ?? []) { const hears = l(e, ...CLICK, ...MOVE) > 0; if (hears || e.matches(${JSON.stringify(CONTROL)})) { all.set(e, hears); out.push(at(e) + (hears ? ' 1' : ' 0')); } }
  // (Who each of them was when the page was opened, before anything was tried on it.)
  const who = ${WHO};
  window.__wrkrWho = new Map([...all.keys()].map((e) => [e, who(e, (n) => all.has(n))]));
  return out;
})()`;
/** In page: { who, at } of the element a selector finds: as it was at the start, or as it is when it came later. null: there is none. */
const KNOW = `(sel) => { const e = document.querySelector(sel), was = window.__wrkrWho; return e && { who: was?.get(e) ?? (${WHO})(e, (n) => was?.has(n) || n.matches(${JSON.stringify(CONTROL)})), at: (${PLACE})(e) }; }`;
/** In page: where that one stands here. { at } | { why }. */
const FIND = `({ who, at }) => {
  const of = ${WHO}, was = window.__wrkrWho, read = (e) => was?.get(e) ?? of(e, (n) => was?.has(n) || n.matches(${JSON.stringify(CONTROL)})), here = document.querySelector(at);
  if (here && read(here) === who) return { at };
  const l = [...document.querySelectorAll(who.split(' | ')[0])].filter((e) => read(e) === who);
  return l.length === 1 ? { at: (${PLACE})(l[0]) } : { why: l.length ? 'that changed their place, with others that read the same' : here ? 'where something else stands in the copy of the page (another text, name or target)' : ${JSON.stringify(APART)} };
}`;
const inIt = (pg, fn, arg) => pg.evaluate(`(${fn})(${JSON.stringify(arg)})`);
/** The control that `sel` finds in one of the two pages, in the other: { at: a selector there } | { why }. */
const twin = async (from, sel, to) => { try { const it = await inIt(from, KNOW, sel); return it ? await inIt(to, FIND, it) : { why: 'gone from the page meanwhile' }; } catch (e) { return { why: `that could not be looked for (${String(e.message ?? e).split('\n')[0].slice(0, 80)})` }; } };

export async function outline(page, cdp = null) {
  const own = cdp ?? await page.context().newCDPSession(page);
  try { return (await own.send('Runtime.evaluate', { includeCommandLineAPI: true, returnByValue: true, expression: OUTLINE })).result?.value ?? []; } catch { return []; } finally { if (!cdp) await own.detach().catch(() => {}); }
}
/** What of the first does not stand in the second (one that listens there and did not here is the same control). */
const absent = (like, there) => { const is = new Set(there); return like.filter((x) => !is.has(x) && !(x.endsWith(' 0') && is.has(`${x.slice(0, -1)}1`))); };
/** Told once a page: what its copy never had, by name. The rest of the page was tried. */
const tellAbsent = (page, gone, of) => page.evaluate(([gone, of]) => {
  if (!window.__wrkr || window.__wrkr.tried?.some((t) => t.check === 'copy')) return;
  const said = gone.map((x) => {
    const m = /^(\S+) ([\d,]*) ([01])$/.exec(x); // (a control: its tag, its place, whether it listens)
    if (!m) return x;
    let e = document.body; for (const i of m[2] ? m[2].split(',') : []) e = e?.children[i];
    const name = (e?.getAttribute('aria-label') || e?.innerText || e?.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return `<${m[1]}>${name ? ` "${name}"` : ''}`;
  }), names = [...new Set(said)];
  (window.__wrkr.tried ??= []).push({ check: 'copy', tried: of - gone.length, of, why: `${gone.length} did not come, or did not listen, when the page was opened again to try things in: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`, rules: [] });
}, [gone, of]).catch(() => {});

export async function openProbe(page) {
  const url = page.url(), like = await page.evaluate(() => window.__wrkr?.like ?? null).catch(() => null) ?? await outline(page);
  const state = { navs: [], popups: [], dialogs: [], errors: [], asked: new Set(), armed: false };
  const P = { state, of: like.length, have: like.length, gone: [] };
  // (What never came in one copy is not waited for in the next.)
  const ready = async (pg) => {
    let quiet = false;
    pg.waitForLoadState('networkidle', { timeout: QUIET_BUDGET_MS }).catch(() => {}).then(() => { quiet = true; });
    for (;;) {
      const last = quiet || overBudget(), gone = absent(like, await outline(pg, pg.__wrkrMe.cdp)), have = like.length - gone.length;
      if (have >= P.have || last) { P.have = have; P.gone = gone; return; }
      await new Promise((ok) => setTimeout(ok, 16));
    }
  };
  // A page copy, loaded and armed. The events of a copy count only while it
  // is the current probe.
  const make = async () => {
    const pg = await page.context().newPage();
    const me = { pg, armed: false, cdp: await page.context().newCDPSession(pg) };
    pg.__wrkrMe = me;
    const current = () => P.probe === pg;
    pg.on('dialog', (d) => { if (current()) state.dialogs.push(d.type()); d.dismiss().catch(() => {}); });
    pg.on('pageerror', (e) => { if (current()) state.errors.push(String(e.message ?? e).slice(0, 100)); });
    pg.on('popup', (p) => { if (current()) state.popups.push(p.url()); p.close().catch(() => {}); });
    // (Nobody waits for the answer to a ping, and a stream of events is open for as long as the page is.)
    pg.on('request', (rq) => { if (current() && !['ping', 'eventsource'].includes(rq.resourceType())) state.asked.add(rq); });
    for (const e of ['requestfinished', 'requestfailed']) pg.on(e, (rq) => state.asked.delete(rq));
    await pg.route('**/*', (route) => {
      const req = route.request();
      if (me.armed && req.isNavigationRequest() && req.frame() === pg.mainFrame()) {
        // Answered 204 No Content: the HTML navigation algorithm then leaves
        // the current document in place. (Aborting the request replaced the
        // probe with the browser's error page.)
        if (current()) state.navs.push(req.url());
        return route.fulfill({ status: 204, body: '' }).catch(() => {});
      }
      return route.fallback().catch(() => {});
    });
    await pg.goto(url, { waitUntil: 'load', timeout: 20000 }).catch(() => pg.waitForLoadState('domcontentloaded').catch(() => {}));
    await installIdleTracker(pg);
    await ready(pg);
    await pg.evaluate(PROBE_HELPERS).catch(() => {});
    me.armed = true;
    return pg;
  };
  // Fresh state = the page loaded again in the same copy. (A copy loaded in
  // the background ahead of time was tried: on heavy pages the background
  // load slowed the copy in use more than it saved.)
  P.load = async () => {
    const pg = P.probe;
    if (!pg || pg.isClosed()) { P.probe = await make(); state.dirty = false; return P.probe; }
    const me = pg.__wrkrMe;
    me.armed = false;
    await pg.goto(url, { waitUntil: 'load', timeout: 20000 }).catch(() => pg.waitForLoadState('domcontentloaded').catch(() => {}));
    await installIdleTracker(pg);
    await ready(pg);
    await pg.evaluate(PROBE_HELPERS).catch(() => {});
    me.armed = true;
    state.dirty = false;
    return pg;
  };
  P.probe = await make();
  if (P.gone.length) await tellAbsent(page, P.gone, P.of);
  if (process.env.WRKR_DEBUG) console.log(`  copy of ${url}: ${P.have} of ${P.of} controls${P.gone.length ? `; not there: ${P.gone.slice(0, 5).join('; ')}` : ''}`);
  state.dirty = false;
  P.close = async () => { await P.probe?.close().catch(() => {}); };
  return P;
}

// In-page helpers for observing what an action does (serialized into the probe).
// An effect is a set of tokens: navigation or popup to a URL, a URL change by
// script (history API, fragment), focus moving to an element, elements that
// became visible or hidden, and state attributes that changed (aria-expanded,
// -pressed, -checked, -selected, -current, open, hidden).
const PROBE_HELPERS = `(() => {
  const path = (e) => { const p = []; for (let x = e; x && x.parentElement && x !== document.body; x = x.parentElement) p.unshift(x.tagName.toLowerCase() + ':nth-child(' + ([...x.parentElement.children].indexOf(x) + 1) + ')'); return 'body > ' + p.join(' > '); };
  const visible = () => { const s = new Set(); for (const e of document.querySelectorAll('body *')) if (e.checkVisibility()) s.add(e); return s; };
  const STATE = ['aria-expanded', 'aria-pressed', 'aria-checked', 'aria-selected', 'aria-current', 'open', 'hidden'];
  // The visible-element scans (a few hundred ms on big pages) are skipped
  // when the DOM did not change: a mutation observer watches the whole page
  // between actions and during each one; with no mutation (and no URL
  // change) the visible set is the one measured last.
  const held = (e) => (e.matches('[type=checkbox], [type=radio]') ? String(e.checked) : e.type === 'password' ? String(e.value.length) : e.value), short = (s) => s.replace(/\\s+/g, ' ').trim().slice(0, 60);
  let quiet = false, last = null;
  const watch = new MutationObserver(() => { quiet = false; });
  watch.observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
  window.__wrkrFx = {
    path,
    start() {
      if (watch.takeRecords().length) quiet = false; // mutations not yet delivered
      const reuse = quiet && last && last.url === location.href;
      const rec = { url: location.href, focus: document.activeElement, seen: reuse ? last.now : visible(), attrs: new Set() };
      rec.obs = new MutationObserver((ms) => { for (const m of ms) rec.attrs.add(m.target); });
      rec.obs.observe(document.body, { attributes: true, attributeFilter: STATE, subtree: true });
      // What it says and what a field holds: a counter that goes up shows nothing new, and is what the click was for.
      rec.moved = new MutationObserver((ms) => rec.changes.push(...ms)); rec.changes = [];
      rec.moved.observe(document.body, { characterData: true, characterDataOldValue: true, childList: true, attributes: true, attributeFilter: ['class', 'style'], attributeOldValue: true, subtree: true });
      rec.held = new Map([...document.querySelectorAll('input, select, textarea')].map((e) => [e, held(e)]));
      quiet = true;
      window.__wrkrFxRec = rec;
    },
    stop() {
      const rec = window.__wrkrFxRec;
      for (const m of rec.obs.takeRecords()) rec.attrs.add(m.target);
      rec.changes.push(...rec.moved.takeRecords());
      rec.obs.disconnect(); rec.moved.disconnect();
      if (watch.takeRecords().length) quiet = false;
      const now = quiet && location.href === rec.url ? rec.seen : visible();
      last = { url: location.href, now };
      quiet = true;
      rec.now = now;
      const tokens = [];
      // The topmost of what changed: an element whose parent changed the same way is part of it.
      // (Shown used to require the parent to be not visible now, which only content
      // inside display:contents can be: a click that showed a panel was never seen.)
      const shown = [...now].filter((e) => !rec.seen.has(e) && !(now.has(e.parentElement) && !rec.seen.has(e.parentElement)));
      const hidden = [...rec.seen].filter((e) => !now.has(e) && !(rec.seen.has(e.parentElement) && !now.has(e.parentElement)));
      for (const e of shown) tokens.push('show:' + path(e));
      for (const e of hidden) tokens.push('hide:' + (e.isConnected ? path(e) : 'removed'));
      for (const e of rec.attrs) if (e.isConnected) for (const a of STATE) if (e.hasAttribute(a)) tokens.push('state:' + path(e) + '[' + a + '=' + e.getAttribute(a) + ']');
      if (location.href !== rec.url) tokens.push('nav:' + location.href);
      const both = (e) => e?.isConnected && now.has(e) && rec.seen.has(e), text = (l) => [...l].filter((n) => n.nodeType === 3).map((n) => n.data).join('');
      const says = new Set(), looks = new Set();
      for (const m of rec.changes) {
        if (m.type === 'attributes') { if ((m.target.getAttribute(m.attributeName) ?? '') !== (m.oldValue ?? '') && both(m.target)) looks.add(m.target); }
        else if (m.type === 'characterData' ? m.oldValue !== m.target.data : text(m.addedNodes) !== text(m.removedNodes)) says.add(m.type === 'characterData' ? m.target.parentElement : m.target);
      }
      for (const e of says) if (both(e)) tokens.push('text:' + path(e) + '=' + short(text(e.childNodes)));
      for (const [e, was] of rec.held) if (e.isConnected && held(e) !== was) tokens.push('value:' + path(e) + '=' + short(held(e)));
      const f = document.activeElement;
      // HTML focusing on click: a pointer press focuses the nearest focusable
      // inclusive ancestor of its target. That is the browser's, not the page's.
      const byDefault = f && window.__wrkrFxTarget && f.contains(window.__wrkrFxTarget);
      const focus = f && f !== rec.focus && f !== document.body && !byDefault ? { path: path(f), tabbable: f.tabIndex >= 0 && f.checkVisibility() } : null;
      window.__wrkrFxTarget = null;
      return { tokens: [...new Set(tokens)], focus, looks: looks.size };
    },
  };
})()`;

// ---------- 2.1.1 / 4.1.2 pointer-only controls ----------
// An element with a pointer listener (click/mousedown/mouseup/pointerdown) that
// isn't a native control is a candidate. WCAG 2.1.1 requires the
// *functionality* to be operable by keyboard, not every listener, and 4.1.2
// applies to user interface components (Understanding 2.1.1 and 4.1.2;
// real-site study CHECKER_ISSUES.md #1: wrappers whose click a real control
// already provides were 0/30 true). So the verdict comes from observation, in a
// probe copy of the page:
//   1. click the element where it is hit-testable and not covered by a
//      control inside it (otherwise every click lands on that control);
//   2. record the effect (navigation, popup, URL change, focus, elements
//      shown/hidden, state attributes). No effect: no functionality, no finding;
//   3. look for a keyboard path to the same effect: focus landing on a
//      tabbable element (Tab reaches it); a tabbable link to the same URL
//      (HTML: Enter follows a link's href); Enter/Space on the element itself
//      when focusable; Enter on each focusable descendant; Escape; Enter on
//      controls inside content the click hid (a dialog's own Close button);
//   4. an effect only made of shown/hidden/state tokens must reproduce on a
//      second click in a fresh copy (content that changes by itself, such as
//      carousels and timed popups, is not the click's effect).
// Verdicts: no keyboard path -> click-not-keyboard-accessible (element not
// focusable) or custom-control-ignores-keys (focusable); a pointer-operated
// component with no interactive role -> click-without-role, unless the
// keyboard path is a real control inside or elsewhere (then the element is a
// wrapper, not a component).
const NATIVE_CONTROL = 'a[href], button, input:not([type=hidden]), select, textarea, summary, iframe, audio[controls], video[controls], option, [contenteditable=""], [contenteditable="true"]';
const INTERACTIVE_ROLE = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'textbox', 'combobox', 'slider', 'spinbutton', 'searchbox', 'treeitem', 'gridcell', 'row'];

export async function pointerOnlyControls(page) {
  const candidates = await page.evaluate(([NATIVE]) => {
    const path = (e) => { const p = []; for (let x = e; x && x.parentElement && x !== document.body; x = x.parentElement) p.unshift(`${x.tagName.toLowerCase()}:nth-child(${[...x.parentElement.children].indexOf(x) + 1})`); return `body > ${p.join(' > ')}`; };
    return [...document.querySelectorAll('[data-wrkr-click]')].filter((el) => {
      if (el.matches(NATIVE) || !el.checkVisibility()) return false;
      // HTML: a label's activation behaviour is its control's, which is keyboard operable.
      if (el.closest('label')?.control) return false;
      // HTML: a click on content inside a link or button activates that
      // link or button, which is keyboard operable (judged v0.7 calibration:
      // icons inside links and buttons were 6 of 10 click findings).
      if (el.parentElement?.closest(NATIVE)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !el.getRootNode().host;
    }).map((el) => { const p = path(el); el.setAttribute('data-wrkr-pc', p); return p; });
  }, [NATIVE_CONTROL]);
  if (process.env.WRKR_DEBUG) console.log('pointer candidates', candidates.length);
  if (!candidates.length) return;
  const report = (p, finding) => page.evaluate(([p, f]) => {
    const el = [...document.querySelectorAll('[data-wrkr-pc]')].find((e) => e.getAttribute('data-wrkr-pc') === p);
    if (el) window.__wrkr.findings.push({ ...f, el });
  }, [p, finding]);

  const P = await openProbe(page), count = tally(page, 'pointer', ['wrkr/click-not-keyboard-accessible', 'wrkr/custom-control-ignores-keys', 'wrkr/click-without-role']);
  try {
    // Where to click: a point on the element where hit-testing returns the
    // element or a non-control descendant, preferring the element's own box,
    // then its own rendered content (text, images), in document order.
    const aim = (p) => P.probe.evaluate(([p, NATIVE, ROLES]) => {
      const el = document.querySelector(p);
      if (!el?.checkVisibility()) return { none: !el };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const ROLE_SEL = ROLES.map((r) => `[role=${r}]`).join(',');
      // A control inside the element (not the element itself).
      const controlIn = (n) => { const c = n.closest(NATIVE) || n.closest(ROLE_SEL); return c && c !== el && el.contains(c) ? c : null; };
      const hit = (x, y) => {
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
        const t = document.elementFromPoint(x, y);
        return t && el.contains(t) && !controlIn(t) ? { x, y, at: t === el ? 'own box' : `<${t.tagName.toLowerCase()}>` } : null;
      };
      const r = el.getBoundingClientRect();
      for (const [x, y] of [[r.left + r.width / 2, r.top + r.height / 2], [r.left + 1, r.top + 1], [r.right - 1, r.top + 1], [r.left + 1, r.bottom - 1], [r.right - 1, r.bottom - 1]]) {
        const h = hit(x, y);
        if (h) return h;
      }
      // Then its own rendered content (text and images), in document order.
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (n.nodeType === 3 ? !n.textContent.trim() : !['IMG', 'svg', 'PICTURE', 'CANVAS', 'VIDEO'].includes(n.tagName)) continue;
        if (controlIn(n.nodeType === 3 ? n.parentElement : n)) continue;
        const range = document.createRange(); range.selectNodeContents(n);
        const q = (n.nodeType === 3 ? range : n).getBoundingClientRect();
        const h = q.width > 0 && q.height > 0 && hit(q.left + q.width / 2, q.top + q.height / 2);
        if (h) return h;
      }
      return null;
    }, [p, NATIVE_CONTROL, INTERACTIVE_ROLE]);

    // Run an action and return its effect.
    const observe = async (act) => {
      P.state.navs = []; P.state.popups = []; P.state.dialogs = []; P.state.errors = [];
      await P.probe.evaluate(() => window.__wrkrFx.start());
      const before = await baseline(P.probe);
      await act();
      await settle(P.probe, before);
      const fx = await P.probe.evaluate(() => window.__wrkrFx.stop()).catch(() => ({ tokens: ['nav:unknown'], focus: null }));
      const tokens = [...fx.tokens, ...P.state.navs.map((u) => `nav:${u}`), ...P.state.popups.map((u) => `popup:${u}`), ...P.state.dialogs.map((d) => `dialog:${d}`)];
      // Anything but an aborted navigation changed the probe: reload before the next action.
      if (fx.tokens.length || P.state.popups.length || P.state.dialogs.length || P.state.errors.length) P.state.dirty = true;
      else await P.probe.evaluate(() => document.activeElement?.blur()).catch(() => {});
      return { tokens: [...new Set(tokens)], focus: fx.focus, looks: fx.looks ?? 0, errors: [...P.state.errors] };
    };
    const fresh = async () => { if (P.state.dirty) await P.load(); };
    const click = async (p) => {
      await fresh();
      const on = await twin(page, `[data-wrkr-pc="${p}"]`, P.probe);
      if (on.why) return { left: on.why };
      const at = await aim(on.at);
      if (!at || !('x' in at)) return at && { left: at.none ? APART : 'not shown in the copy of the page that is acted on' };
      await P.probe.mouse.move(at.x, at.y);
      await settle(P.probe, await baseline(P.probe));
      await P.probe.evaluate(([x, y]) => { window.__wrkrFxTarget = document.elementFromPoint(x, y); }, [at.x, at.y]);
      const fx = await observe(() => P.probe.mouse.click(at.x, at.y));
      return { ...fx, at, on: on.at };
    };
    // Effects match when they share a navigation/popup URL or any shown, hidden
    // or state token: the keyboard reaches the click's function.
    const same = (a, b) => a.tokens.some((t) => b.tokens.includes(t));

    // Each candidate gets an equal share of the time left (a run-time budget
    // split, not a threshold): a search for a keyboard path cut short by it
    // ends in review, never in a fail.
    for (const [ci, p] of candidates.entries()) {
      if (overBudget()) { count.left(`from ${p}`, OVER, candidates.length - ci); break; }
      const until = Date.now() + (deadline.at - Date.now()) / (candidates.length - ci);
      const late = () => overBudget() || Date.now() > until;
      const tc = Date.now();
      const c = await click(p).catch((e) => ({ err: e.message }));
      if (process.env.WRKR_DEBUG) console.log('pointer', Date.now() - tc, p.slice(-60), JSON.stringify(c)?.slice(0, 300));
      if (!c) { count.none(p, 'no point of it can be hit outside its controls: every click is a control\'s'); continue; }
      if (c.err || c.left) { count.left(p, c.left ?? `that could not be clicked (${c.err.split('\n')[0]})`); continue; }
      count.tried();
      // The handler threw: what it was meant to do can't be observed. Review.
      if (!c.tokens.length && c.errors.length) {
        await report(p, { rule: 'wrkr/click-not-keyboard-accessible', kind: 'review', sc: ['2.1.1'], detail: `click on ${c.at.at} throws (${c.errors[0]}); its effect can't be observed` });
        continue;
      }
      const know = (at) => inIt(P.probe, KNOW, at).catch(() => null), unsure = (why) => { count.tried(-1); count.left(p, why); };
      if (!c.tokens.length && !c.focus) {
        if (c.looks) unsure('whose click changed only a class or a style, which is not compared with what the keyboard does');
        else count.none(p, 'did nothing when it was clicked: nothing came, went, changed its text, its state or the address');
        continue;
      }
      // It does something: a pointer target (2.5.8 counts it).
      await page.evaluate((p) => [...document.querySelectorAll('[data-wrkr-pc]')].find((e) => e.getAttribute('data-wrkr-pc') === p)?.setAttribute('data-wrkr-acts', ''), p);
      // Focus moved to a tabbable element: Tab reaches the same place.
      if (!c.tokens.length && c.focus?.tabbable) continue;
      if (!c.tokens.length) { unsure('whose click only puts the focus on something Tab does not come to'); continue; }
      // A tabbable link to the same URL (HTML: Enter follows the hyperlink).
      const navs = c.tokens.filter((t) => t.startsWith('nav:') || t.startsWith('popup:')).map((t) => t.slice(t.indexOf(':') + 1));
      const hiddenTargets = [];
      for (const t of c.tokens) if (t.startsWith('hide:body')) { const it = await know(t.slice(5)); if (it) hiddenTargets.push(it); }
      // (What it is and what is around it is read as it was before the click, which can draw all of it anew.)
      await fresh();
      const on = await twin(page, `[data-wrkr-pc="${p}"]`, P.probe);
      if (on.why) { unsure(on.why); continue; }
      const info = await P.probe.evaluate(([p, navs, NATIVE, ROLES]) => {
        const el = document.querySelector(p);
        const tabbable = (e) => e.tabIndex >= 0 && e.checkVisibility() && !e.closest('[inert]');
        const sameUrl = navs.length > 0 && [...document.querySelectorAll('a[href]')].some((a) => tabbable(a) && navs.includes(a.href));
        const role = el?.getAttribute('role');
        return {
          sameUrl,
          focusable: !!el && el.tabIndex >= 0,
          hasRole: !!el && (el.matches(NATIVE) || ROLES.includes(role)),
          inside: el ? [...el.querySelectorAll(NATIVE + ', [tabindex]')].filter(tabbable).map(window.__wrkrFx.path) : [],
          // The nearest focusable ancestor: a component whose keyboard
          // handling covers the element (a media player region, say).
          // Controls next to it (inside its parent): a visible copy-link
          // button beside the clickable URL text, say.
          beside: el?.parentElement ? [...el.parentElement.querySelectorAll(NATIVE + ', [tabindex]')].filter((e) => !el.contains(e) && tabbable(e)).map(window.__wrkrFx.path) : [],
          above: (() => { for (let a = el?.parentElement; a && a !== document.body; a = a.parentElement) if (tabbable(a)) return window.__wrkrFx.path(a); return null; })(),
        };
      }, [on.at, navs, NATIVE_CONTROL, INTERACTIVE_ROLE]).catch(() => null);
      if (!info) { unsure('whose surroundings could not be read'); continue; }
      if (info.sameUrl) continue;
      // Keyboard actions, cheapest first; stop at the first that reproduces the effect.
      const actions = [
        ...(info.focusable ? ['Enter', ' '].map((key) => ({ via: 'self', target: on.at, key })) : []),
        ...info.inside.map((target) => ({ via: 'inside', target, key: 'Enter' })),
        ...(info.above ? ['Enter', ' '].map((key) => ({ via: 'inside', target: info.above, key })) : []),
        ...info.beside.map((target) => ({ via: 'inside', target, key: 'Enter' })),
        { via: 'escape', target: null, key: 'Escape' },
        ...hiddenTargets.map((h) => ({ via: 'hidden', within: h, key: 'Enter' })),
      ];
      for (const a of actions) if (a.target) a.who = await know(a.target);
      let path = null, cut = false, lost = null;
      // (Each load of the copy can have another order: the control that is focused is the one that was meant, or it was not tried.)
      const stands = async (who) => { const it = who && await inIt(P.probe, FIND, who).catch(() => null); if (!it?.at) lost = 'where a control that may do the same with the keyboard was not found again'; return it?.at; };
      for (const a of actions) {
        if (late()) { cut = true; break; }
        await fresh();
        const box = a.within && await stands(a.within);
        if (a.within && !box) continue;
        const targets = a.within
          ? await P.probe.evaluate(([h, NATIVE]) => [...(document.querySelector(h)?.querySelectorAll(NATIVE) ?? [])].filter((e) => e.tabIndex >= 0 && e.checkVisibility()).map(window.__wrkrFx.path), [box, NATIVE_CONTROL]).then((l) => Promise.all(l.map(know))).catch(() => [])
          : [a.target ? a.who : false];
        for (const who of targets) {
          if (late()) { cut = true; break; }
          await fresh();
          const target = who === false ? null : await stands(who);
          if (target === undefined) continue;
          await P.probe.evaluate((t) => { if (t) document.querySelector(t)?.focus(); else document.activeElement?.blur(); }, target).catch(() => {});
          const k = await observe(() => P.probe.keyboard.press(a.key));
          if (same(c, k)) { path = a.via; break; }
        }
        if (path) break;
      }
      if (path === 'inside' || path === 'hidden' || path === 'escape') continue; // a wrapper: the control inside (or the dialog) has the function
      if (!path && lost) { unsure(lost); continue; }
      if (!path) {
        // Content that changes by itself is not the click's effect: the
        // effect must reproduce in a fresh copy.
        const decisive = c.tokens.some((t) => t.startsWith('nav:') || t.startsWith('popup:'));
        if (!decisive) {
          if (late()) {
            await report(p, { rule: 'wrkr/click-not-keyboard-accessible', kind: 'review', sc: ['2.1.1'], detail: `click on ${c.at.at} ${c.tokens.slice(0, 3).join(', ')}; no keyboard path found, reproducing the effect ran out of time` });
            continue;
          }
          P.state.dirty = true;
          const again = await click(p).catch(() => null);
          if (!again?.tokens || !same(c, again)) { unsure(again?.left ?? 'that did something else when it was clicked again'); continue; }
        }
      }
      const detail = `click on ${c.at.at} ${c.tokens.slice(0, 3).join(', ')}${c.tokens.length > 3 ? ', …' : ''}`;
      if (!path && cut) {
        await report(p, { rule: 'wrkr/click-not-keyboard-accessible', kind: 'review', sc: ['2.1.1'], detail: `${detail}; the search for a keyboard path to the same effect ran out of time` });
        continue;
      }
      if (!path) await report(p, info.focusable
        ? { rule: 'wrkr/custom-control-ignores-keys', kind: 'fail', sc: ['2.1.1'], detail: `${detail}; Enter and Space on it, and Enter on the controls inside, do not` }
        : { rule: 'wrkr/click-not-keyboard-accessible', kind: 'fail', sc: ['2.1.1'], detail: `${detail}; not focusable, and no control inside or Escape does the same` });
      if (!info.hasRole) await report(p, { rule: 'wrkr/click-without-role', kind: 'fail', sc: ['4.1.2'], detail: `${detail}; no interactive role` });
    }
  } finally {
    await count.done();
    await P.close();
  }
}

// ---------- 3.1.2 language of parts ----------
export async function languageOfParts(page) {
  const blocks = await page.evaluate(() => {
    const out = [];
    let n = 0;
    for (const el of document.querySelectorAll('p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6, dd, figcaption, label, span, div')) {
      const own = [...el.childNodes].filter((t) => t.nodeType === 3).map((t) => t.textContent).join(' ').trim();
      if (own.length < 40 || !el.checkVisibility?.()) continue;
      const lang = (el.closest('[lang]')?.getAttribute('lang') ?? '').toLowerCase().split('-')[0];
      const id = String(n++);
      el.setAttribute('data-wrkr-lang', id);
      out.push({ id, text: own, lang, pageLang: el.closest('[lang]') === document.documentElement });
    }
    return out;
  });
  const ISO = { en: 'eng', fr: 'fra', de: 'deu', es: 'spa', it: 'ita', pt: 'por', nl: 'nld', sv: 'swe', da: 'dan', nb: 'nob', no: 'nob', fi: 'fin', pl: 'pol', cs: 'ces', ru: 'rus', uk: 'ukr', tr: 'tur', ar: 'arb', hi: 'hin', ja: 'jpn', zh: 'cmn', ko: 'kor' };
  // Detected language differs clearly from the declared one: the declared
  // language scores well below the winner (scores are relative to it).
  const mismatch = (text, lang) => {
    if (!lang || !ISO[lang]) return null;
    const ranked = francAll(text, { minLength: 10 });
    const [best] = ranked[0];
    if (best === 'und' || best === ISO[lang] || (ranked[1] && ranked[1][1] > 0.9)) return null;
    const declared = ranked.find(([l]) => l === ISO[lang])?.[1] ?? 0;
    return declared > 0.75 ? null : best;
  };
  // Whole page (3.1.1): judged on all of the page's text, which is long enough
  // for language identification to be reliable.
  // Only text whose language is the page's own: text inside an element with its
  // own lang attribute declares its language (HTML spec), so it's excluded.
  const page_ = await page.evaluate(() => {
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
    const own = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const host = n.parentElement;
      if (host?.closest('[lang]') === document.documentElement && host.checkVisibility?.() !== false && !host.closest('script, style, noscript')) own.push(n.textContent);
    }
    return { lang: (document.documentElement.getAttribute('lang') ?? '').toLowerCase().split('-')[0], text: own.join(' ').replace(/\s+/g, ' ').trim() };
  });
  const parts = blocks.map((b) => ({ ...b, best: mismatch(b.text, b.lang) }));
  // At least 200 characters (as fix/ requires before setting a page's lang):
  // a test page whose only text is "Empty legend" read as German.
  let pageMismatch = page_.text.length >= 200 ? mismatch(page_.text, page_.lang) : null;
  let how = 'page text';
  // On a page with little text, the page's passages can be clearer than all
  // of its text together (headings of two words blur the scores): when at
  // least two passages in the page's language and most of them read as the
  // same other language, the page's language is wrong, not each passage's.
  const own = parts.filter((b) => b.pageLang);
  const other = own.filter((b) => b.best);
  if (!pageMismatch && other.length >= 2 && other.length * 2 > own.length && other.every((b) => b.best === other[0].best)) {
    pageMismatch = other[0].best;
    how = `${other.length} of ${own.length} passages`;
  }
  if (pageMismatch) {
    await page.evaluate((d) => window.__wrkr.findings.push({ rule: 'wrkr/page-language-mismatch', kind: 'fail', sc: ['3.1.1'], detail: d, el: document.documentElement }), `${how} look${how === 'page text' ? 's' : ''} like ${pageMismatch}, declared ${page_.lang}`);
    return; // parts would all repeat the same mismatch
  }
  // Parts (3.1.2): short passages are where language identification is least
  // reliable, so a part that seems to be in another language is a review item.
  for (const b of parts) {
    if (b.best) await push(page, { rule: 'wrkr/language-of-part', kind: 'review', sc: ['3.1.2'], detail: `looks like ${b.best}, declared ${b.lang}` }, 'data-wrkr-lang', b.id);
  }
}

// ---------- 3.2.2 on input: a select that changes context as soon as it changes ----------
// In a fresh copy of the page, change each select with the keyboard (as a
// keyboard user browsing options would) and see whether the page navigates.
export async function selectChangesContext(page) {
  const count = await page.evaluate(() => { const l = document.querySelectorAll('select'); l.forEach((e, i) => e.setAttribute('data-wrkr-sel', String(i))); return l.length; });
  if (!count) return;
  // One probe copy for all selects (v0.6 loaded one per select and waited 3 s
  // for a navigation each time): the probe records and aborts navigation
  // requests, so it is reloaded only after a select changed its URL or opened
  // a window.
  const P = await openProbe(page), sum = tally(page, 'select-context', ['wrkr/select-changes-context']);
  try {
    for (let i = 0; i < count; i++) {
      if (overBudget()) { sum.left(`selects from ${i}`, OVER, count - i); break; }
      if (P.state.dirty) await P.load();
      const on = await twin(page, `[data-wrkr-sel="${i}"]`, P.probe);
      if (on.why) { sum.left(`select ${i}`, on.why); continue; }
      const start = await P.probe.evaluate((at) => {
        const s = document.querySelector(at);
        if (!s) return 0;
        if (!s.checkVisibility?.() || s.disabled || s.options.length < 2) return null;
        s.focus();
        return location.href;
      }, on.at).catch(() => 0);
      if (start === 0) { sum.left(`select ${i}`, APART); continue; }
      if (!start) { sum.none(`select ${i}`, 'hidden, switched off, or nothing to choose from'); continue; }
      sum.tried();
      P.state.navs = []; P.state.popups = [];
      const before = await baseline(P.probe);
      await P.probe.keyboard.press('ArrowDown');
      await settle(P.probe, before);
      const url = await P.probe.evaluate(() => location.href).catch(() => null);
      const changed = P.state.navs.length > 0 || P.state.popups.length > 0 || url !== start;
      if (url !== start || P.state.popups.length) P.state.dirty = true;
      if (changed) {
        await page.evaluate(([i, d]) => window.__wrkr.findings.push({ rule: 'wrkr/select-changes-context', kind: 'fail', sc: ['3.2.2'], detail: d, el: document.querySelector(`[data-wrkr-sel="${i}"]`) }), [i, `ArrowDown on the focused select ${P.state.navs.length ? 'requests ' + P.state.navs[0] : P.state.popups.length ? 'opens a window' : 'changes the URL to ' + url}`]);
      }
    }
  } finally {
    await sum.done();
    await P.close();
  }
}

// ---------- 2.1.1 / 4.1.2 role=button that Space does not press ----------
// A button is pressed with Enter and with Space (the button role's keyboard
// interaction; native <button> does both). An element given role="button"
// that is not a native button (a link styled as one, a div with tabindex)
// tells screen reader users to press Space, so Space must do what Enter does.
// In a probe copy: focus it, press Enter and record the effect; in a fresh
// copy, press Space instead. Enter changes the page and Space changes nothing:
// finding. (Enter doing nothing either is another check's question.)
// The candidates, in document order: the same list in the page and in its
// probe copy (the filter is repeated in both evaluations).
export async function buttonSpace(page) {
  const count = await page.evaluate(() => {
    const els = [...document.querySelectorAll('[role=button]')].filter((el) => !el.matches('button, input, summary') && el.checkVisibility?.() && el.tabIndex >= 0);
    els.forEach((el, i) => el.setAttribute('data-wrkr-rb', String(i)));
    return els.length;
  });
  if (!count) return;
  const P = await openProbe(page), sum = tally(page, 'button-space', ['wrkr/button-ignores-space']);
  const press = async (id, key) => {
    if (P.state.dirty) await P.load();
    const on = await twin(page, `[data-wrkr-rb="${id}"]`, P.probe);
    if (on.why) return on;
    const ok = await P.probe.evaluate((at) => {
      const el = document.querySelector(at);
      el?.focus();
      if (!el || document.activeElement !== el) return false;
      window.__wrkrFx.start();
      return true;
    }, on.at).catch(() => false);
    if (!ok) return { why: 'that did not take the focus in the copy of the page' };
    P.state.navs = []; P.state.popups = []; P.state.dialogs = [];
    const before = await baseline(P.probe);
    await P.probe.keyboard.press(key);
    await settle(P.probe, before);
    const fx = await P.probe.evaluate(() => window.__wrkrFx.stop()).catch(() => ({ tokens: ['nav:unknown'] }));
    const effect = [...fx.tokens, ...P.state.navs.map((u) => `nav:${u}`), ...P.state.popups.map((u) => `popup:${u}`), ...P.state.dialogs.map((d) => `dialog:${d}`)];
    // The probe answers navigations with 204 (the page stays); anything else changed it.
    P.state.dirty = true;
    return effect;
  };
  try {
    for (let i = 0; i < count; i++) {
      if (overBudget()) { sum.left(`buttons from ${i}`, OVER, count - i); break; }
      const id = String(i);
      const enter = await press(id, 'Enter');
      if (enter.why) { sum.left(`button ${i}`, enter.why); continue; }
      sum.tried();
      if (!enter.length) continue;
      const space = await press(id, ' ');
      if (space.length === 0) {
        await push(page, { rule: 'wrkr/button-ignores-space', kind: 'review', sc: [], detail: `role="button": Enter does something (${enter[0]}), Space does nothing` }, 'data-wrkr-rb', id);
      }
    }
  } finally {
    await sum.done();
    await P.close();
  }
}

// ---------- 2.2.2 animated GIFs that keep moving ----------
// Read each GIF's own frame delays and loop count (NETSCAPE2.0 extension).
// Moving content that lasts more than 5 seconds needs a way to pause it.
export async function animatedGifs(page) {
  // Decoded in the page (v0.6 shipped every GIF's bytes to Node as a JSON
  // array, which took over a minute on a page of GIFs).
  const gifs = await page.evaluate(async () => {
    const out = [];
    const imgs = [...document.querySelectorAll('img')].filter((i) => i.checkVisibility?.() && /\.gif($|\?)/i.test(i.currentSrc || i.src));
    await Promise.all(imgs.map(async (img, k) => {
      try {
        const b = new Uint8Array(await (await fetch(img.currentSrc || img.src)).arrayBuffer());
        img.setAttribute('data-wrkr-gif', String(k));
        let frames = 0, delayCs = 0, loops = 1;
        for (let i = 13; i < b.length - 8; i++) {
          // Graphic Control Extension: 0x21 0xF9 0x04 <packed> <delay lo> <delay hi>
          if (b[i] === 0x21 && b[i + 1] === 0xf9 && b[i + 2] === 0x04) { frames++; delayCs += b[i + 4] | (b[i + 5] << 8); }
          // Application Extension NETSCAPE2.0: loop count (0 = forever)
          if (b[i] === 0x21 && b[i + 1] === 0xff && String.fromCharCode(...b.slice(i + 3, i + 14)) === 'NETSCAPE2.0') loops = b[i + 16] | (b[i + 17] << 8);
        }
        out.push({ id: String(k), frames, delayCs, loops });
      } catch {}
    }));
    return out;
  });
  for (const g of gifs) {
    if (g.frames < 2) continue;
    const seconds = g.loops === 0 ? Infinity : (g.delayCs / 100) * g.loops;
    if (seconds > 5) await push(page, { rule: 'wrkr/animated-gif-no-pause', kind: 'fail', sc: ['2.2.2'], detail: g.loops === 0 ? 'loops forever' : `${seconds.toFixed(1)}s of animation` }, 'data-wrkr-gif', g.id);
  }
}

// ---------- 2.4.4 links with the same name but different purpose ----------
// Same name is fine when the surrounding text tells them apart, or when both
// lead to the same content. Follow same-origin links to find out; when the
// targets can't be compared, ask for review instead of guessing.
// ---------- 1.4.1 links told apart by colour only, also on hover ----------
// dom-checks marks inline links in text that differ from the text only by a
// colour with at least 3:1 contrast to it (data-wrkr-colour-link). G183
// accepts that only with a cue other than colour when the pointer is on the
// link (F73 otherwise). Hover each one and compare the styles that can carry
// such a cue. (Focus is not tested: the browser's own focus ring is a cue
// for every element, so it can't tell a link apart from its text.)
const CUE_PROPS = ['textDecorationLine', 'borderBottomStyle', 'borderBottomWidth', 'borderTopStyle', 'borderTopWidth', 'fontWeight', 'fontStyle', 'fontFamily', 'backgroundColor', 'backgroundImage', 'boxShadow', 'outlineStyle'];
export async function linkHoverCue(page) {
  const n = await page.evaluate(() => [...document.querySelectorAll('[data-wrkr-colour-link]')]
    .map((a, i) => a.setAttribute('data-wrkr-cl', String(i))).length);
  const styles = (id) => page.evaluate(([id, props]) => {
    const a = document.querySelector(`[data-wrkr-cl="${id}"]`);
    if (!a) return null;
    const cs = getComputedStyle(a);
    return Object.fromEntries(props.map((p) => [p, cs[p]]));
  }, [id, CUE_PROPS]);
  const count = tally(page, 'link-hover-cue', ['wrkr/link-colour-only-on-hover']);
  for (let i = 0; i < n; i++) {
    if (overBudget()) { count.left(`links from ${i}`, OVER, n - i); break; }
    const id = String(i);
    const at = await page.evaluate((id) => {
      const a = document.querySelector(`[data-wrkr-cl="${id}"]`);
      a?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = a?.getClientRects()[0];
      if (!r) return null;
      const x = r.left + Math.min(r.width / 2, 8), y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return hit && (hit === a || a.contains(hit)) ? { x, y } : null;
    }, id);
    if (!at) continue; // not hit-testable: can't be hovered
    count.tried();
    await page.mouse.move(0, 0);
    const before = await styles(id);
    const c = await baseline(page);
    await page.mouse.move(at.x, at.y);
    await settle(page, c);
    const after = await styles(id);
    await page.mouse.move(0, 0);
    if (!before || !after) continue;
    const changed = CUE_PROPS.filter((p) => before[p] !== after[p]
      && !(p === 'fontWeight' && Math.abs(Number(after[p]) - Number(before[p])) < 300));
    if (!changed.length) await push(page, { rule: 'wrkr/link-colour-only-on-hover', kind: 'fail', sc: ['1.4.1'], detail: 'the link differs from its text by colour alone (3:1 or more), and hovering it adds no other cue (G183)' }, 'data-wrkr-cl', id);
  }
  await count.done();
}

export async function sameNameLinks(page) {
  await page.evaluate(async () => {
    const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const name = (a) => norm(a.getAttribute('aria-label') || a.textContent || [...a.querySelectorAll('img')].map((i) => i.alt).join(' '));
    const block = (a) => { let e = a.parentElement; while (e && e !== document.body && getComputedStyle(e).display === 'inline') e = e.parentElement; return e; };
    const context = (a) => norm(block(a)?.textContent).replace(name(a), '');
    const key = (href) => { const u = new URL(href, location.href); u.hash = ''; u.pathname = u.pathname.replace(/\/index\.html?$/, '/').replace(/\/$/, ''); return u.href; };
    // Final URL and content of a same-origin target, following HTTP redirects
    // and HTML meta-refresh redirects (both defined by the HTML spec).
    const resolve = async (href, hops = 0) => {
      const u = new URL(href, location.href);
      if (u.origin !== location.origin) return null;
      try {
        const r = await fetch(u.href);
        if (!r.ok) return null;
        const html = await r.text();
        const refresh = new DOMParser().parseFromString(html, 'text/html').querySelector('meta[http-equiv="refresh" i]')?.content.match(/url\s*=\s*['"]?([^'"]+)/i)?.[1];
        if (refresh && hops < 5) return resolve(new URL(refresh, r.url).href, hops + 1);
        return { url: key(r.url), body: html.replace(/\s+/g, ' ').trim() };
      } catch { return null; }
    };
    const groups = new Map();
    for (const a of document.querySelectorAll('a[href]')) { const n = name(a); if (n) groups.set(n, [...(groups.get(n) ?? []), a]); }
    for (const group of groups.values()) {
      const targets = new Set(group.map((a) => key(a.href)));
      if (targets.size < 2) continue;
      // Only links that share the same surrounding context are ambiguous.
      if (new Set(group.map(context)).size === group.length) continue;
      // Same destination or identical content: the links are equivalent.
      // Different pages can still serve the same purpose (two "Contact us"
      // pages), which is a judgement: review, never an automatic failure.
      const seen = await Promise.all([...targets].map((t) => resolve(t)));
      if (seen.every(Boolean) && (new Set(seen.map((t) => t.url)).size === 1 || new Set(seen.map((t) => t.body)).size === 1)) continue;
      for (const a of group) window.__wrkr.findings.push({ rule: 'wrkr/same-name-different-target', kind: 'review', sc: ['2.4.4'], el: a });
    }
  });
}

// ---------- 1.4.2 audio that plays automatically ----------
// Fails only when media really plays audio for more than 3 seconds with no way
// to stop it. Media that can't be loaded can't be judged: review.
export async function autoplayAudio(page) {
  await page.evaluate(async () => {
    const media = [...document.querySelectorAll('video[autoplay], audio[autoplay]')].filter((m) => !m.muted && !m.controls);
    await Promise.all(media.map(async (m) => {
      const push = (kind, detail) => window.__wrkr.findings.push({ rule: 'wrkr/autoplay-audio', kind, sc: ['1.4.2'], detail, el: m });
      const ready = await new Promise((res) => {
        if (m.readyState >= 1) return res(true);
        m.addEventListener('loadedmetadata', () => res(true), { once: true });
        m.addEventListener('error', () => res(false), { once: true });
        setTimeout(() => res(m.readyState >= 1), 4000);
      });
      if (!ready || !Number.isFinite(m.duration)) return push('review', 'media could not be loaded');
      const frag = (m.currentSrc.match(/#t=([\d.]*),?([\d.]*)/) ?? []);
      const start = Number(frag[1] || 0);
      const end = frag[2] ? Number(frag[2]) : m.duration;
      if (end - start <= 3) return;
      await new Promise((res) => setTimeout(res, 1200));
      if (m.paused) return;
      if ('webkitAudioDecodedByteCount' in m && m.webkitAudioDecodedByteCount === 0) return;
      push('fail', 'plays audio automatically for more than 3 seconds without controls');
    }));
  });
}

// ---------- 2.1.4 character key shortcuts ----------
// WCAG 2.1.4 (ACT ffbc54): a shortcut made of one printable character (a letter, a digit,
// punctuation, a symbol) must be able to be turned off or remapped, or be active only while
// its component has focus. Speech-input users dictate words: each letter they "type" fires
// such a shortcut. Measured, not guessed: with focus on the page itself (no field, no
// control), each printable character is pressed in a probe copy and its effect observed. All
// at once first (one settle when nothing reacts, the usual case); when something does, halved
// down to the keys that act. A page that offers a control naming shortcuts (a switch to turn
// them off or remap them) is told for review; one without is a fail.
const SHORTCUT_KEYS = [...'abcdefghijklmnopqrstuvwxyz0123456789', ...'+-=/?.,;\'[]!*#@'];
export async function characterKeyShortcuts(page) {
  // (No key listener on the document, the window or the body: no page-wide shortcut.)
  const cdp = await page.context().newCDPSession(page);
  let listens = false;
  try {
    // (Not the engine's own idle tracker's listener, idle.js wrkrIdleInput, on every page: it
    // made this probe press 46 keys everywhere, the slowest check at 515 ms a page on ACT's
    // cases. Told apart by where its function is defined.)
    let own = null;
    const { result: fn } = await cdp.send('Runtime.evaluate', { expression: 'window.__wrkrIdle?.input' });
    if (fn?.objectId) {
      const { internalProperties } = await cdp.send('Runtime.getProperties', { objectId: fn.objectId, ownProperties: true });
      own = internalProperties?.find((p) => p.name === '[[FunctionLocation]]')?.value?.value ?? null;
    }
    const ours = (l) => own && l.scriptId === own.scriptId && l.lineNumber === own.lineNumber && l.columnNumber === own.columnNumber;
    for (const expr of ['document', 'window', 'document.body']) {
      const { result } = await cdp.send('Runtime.evaluate', { expression: expr });
      if (!result?.objectId) continue;
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
      if (listeners.some((l) => /^key(down|press|up)$/.test(l.type) && !ours(l))) { listens = true; break; }
    }
  } catch { listens = true; } finally { await cdp.detach().catch(() => {}); }
  if (!listens) return;
  const P = await openProbe(page), sum = tally(page, 'key-shortcuts', ['wrkr/character-key-shortcut']);
  const act = async (keys, prep) => {
    if (P.state.dirty) await P.load();
    if (prep) await prep();
    await P.probe.evaluate(() => { document.activeElement?.blur?.(); window.getSelection()?.removeAllRanges(); window.__wrkrFx.start(); }).catch(() => {});
    P.state.navs = []; P.state.popups = []; P.state.dialogs = [];
    const before = await baseline(P.probe);
    for (const k of keys) await P.probe.keyboard.press(k).catch(() => {});
    await settle(P.probe, before);
    const fx = await P.probe.evaluate(() => window.__wrkrFx.stop()).catch(() => ({ tokens: ['nav:unknown'] }));
    const effect = [...(fx.tokens ?? []), ...P.state.navs.map((u) => `nav:${u}`), ...P.state.popups.map((u) => `popup:${u}`), ...P.state.dialogs.map((d) => `dialog:${d}`)];
    P.state.dirty = true;
    return effect;
  };
  const acting = [];
  let untried = 0, missed = false;
  try {
    const find = async (keys) => {
      if (overBudget()) { untried += keys.length; return; }
      const fx = await act(keys);
      if (!fx.length) return;
      if (keys.length === 1) {
        // (A text that changes without a key, a clock or a counter that runs, is not what the key does.)
        const by = (t) => t.replace(/^((?:text|value):[^=]*)=.*$/s, '$1'), self = new Set((await act([])).map(by)), own = fx.filter((t) => !self.has(by(t)));
        if (own.length) acting.push({ key: keys[0], effect: own[0] });
        return;
      }
      const mid = keys.length >> 1;
      await find(keys.slice(0, mid));
      await find(keys.slice(mid));
    };
    // (In a copy without a single control of the page nobody knows what a key does on it. With all of them, one press of all keys tells.)
    if (P.of && !P.have) sum.left('the keys', APART, P.of); else sum.tried();
    await find(SHORTCUT_KEYS);
    // The way to turn them off or remap them, verified by what it does: each toggle on the
    // page (checkbox, switch, radio; also one inside a closed dialog or panel) is flipped in a
    // fresh copy and the acting keys pressed again alone. A toggle after which a key no longer
    // acts turns that shortcut off or remaps it (to a modifier combination, say), whatever its
    // label says. A key that one toggle covers is not tried again with the next.
    if (acting.length) {
      const n = await P.probe.evaluate((sel) => document.querySelectorAll(sel).length, TOGGLES).catch(() => 0);
      for (let i = 0; i < n && acting.some((a) => !a.off); i++) {
        if (overBudget()) { missed = true; break; }
        const flip = () => P.probe.evaluate(([sel, i]) => {
          const t = document.querySelectorAll(sel)[i];
          const vis = !!t?.checkVisibility?.({ visibilityProperty: true });
          t?.click();
          return vis;
        }, [TOGGLES, i]).catch(() => null);
        for (const a of acting.filter((x) => !x.off)) {
          let vis = null;
          const fx = await act([a.key], async () => { vis = await flip(); });
          if (vis !== null && !fx.length) a.off = { toggle: i, visible: vis };
        }
      }
    }
    sum.left('keys', OVER, untried);
    // ("No toggle turns it off" is only said when each of them was tried.)
    if (missed) sum.left('the toggles', `key that does something: not every toggle on the page was tried ${OVER}, and none so far turns it off`);
  } finally {
    await sum.done();
    await P.close();
  }
  if (!acting.length || missed) return;
  // A toggle shown on the page settles it; one hidden (in a dialog not open) only if a visible
  // control names shortcuts and so leads to it.
  const names = await page.evaluate(() => [...document.querySelectorAll('input, button, select, [role=switch], [role=checkbox], [role=button], a[href], label, summary')]
    .some((e) => e.checkVisibility?.({ visibilityProperty: true }) && /short ?cut|hot ?key|keyboard (?:command|key)s?|access ?key/i.test([e.labels?.[0]?.textContent, e.getAttribute('aria-label'), e.textContent, e.type === 'button' || e.type === 'submit' ? e.value : ''].join(' ')))).catch(() => false);
  const open = acting.filter((a) => !(a.off && (a.off.visible || names)));
  if (!open.length) return;
  await page.evaluate(() => document.body.setAttribute('data-wrkr-ks', '0')).catch(() => {});
  const keys = `${open.slice(0, 5).map((a) => `"${a.key}" (${a.effect})`).join(', ')}${open.length > 5 ? ` and ${open.length - 5} more` : ''}`;
  const hidden = open.some((a) => a.off);
  await push(page, {
    rule: 'wrkr/character-key-shortcut', kind: names && !hidden ? 'review' : 'fail', sc: ['2.1.4'],
    detail: hidden ? `single-character shortcut ${keys}: a hidden toggle turns it off, but nothing visible names shortcuts or leads to it`
      : names ? `single-character shortcut ${keys}; no toggle on the page turned it off, though a control names shortcuts: check where it leads`
        : `single-character shortcut ${keys}, active with focus on the page; no toggle on the page turns it off or remaps it`,
  }, 'data-wrkr-ks', '0');
}
const TOGGLES = 'input[type=checkbox], input[type=radio], [role=switch], [role=checkbox], [role=menuitemcheckbox]';

// ---------- 2.5.4 motion actuation ----------
// WCAG 2.5.4 (ACT 7677a9, c249d5): what a page does when the device is tilted, rotated or
// shaken must also be doable with a control on the page, and responding to the motion must be
// able to be turned off. Many people cannot move a device, or have it mounted; others move it
// without meaning to. Measured, not guessed: a page with a deviceorientation or devicemotion
// listener on the window gets the events (a tilt to the right, a turn) in a probe copy, and
// what changed (text, the values of fields) is compared. When something did: each control
// (a button, also one in a closed panel) is clicked in a fresh copy, and changing the same
// thing is the control alternative; each toggle is flipped in a fresh copy and the motion sent
// again, and the change not happening is the way to turn it off. Each missing one is a finding.
export async function motionActuation(page) {
  const cdp = await page.context().newCDPSession(page);
  let listens = false;
  try {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'window' });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    listens = listeners.some((l) => l.type === 'deviceorientation' || l.type === 'devicemotion');
  } catch {} finally { await cdp.detach().catch(() => {}); }
  if (!listens) return;
  const snap = () => P.probe.evaluate(() => {
    const out = {};
    const path = (e) => { const p = []; for (let x = e; x && x.parentElement; x = x.parentElement) p.unshift(x.tagName + ([...x.parentElement.children].indexOf(x))); return p.join('/'); };
    for (const e of document.querySelectorAll('body *')) {
      const own = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join('').trim();
      if (own) out['t:' + path(e)] = own;
      if ('value' in e && e.matches('input, select, textarea, progress, meter, output')) out['v:' + path(e)] = String(e.value) + (e.checked ? ':on' : '');
    }
    return out;
  }).catch(() => ({}));
  const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
  // A tilt to the right and a turn, each a few times (handlers often need a threshold).
  const move = async () => {
    const before = await baseline(P.probe);
    await P.probe.evaluate(() => {
      for (let i = 0; i < 3; i++) {
        try { window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { alpha: 10, beta: 25, gamma: 35, absolute: false })); } catch {}
        try { window.dispatchEvent(new DeviceMotionEvent('devicemotion', { acceleration: { x: 4, y: 4, z: 1 }, accelerationIncludingGravity: { x: 4, y: 4, z: 10.8 }, rotationRate: { alpha: 40, beta: 40, gamma: 40 }, interval: 16 })); } catch {}
      }
    }).catch(() => {});
    await settle(P.probe, before);
  };
  const P = await openProbe(page), sum = tally(page, 'motion', ['wrkr/motion-no-control-alternative', 'wrkr/motion-cannot-be-turned-off']);
  let changed = [], alternative = false, canStop = false, missedControl = false, missedToggle = false;
  try {
    if (P.of && !P.have) sum.left('the movement', APART, P.of); else sum.tried();
    const s0 = await snap();
    await move();
    changed = diff(s0, await snap());
    P.state.dirty = true;
    if (!changed.length) return;
    // A control that changes the same thing.
    const CONTROLS = 'button, input[type=button], input[type=submit], input[type=image], [role=button], [role=slider], [role=spinbutton], input[type=range]:not([disabled]), input[type=number]';
    // ("No control does the same" is only said when each of them was tried.)
    await P.load();
    const all = async (sel) => { const l = []; for (const at of await P.probe.evaluate((sel) => [...document.querySelectorAll(sel)].map(window.__wrkrFx.path), sel).catch(() => [null])) l.push(at && await inIt(P.probe, KNOW, at).catch(() => null)); return l; };
    const controls = await all(CONTROLS), toggles = await all(TOGGLES);
    const again = async (who) => { await P.load(); return who && (await inIt(P.probe, FIND, who).catch(() => null))?.at; };
    for (const who of controls) {
      if (alternative) break;
      if (overBudget()) { missedControl = true; break; }
      const at = await again(who);
      if (!at) { missedControl = true; continue; }
      const a = await snap();
      const before = await baseline(P.probe);
      await P.probe.evaluate((at) => {
        const c = document.querySelector(at);
        if (!c) return;
        if (c.matches('input[type=range], input[type=number]')) { c.stepUp?.(); c.dispatchEvent(new Event('input', { bubbles: true })); c.dispatchEvent(new Event('change', { bubbles: true })); } else c.click();
      }, at).catch(() => {});
      await settle(P.probe, before);
      P.state.dirty = true;
      const d = diff(a, await snap());
      if (d.some((k) => changed.includes(k))) alternative = true;
    }
    // A toggle after which the motion changes nothing.
    for (const who of toggles) {
      if (canStop) break;
      if (overBudget()) { missedToggle = true; break; }
      const at = await again(who);
      if (!at) { missedToggle = true; continue; }
      await P.probe.evaluate((at) => document.querySelector(at)?.click(), at).catch(() => {});
      const a = await snap();
      await move();
      P.state.dirty = true;
      if (!diff(a, await snap()).some((k) => changed.includes(k))) canStop = true;
    }
    if ((!alternative && missedControl) || (!canStop && missedToggle)) sum.left('controls', 'answer to a movement: not every control was tried, and none of the others does the same or stops it');
  } finally {
    await sum.done();
    await P.close();
  }
  if (alternative && canStop) return;
  await page.evaluate(() => document.body.setAttribute('data-wrkr-motion', '0')).catch(() => {});
  const what = `moving the device changes ${changed.length} thing(s) on the page (${changed.slice(0, 3).map((k) => k.replace(/^.:.*\//, '')).join(', ')})`;
  if (!alternative && !missedControl) await push(page, { rule: 'wrkr/motion-no-control-alternative', kind: 'fail', sc: ['2.5.4'], detail: `${what}, and no control on the page changes the same` }, 'data-wrkr-motion', '0');
  if (!canStop && !missedToggle) await push(page, { rule: 'wrkr/motion-cannot-be-turned-off', kind: 'fail', sc: ['2.5.4'], detail: `${what}, and no toggle on the page stops it responding to motion` }, 'data-wrkr-motion', '0');
}

// ---------- 1.4.5 images of text ----------
// WCAG 1.4.5 (ACT 0va7u6): text shown as an image cannot be resized, recoloured, respaced or
// re-flowed by the people who need to, so text is to be text, except where the presentation is
// essential (a logotype, a specimen of a typeface). Each visible image (img, input type=image,
// object, role=img, an element painted with a background image) is captured as it is painted,
// text on top of it hidden, and its pixels asked whether text is what it shows
// (text-in-pixels.js). A logo (named so, or in a logo/brand slot) is exempt; an image whose
// name describes lettering or a typeface is told for review (it may be essential); the rest
// fail.
export async function imagesOfText(page) {
  const cands = await page.evaluate(() => {
    const out = [];
    const bg = (e) => { const b = getComputedStyle(e).backgroundImage; return b && b !== 'none' && /url\(/.test(b) && !/gradient\(/.test(b); };
    const els = [...document.querySelectorAll('img, input[type=image], object[data], svg, [role=img], body *')];
    const seen = new Set();
    for (const e of els) {
      if (seen.has(e) || out.length >= 60) continue;
      seen.add(e);
      const tag = e.tagName.toLowerCase();
      const isImg = tag === 'img' || (tag === 'input' && e.type === 'image') || (tag === 'object' && /\.(png|jpe?g|gif|webp|svg|bmp|avif)(\?|$)/i.test(e.data ?? '')) || (tag === 'svg' && e.querySelector('image') && !e.querySelector('text'));
      const isBg = !isImg && !['html', 'body'].includes(tag) && bg(e);
      if (!isImg && !isBg) continue;
      if (!e.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 16 || r.height < 10 || r.width * r.height < 300 || r.width * r.height > 4e6) continue;
      const name = [e.getAttribute('alt'), e.getAttribute('aria-label'), e.getAttribute('title'),
        ...(e.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => id && document.getElementById(id)?.textContent)].filter(Boolean).join(' ');
      const where = [];
      for (let x = e, d = 0; x && d < 4; x = x.parentElement, d++) where.push(x.id, typeof x.className === 'string' ? x.className : x.getAttribute?.('class'));
      const src = e.currentSrc || e.src || e.data || (isBg ? getComputedStyle(e).backgroundImage : '') || '';
      e.setAttribute('data-wrkr-iot', String(out.length));
      out.push({ i: out.length, bg: isBg, name, logo: /logo|brand|wordmark|logotype|emblem/i.test([name, src.split(/[?#]/)[0].split('/').pop(), ...where].join(' ')), area: r.width * r.height });
    }
    return out;
  }).catch(() => []);
  if (!cands.length) return;
  cands.sort((a, b) => b.area - a.area);
  const count = tally(page, 'images-of-text', ['wrkr/image-of-text']);
  for (const [ci, c] of cands.entries()) {
    if (overBudget()) { count.left(`images from ${ci}, the smaller ones`, OVER, cands.length - ci); break; }
    count.tried();
    // (What is painted over it or inside it, hidden while it is captured: an image of text is
    // text in the image, not a caption laid on top of it.)
    await page.evaluate((i) => {
      const e = document.querySelector(`[data-wrkr-iot="${i}"]`);
      const r = e.getBoundingClientRect();
      for (const el of e.querySelectorAll('*')) el.setAttribute('data-wrkr-iot-hide', '');
      for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
        for (const el of document.elementsFromPoint(r.left + fx * r.width, r.top + fy * r.height)) {
          if (el === e) break;
          if (!el.contains(e)) el.setAttribute('data-wrkr-iot-hide', '');
        }
      }
      const s = document.createElement('style');
      s.id = 'wrkr-iot-style';
      s.textContent = `[data-wrkr-iot-hide] { visibility: hidden !important; } [data-wrkr-iot="${i}"] { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; }`;
      document.head.appendChild(s);
    }, c.i).catch(() => {});
    let found = null;
    try {
      const buf = await page.locator(`[data-wrkr-iot="${c.i}"]`).screenshot({ timeout: 5000, animations: 'disabled' });
      found = textLines(PNG.sync.read(buf));
    } catch {} finally {
      await page.evaluate(() => {
        document.getElementById('wrkr-iot-style')?.remove();
        for (const el of document.querySelectorAll('[data-wrkr-iot-hide]')) el.removeAttribute('data-wrkr-iot-hide');
      }).catch(() => {});
    }
    if (!found?.shows || c.logo) continue;
    const essential = /font|typeface|lettering|letters|calligraph|handwrit|written in|typograph|signature|script style/i.test(c.name);
    // 1.1.1 as well (Understanding 1.1.1 and 1.4.5: the alternative of an image of text says
    // the text): when its name is empty or far shorter than the text it shows.
    const named = (c.name ?? '').replace(/[^\p{L}\p{N}]/gu, '').length;
    const short = named < found.letters / 4;
    await push(page, {
      rule: 'wrkr/image-of-text', kind: essential ? 'review' : 'fail', sc: short ? ['1.4.5', '1.1.1'] : ['1.4.5'],
      detail: `image shows text (${found.letters} letters in ${found.lines.length} line(s), ${Math.round(found.share * 100)}% of its ink)${short ? `; its name has ${named} letters, so it cannot say that text` : ''}${essential ? '; its name describes the lettering, so the presentation may be essential: check' : ''}`,
    }, 'data-wrkr-iot', String(c.i));
  }
  await count.done();
}

// ---------- 3.3.8 accessible authentication: paste ----------
// WCAG 3.3.8: a login may not rest on a cognitive function test (remembering, transcribing)
// unless something helps; a password manager filling the field, or pasting into it, is that
// help (Understanding 3.3.8: copy and paste must not be blocked). A field for a password, a
// user name or a one-time code that cancels paste blocks it. Measured: a paste event
// (cancelable, as the browser sends it) is dispatched on each such field and whether the page
// cancelled it is read. Nothing is typed.
export async function pasteBlocked(page) {
  const hits = await page.evaluate(() => {
    const AUTH = /^(current-password|new-password|username|one-time-code)$/;
    const named = (i) => `${i.name} ${i.id} ${i.getAttribute('aria-label') ?? ''} ${i.labels?.[0]?.textContent ?? ''}`;
    const fields = [...document.querySelectorAll('input')].filter((i) => i.checkVisibility?.({ visibilityProperty: true }) && !i.disabled && !i.readOnly
      && (i.type === 'password' || (i.autocomplete ?? '').split(/\s+/).some((t) => AUTH.test(t))
        || (/(otp|one.?time|verification code|passcode|2fa|mfa|totp)/i.test(named(i)) && /^(text|tel|number|password)$/.test(i.type))));
    const out = [];
    for (const [n, f] of fields.entries()) {
      let ev;
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'x');
        ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
      } catch { continue; }
      const v = f.value;
      f.dispatchEvent(ev);
      if (f.value !== v) f.value = v;
      if (ev.defaultPrevented) { f.setAttribute('data-wrkr-paste', String(n)); out.push({ n, type: f.type, ac: f.autocomplete || null }); }
    }
    return out;
  }).catch(() => []);
  for (const h of hits) {
    await push(page, { rule: 'wrkr/paste-blocked-on-login', kind: 'fail', sc: ['3.3.8'], detail: `the ${h.ac ?? h.type} field cancels paste, so a password manager or a pasted value cannot fill it` }, 'data-wrkr-paste', String(h.n));
  }
}

// ---------- 2.5.2 pointer cancellation ----------
// WCAG 2.5.2: a function operated by a single pointer may not complete on the down-event,
// unless the up-event reverses it or it is essential: someone who presses the wrong target
// must be able to slide off and let go. Measured in a probe copy, per element with a
// mousedown/pointerdown/touchstart listener (fields, selects, sliders, draggables, scrollbars
// and media are exempt: the browser's own behaviour, or essential): the pointer is pressed on
// it and what happened is read before release; then it slides off and is released, and what
// remains is read. Navigation, a new window or a dialog on press is a fail (it cannot be slid
// off); content shown on press that stays after the slide-off release is told for review (a
// menu opened on press is common and often judged acceptable).
const DOWN_EXEMPT = 'input, select, textarea, option, [role=slider], [role=scrollbar], [draggable=true], [contenteditable], video, audio, canvas, iframe';
export async function pointerCancellation(page) {
  const cdp = await page.context().newCDPSession(page);
  let paths = [];
  try {
    const { result } = await cdp.send('Runtime.evaluate', {
      includeCommandLineAPI: true, returnByValue: true,
      expression: `(() => {
        const out = [];
        for (const e of document.querySelectorAll('body *')) {
          const l = getEventListeners(e);
          if (!(l.mousedown || l.pointerdown || l.touchstart || e.hasAttribute('onmousedown') || e.hasAttribute('onpointerdown'))) continue;
          if (e.matches(${JSON.stringify(DOWN_EXEMPT)}) || e.closest('[draggable=true], [role=slider], [role=scrollbar]')) continue;
          if (!e.checkVisibility({ visibilityProperty: true })) continue;
          const r = e.getBoundingClientRect();
          if (r.width < 4 || r.height < 4 || r.width * r.height > innerWidth * innerHeight * 0.5) continue;
          e.setAttribute('data-wrkr-down', String(out.length));
          out.push(out.length);
        }
        return out;
      })()`,
    });
    paths = result?.value ?? [];
  } catch {} finally { await cdp.detach().catch(() => {}); }
  if (!paths.length) return;
  const P = await openProbe(page), sum = tally(page, 'pointer-cancel', ['wrkr/activates-on-pointer-down']);
  const found = [];
  try {
    for (const i of paths) {
      if (overBudget()) { sum.left(`from ${i}`, OVER, paths.length - i); break; }
      if (P.state.dirty) await P.load();
      const pg = P.probe;
      const on = await twin(page, `[data-wrkr-down="${i}"]`, pg);
      if (on.why) { sum.left(`element ${i}`, on.why); continue; }
      const at = await pg.evaluate((p) => {
        const e = document.querySelector(p);
        if (!e) return 0;
        e.scrollIntoView({ block: 'center', inline: 'center' });
        const r = e.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        return top && (top === e || e.contains(top)) ? { x, y } : null;
      }, on.at).catch(() => 0);
      if (at === 0) { sum.left(`element ${i}`, APART); continue; }
      if (!at) { sum.none(`element ${i}`, 'something lies on it, or it is not on the screen'); continue; }
      sum.tried();
      await pg.mouse.move(at.x, at.y);
      await pg.evaluate(() => window.__wrkrFx.start()).catch(() => {});
      P.state.navs = []; P.state.popups = []; P.state.dialogs = [];
      let before = await baseline(pg);
      P.state.dirty = true;
      await pg.mouse.down();
      await settle(pg, before);
      const onDown = await pg.evaluate(() => window.__wrkrFx.stop()).catch(() => ({ tokens: [] }));
      const hard = [...P.state.navs.map((u) => `nav:${u}`), ...P.state.popups.map((u) => `popup:${u}`), ...P.state.dialogs.map((d) => `dialog:${d}`), ...(onDown.tokens ?? []).filter((t) => t.startsWith('nav:'))];
      // Slide off (to a corner of the viewport) and release.
      await pg.evaluate(() => window.__wrkrFx.start()).catch(() => {});
      before = await baseline(pg);
      await pg.mouse.move(2, 2, { steps: 4 });
      await pg.mouse.up();
      await settle(pg, before);
      const onUp = await pg.evaluate(() => window.__wrkrFx.stop()).catch(() => ({ tokens: [] }));
      const shown = (onDown.tokens ?? []).filter((t) => t.startsWith('show:'));
      const undone = shown.length > 0 && shown.every((t) => (onUp.tokens ?? []).some((u) => u === 'hide:' + t.slice(5) || u === 'hide:removed'));
      if (hard.length) found.push({ i, kind: 'fail', what: hard[0] });
      else if (shown.length && !undone) found.push({ i, kind: 'review', what: shown[0] });
    }
  } finally {
    await sum.done();
    await P.close();
  }
  for (const f of found) {
    await push(page, {
      rule: 'wrkr/activates-on-pointer-down', kind: f.kind, sc: ['2.5.2'],
      detail: f.kind === 'fail' ? `pressing it (before release) already does it (${f.what}): sliding off cannot cancel` : `pressing it shows content (${f.what}) that stays after sliding off and releasing: check that this is not an action to cancel`,
    }, 'data-wrkr-down', String(f.i));
  }
}

// ---------- 2.3.1 three flashes ----------
// WCAG 2.3.1 can trigger seizures; it is defined by numbers (WCAG "general flash and red
// flash thresholds"): a flash is a pair of opposing changes in relative luminance of 10% or
// more of the maximum, where the darker state is below 0.80; content fails when it flashes more
// than three times in any one second over a combined area of 25% of any 10 degree visual field
// (estimated by 341 x 256 px at 1024 x 768, so 21,824 px). Measured on
// the page as painted: only pages with something that moves (CSS or script animations, a playing
// video, a canvas, an animated image) are recorded, for 2 s of screencast frames; per 8 px cell,
// the luminance series is cut into changes of 10% or more (darker side below 0.80), a flash is
// two of them, and the cells flashing more than 3 times in a 1 s window are added up inside
// each 341 x 256 px field. The red flash threshold is not measured.
export async function flashes(page) {
  const moving = await page.evaluate(() => (document.getAnimations?.().some((a) => a.playState === 'running') ?? false)
    || [...document.querySelectorAll('video')].some((v) => !v.paused) || !!document.querySelector('canvas')
    || [...document.images].some((i) => /\.(gif|apng|webp)(\?|$)/i.test(i.currentSrc || i.src))).catch(() => false);
  if (!moving) return;
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  const vp = page.viewportSize() ?? { width: 1280, height: 800 };
  const scale = Math.min(1, 480 / vp.width);
  try {
    cdp.on('Page.screencastFrame', (f) => {
      frames.push({ t: f.metadata.timestamp, data: f.data });
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'png', maxWidth: Math.round(vp.width * scale), maxHeight: Math.round(vp.height * scale), everyNthFrame: 1 });
    await new Promise((r) => setTimeout(r, 2000));
    await cdp.send('Page.stopScreencast').catch(() => {});
  } catch { await cdp.detach().catch(() => {}); return; }
  await cdp.detach().catch(() => {});
  if (frames.length < 8) return;
  const C = 8;
  const lum = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  let W = 0, H = 0, cw = 0, ch = 0;
  const series = [];
  for (const f of frames) {
    let png;
    try { png = PNG.sync.read(Buffer.from(f.data, 'base64')); } catch { continue; }
    if (!W) { W = png.width; H = png.height; cw = Math.ceil(W / C); ch = Math.ceil(H / C); }
    if (png.width !== W || png.height !== H) continue;
    const cells = new Float32Array(cw * ch);
    const n = new Uint16Array(cw * ch);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, k = ((y / C) | 0) * cw + ((x / C) | 0);
      cells[k] += 0.2126 * lum(png.data[i]) + 0.7152 * lum(png.data[i + 1]) + 0.0722 * lum(png.data[i + 2]);
      n[k]++;
    }
    for (let k = 0; k < cells.length; k++) cells[k] /= n[k] || 1;
    series.push({ t: f.t, cells });
  }
  if (series.length < 8) return;
  // Per cell: the times of changes. A change is a move of 0.1 or more in relative luminance
  // from the last extreme, against the direction of the last change, the darker side below
  // 0.80; a flash is two of them.
  const changes = [];
  for (let k = 0; k < cw * ch; k++) {
    const times = [];
    let ext = series[0].cells[k], dir = 0;
    for (const s of series) {
      const v = s.cells[k];
      const d = v - ext;
      if (dir && Math.sign(d) === dir) { ext = v; continue; }
      if (Math.abs(d) >= 0.1 && Math.min(v, ext) < 0.8) { times.push(s.t); dir = Math.sign(d); ext = v; }
    }
    changes.push(times);
  }
  // Each 1 s window (0.1 s apart): the cells with more than 3 flashes (8 or more changes), and
  // the largest area of them inside one 341 x 256 px field (in page pixels).
  const fw = Math.max(1, Math.round((341 * scale) / C)), fh = Math.max(1, Math.round((256 * scale) / C));
  const cellArea = (C / scale) ** 2;
  const t0 = series[0].t, t1 = series[series.length - 1].t;
  let worst = 0, worstAt = 0;
  for (let w = t0; w === t0 || w + 1 <= t1; w += 0.1) {
    const hot = new Uint8Array(cw * ch);
    let any = false;
    for (let k = 0; k < changes.length; k++) if (changes[k].filter((t) => t >= w && t < w + 1).length >= 8) { hot[k] = 1; any = true; }
    if (any) {
      for (let y = 0; y + fh <= Math.max(ch, fh); y++) for (let x = 0; x + fw <= Math.max(cw, fw); x++) {
        let n = 0;
        for (let yy = y; yy < Math.min(ch, y + fh); yy++) for (let xx = x; xx < Math.min(cw, x + fw); xx++) n += hot[yy * cw + xx];
        if (n * cellArea > worst) { worst = n * cellArea; worstAt = w - t0; }
      }
    }
    if (w + 1 > t1) break;
  }
  if (worst < 21824) return;
  await page.evaluate(() => document.body.setAttribute('data-wrkr-flash', '0')).catch(() => {});
  await push(page, {
    rule: 'wrkr/flashes-above-threshold', kind: 'fail', sc: ['2.3.1'],
    detail: `more than 3 flashes in one second (from ${worstAt.toFixed(1)} s of the 2 s recorded) over about ${Math.round(worst).toLocaleString('en')} px of one 10 degree field (341 x 256 px), more than its 25% (21,824 px): above the general flash threshold`,
  }, 'data-wrkr-flash', '0');
}

// ---------- 2.5.1 pointer gestures ----------
// WCAG 2.5.1: what a multipoint gesture (a pinch, a two-finger swipe) or a path-based one (a
// swipe, a drag along a path) does must also be doable with a single pointer without a path
// (a tap, a click), unless the gesture is essential. Many people cannot pinch or swipe:
// tremor, one hand, a head pointer. Measured in a probe copy, per element listening for touch
// or for pointer/mouse down and move together (sliders, draggables, fields, canvas and media
// exempt): a swipe left and right (touch and mouse drag) and a pinch are performed on it and
// what changed is recorded (text, field values, which text is visible and where it is), less
// what changes by itself over the same time (an autoplaying carousel); then each control near
// it (in it, or in its container up to three levels) is clicked in a fresh copy, and changing
// the same thing is the single-pointer alternative. A gesture that changes something no
// control nearby changes is a fail.
const GESTURE_EXEMPT = 'input, select, textarea, [role=slider], [role=scrollbar], [draggable=true], [contenteditable], canvas, video, audio, iframe';
export async function pointerGestures(page) {
  const cdp = await page.context().newCDPSession(page);
  let paths = [];
  try {
    const { result } = await cdp.send('Runtime.evaluate', {
      includeCommandLineAPI: true, returnByValue: true,
      expression: `(() => {
        const out = [];
        for (const e of document.querySelectorAll('body *')) {
          const l = getEventListeners(e);
          const g = l.touchstart || l.touchmove || l.gesturestart || (l.pointerdown && l.pointermove) || (l.mousedown && l.mousemove);
          if (!g || e.matches(${JSON.stringify(GESTURE_EXEMPT)}) || e.closest('[draggable=true], [role=slider]')) continue;
          if (!e.checkVisibility({ visibilityProperty: true })) continue;
          const r = e.getBoundingClientRect();
          if (r.width < 40 || r.height < 24) continue;
          e.setAttribute('data-wrkr-gesture', String(out.length));
          out.push(out.length);
        }
        return out;
      })()`,
    });
    paths = result?.value ?? [];
  } catch {} finally { await cdp.detach().catch(() => {}); }
  if (!paths.length) return;
  const P = await openProbe(page), sum = tally(page, 'gestures', ['wrkr/gesture-without-single-pointer']);
  const snap = () => P.probe.evaluate(() => {
    const out = {};
    const path = (e) => { const p = []; for (let x = e; x && x.parentElement; x = x.parentElement) p.unshift(x.tagName + ([...x.parentElement.children].indexOf(x))); return p.join('/'); };
    for (const e of document.querySelectorAll('body *')) {
      const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) || e.tagName === 'IMG';
      if ('value' in e && e.matches('input, select, textarea, progress, meter, output')) out['v:' + path(e)] = String(e.value) + (e.checked ? ':on' : '');
      if (!own) continue;
      const k = path(e);
      out['t:' + k] = e.tagName === 'IMG' ? e.currentSrc : [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join('').trim();
      const vis = e.checkVisibility({ visibilityProperty: true, opacityProperty: true });
      const r = e.getBoundingClientRect();
      out['s:' + k] = vis && r.right > 0 && r.left < innerWidth ? `${Math.round(r.left / 8)},${Math.round(r.top / 8)}` : 'off';
    }
    return out;
  }).catch(() => ({}));
  const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
  const locate = (at) => P.probe.evaluate((p) => {
    const e = document.querySelector(p);
    if (!e) return null;
    e.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }, at).catch(() => null);
  // (Touch input needs touch emulation on the copy: one DevTools session per copy page.)
  const sessions = new WeakMap();
  const touch = async (type, pts) => {
    let c = sessions.get(P.probe);
    if (!c) {
      c = await P.probe.context().newCDPSession(P.probe);
      await c.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }).catch(() => {});
      sessions.set(P.probe, c);
    }
    await c.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) }).catch(() => {});
  };
  const GESTURES = {
    'swipe left': async (b) => { const y = b.y + b.h / 2; await touch('touchStart', [[b.x + b.w * 0.8, y]]); for (let i = 1; i <= 8; i++) await touch('touchMove', [[b.x + b.w * (0.8 - 0.075 * i), y]]); await touch('touchEnd', []); },
    'swipe right': async (b) => { const y = b.y + b.h / 2; await touch('touchStart', [[b.x + b.w * 0.2, y]]); for (let i = 1; i <= 8; i++) await touch('touchMove', [[b.x + b.w * (0.2 + 0.075 * i), y]]); await touch('touchEnd', []); },
    'drag left': async (b) => { const y = b.y + b.h / 2; await P.probe.mouse.move(b.x + b.w * 0.8, y); await P.probe.mouse.down(); await P.probe.mouse.move(b.x + b.w * 0.2, y, { steps: 8 }); await P.probe.mouse.up(); },
    'pinch': async (b) => { const cx = b.x + b.w / 2, cy = b.y + b.h / 2; await touch('touchStart', [[cx - 10, cy], [cx + 10, cy]]); for (let i = 1; i <= 6; i++) await touch('touchMove', [[cx - 10 - 8 * i, cy], [cx + 10 + 8 * i, cy]]); await touch('touchEnd', []); },
  };
  const found = [];
  try {
    for (const i of paths) {
      if (overBudget()) { sum.left(`from ${i}`, OVER, paths.length - i); break; }
      // What changes by itself while a gesture would run.
      await P.load();
      const idle0 = await snap();
      await new Promise((r) => setTimeout(r, 1200));
      const idle = new Set(diff(idle0, await snap()));
      P.state.dirty = true;
      const effects = [];
      const mine = () => twin(page, `[data-wrkr-gesture="${i}"]`, P.probe);
      let made = 0, why = APART;
      for (const [name, run] of Object.entries(GESTURES)) {
        if (overBudget()) { why = OVER; break; }
        await P.load();
        const on = await mine();
        if (on.why) { why = on.why; continue; }
        const b = await locate(on.at);
        if (!b) continue;
        made++;
        const a = await snap();
        const before = await baseline(P.probe);
        P.state.dirty = true;
        await run(b);
        await settle(P.probe, before);
        const changed = diff(a, await snap()).filter((k) => !idle.has(k));
        if (changed.length) effects.push({ name, changed });
      }
      if (!made) { sum.left(`element ${i}`, why); continue; }
      if (!effects.length) { sum.tried(); continue; }
      // Controls near it: in it, or in its container up to three levels.
      await P.load();
      const on = await mine();
      if (on.why) { sum.left(`element ${i}`, on.why); continue; }
      const near = await P.probe.evaluate((p) => {
        const e = document.querySelector(p);
        if (!e) return [];
        let box = e;
        for (let d = 0; d < 3 && box.parentElement && box.parentElement !== document.body; d++) box = box.parentElement;
        return [...box.querySelectorAll('button, [role=button], [role=tab], input[type=button], [aria-controls], a[href^="#"], [tabindex="0"]')]
          .filter((c) => c.checkVisibility({ visibilityProperty: true }) && c !== e)
          .map(window.__wrkrFx.path);
      }, on.at).catch(() => null);
      const ctrls = [];
      for (const at of near ?? []) ctrls.push(await inIt(P.probe, KNOW, at).catch(() => null));
      P.state.dirty = true;
      const covered = new Set();
      // ("No control near it does the same" is only said when each of them was clicked.)
      let missed = !near ? 'whose controls nearby could not be read' : null;
      for (const ctrl of ctrls) {
        if (effects.every((e) => covered.has(e.name))) break;
        if (overBudget()) { missed = OVER; break; }
        await P.load();
        const there = ctrl && await inIt(P.probe, FIND, ctrl).catch(() => null);
        if (!there?.at) { missed = 'with a control nearby that was not found again'; continue; }
        const a = await snap();
        const before = await baseline(P.probe);
        P.state.dirty = true;
        await P.probe.evaluate((p) => document.querySelector(p)?.click(), there.at).catch(() => {});
        await settle(P.probe, before);
        const d = new Set(diff(a, await snap()));
        for (const e of effects) if (e.changed.some((k) => d.has(k))) covered.add(e.name);
      }
      const left = effects.filter((e) => !covered.has(e.name));
      if (left.length && missed) { sum.left(`element ${i}`, missed); continue; }
      sum.tried();
      if (left.length) found.push({ i, what: left.map((e) => `${e.name} changes ${e.changed.length} thing(s)`).join('; ') });
    }
  } finally {
    await sum.done();
    await P.close();
  }
  for (const f of found) {
    await push(page, { rule: 'wrkr/gesture-without-single-pointer', kind: 'fail', sc: ['2.5.1'], detail: `${f.what}, and no control near it (a tap or click) changes the same` }, 'data-wrkr-gesture', String(f.i));
  }
}

// ---------- 3.3.7 redundant entry ----------
// WCAG 3.3.7: information the user already entered in the same process is filled in again or
// offered for selection, not asked for a second time, unless re-entering is essential, needed
// for security (a password confirmation), or the earlier information is no longer valid.
// Within one page, two ways a form asks again, read from the form itself: a second field for
// the same email (labelled confirm, re-enter, repeat, verify), and a billing address asked
// next to a shipping address with no control to reuse it (a checkbox or switch naming "same").
// Both are told for review: the exceptions are judgement. Across the steps of a process,
// flows compare what each step asks (not yet).
export async function redundantEntry(page) {
  const hits = await page.evaluate(() => {
    const out = [];
    const vis = (e) => e.checkVisibility?.({ visibilityProperty: true }) ?? true;
    const label = (f) => `${f.labels?.[0]?.textContent ?? ''} ${f.getAttribute('aria-label') ?? ''} ${f.placeholder ?? ''} ${f.name} ${f.id}`.toLowerCase();
    const AGAIN = /confirm|re-?enter|repeat|retype|re-?type|verify|again/;
    for (const [n, form] of [...document.querySelectorAll('form'), document.body].entries()) {
      const fields = [...form.querySelectorAll('input, select, textarea')].filter((f) => vis(f) && !f.disabled && (form !== document.body || !f.closest('form')));
      const emails = fields.filter((f) => f.type === 'email' || /(^|\s)email$/.test(f.autocomplete ?? '') || /e-?mail/.test(label(f)));
      if (emails.length >= 2) {
        const again = emails.slice(1).find((f) => AGAIN.test(label(f)));
        if (again) { again.setAttribute('data-wrkr-redo', `${n}e`); out.push({ id: `${n}e`, what: 'the email address is asked a second time to confirm it' }); }
      }
      const addr = (part) => fields.filter((f) => (f.autocomplete ?? '').includes(part) && /address|postal|country|locality|street/.test(f.autocomplete ?? ''));
      const ship = addr('shipping'), bill = addr('billing');
      const billLabelled = bill.length ? bill : fields.filter((f) => /billing/.test(label(f)) && /address|street|city|post|zip/.test(label(f)));
      const shipLabelled = ship.length ? ship : fields.filter((f) => /(shipping|delivery)/.test(label(f)) && /address|street|city|post|zip/.test(label(f)));
      if (billLabelled.length && shipLabelled.length) {
        const reuse = [...form.querySelectorAll('input[type=checkbox], input[type=radio], [role=switch], [role=checkbox], button')].some((c) => /same|use (my |the )?(shipping|delivery)|as (shipping|delivery)/i.test(`${c.labels?.[0]?.textContent ?? ''} ${c.getAttribute('aria-label') ?? ''} ${c.textContent}`));
        if (!reuse) { billLabelled[0].setAttribute('data-wrkr-redo', `${n}b`); out.push({ id: `${n}b`, what: 'a billing address is asked next to a shipping address, with no control to reuse it' }); }
      }
    }
    return out;
  }).catch(() => []);
  for (const h of hits) await push(page, { rule: 'wrkr/redundant-entry', kind: 'review', sc: ['3.3.7'], detail: `${h.what}: unless re-entering is essential or needed for security, it should be filled in or offered` }, 'data-wrkr-redo', h.id);
}

// ---------- 3.3.4 error prevention (legal, financial, data) ----------
// WCAG 3.3.4: a submission that makes a legal commitment or a financial transaction, changes or
// deletes data the user controls in a data store, or submits test answers is reversible,
// checked for input errors with a chance to correct them, or reviewed and confirmed before it
// is final. Which forms these are is read from the form (payment-card fields, a submit named
// pay, buy, order, purchase, sign, delete account, transfer); whether the submission is
// reversible or confirmed happens after submitting, which a check never does for real: told for
// review unless the form itself carries a confirmation (a checkbox to confirm or a review step
// named so).
export async function commitmentForms(page) {
  const hits = await page.evaluate(() => {
    const out = [];
    const COMMIT = /\b(pay( now)?|buy( now)?|place (my )?order|confirm (order|purchase|payment)|complete (order|purchase|payment)|purchase|checkout|subscribe|sign (the )?(contract|agreement)|delete (my )?account|close (my )?account|transfer|send money|submit (order|payment|application|answers|test|exam))\b/i;
    for (const [n, form] of [...document.querySelectorAll('form')].entries()) {
      if (!form.checkVisibility?.({ visibilityProperty: true })) continue;
      const card = !!form.querySelector('input[autocomplete^="cc-"], input[autocomplete*=" cc-"]');
      const submit = [...form.querySelectorAll('button, input[type=submit], [role=button]')].find((b) => COMMIT.test(`${b.textContent} ${b.value ?? ''} ${b.getAttribute('aria-label') ?? ''}`));
      if (!card && !submit) continue;
      const confirmed = [...form.querySelectorAll('input[type=checkbox], [role=checkbox], [role=switch]')].some((c) => /confirm|reviewed|i (have )?(read|checked|verified)|i understand|i agree/i.test(`${c.labels?.[0]?.textContent ?? ''} ${c.getAttribute('aria-label') ?? ''} ${c.closest('label')?.textContent ?? ''}`))
        || /review (your|my) (order|details|answers)|step \d+ of \d+/i.test(form.textContent);
      if (confirmed) continue;
      const at = submit ?? form;
      at.setAttribute('data-wrkr-commit', String(n));
      out.push({ n, what: card ? 'a payment form' : `a form submitted with "${(submit.textContent || submit.value || '').trim().slice(0, 40)}"` });
    }
    return out;
  }).catch(() => []);
  for (const h of hits) await push(page, { rule: 'wrkr/commitment-not-confirmed', kind: 'review', sc: ['3.3.4'], detail: `${h.what} commits the user (money, a contract or their data) and carries no confirmation step on the page: check that the submission is reversible, checked with a chance to correct, or reviewed and confirmed` }, 'data-wrkr-commit', String(h.n));
}

// ---------- 2.2.1 content that a timer takes away ----------
// Text that the user's action shows (a focus, a click: not a timer) and that a timer
// callback hides again within 20 s, with nothing done by the user: a time limit on reading
// it. Watched from before the keyboard and pointer checks until the end of the checks
// (watchTransient installs, transientContent reports). Whether a time limit applies (an
// exception: real-time, essential, the text available elsewhere) is a judgement: review.
export async function watchTransient(page) {
  await page.evaluate(() => {
    if (window.__wrkr.transient) return;
    const st = window.__wrkr.transient = { since: new Map(), hits: new Set() };
    const shown = (el) => el.isConnected && el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) && (el.innerText ?? '').trim().split(/\s+/).length >= 3;
    const seen = (records, fromTimer) => {
      const els = new Set();
      for (const r of records) {
        if (r.target.nodeType === 1) els.add(r.target);
        for (const n of r.addedNodes ?? []) if (n.nodeType === 1) els.add(n);
      }
      for (const el of els) {
        if (shown(el)) { if (!st.since.has(el) && !fromTimer) st.since.set(el, performance.now()); }
        else if (st.since.has(el)) {
          if (fromTimer && performance.now() - st.since.get(el) < 20000) st.hits.add(el);
          st.since.delete(el);
        }
      }
    };
    const mo = new MutationObserver((records) => seen(records, false));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'hidden'], childList: true, subtree: true });
    const orig = window.setTimeout;
    window.setTimeout = function (cb, ms, ...args) {
      if (typeof cb !== 'function') return orig.call(this, cb, ms, ...args);
      return orig.call(this, function (...a) {
        seen(mo.takeRecords(), false);
        try { return cb.apply(this, a); } finally { seen(mo.takeRecords(), true); }
      }, ms, ...args);
    };
  });
}

export async function transientContent(page) {
  await page.evaluate(() => {
    const st = window.__wrkr.transient;
    for (const el of st?.hits ?? []) {
      const words = (el.innerText || el.textContent).replace(/\s+/g, ' ').trim().slice(0, 80);
      window.__wrkr.findings.push({ rule: 'wrkr/content-disappears-on-timer', kind: 'review', sc: ['2.2.1'], el, detail: `"${words}" appears after a user action and a timer removes it again within 20 s` });
    }
  });
}

// ---------- 1.1.1 text in an image that its text alternative leaves out ----------
// OCR reads each image's text (ocr.js) and compares it with the image's text
// alternative. Reported (F30, F20, F39 territory) when the image is an image
// of text (flat, with words OCR is sure of; ocr.js judgeImageText) and:
//   different: the alternative says none of the words the image shows, and
//     the text around the image does not either;
//   empty: alt="" although most of its words appear nowhere next to it;
//   partial: the alternative gives some of the words and leaves out six or
//     more, at least half, that the text around it does not give either;
//   number: a number of three or more digits it shows (a phone number, a
//     price) is in neither the alternative nor the text around it.
// Images inside links and buttons are left out: their alternative names the
// control's purpose, which need not be the image's text (2.4.4, 4.1.2).
// Images without alt are axe's (image-alt), hidden ones have no alternative
// to judge. Larger ones first, until the time is over.
export async function imageText(page) {
  const { ocrAvailable, ocrWorker, prepare, flatness, readWords, strongWords, judgeImageText } = await import('./ocr.js');
  if (!ocrAvailable()) throw new Error('tesseract.js not installed: image text not read');
  const imgs = await page.evaluate(() => {
    const textOf = (el) => (el?.innerText ?? el?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const out = [];
    let k = 0;
    for (const img of document.querySelectorAll('img[alt]')) {
      if (!img.complete || !img.naturalWidth || !img.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })) continue;
      if (img.closest('a[href], button, [role=button], [role=link], [aria-hidden=true]')) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 30 || r.height < 12) continue;
      const lb = img.getAttribute('aria-labelledby');
      const named = lb ? lb.split(/\s+/).map((id) => textOf(document.getElementById(id))).join(' ') : img.getAttribute('aria-label');
      const alt = (named ?? img.getAttribute('alt') ?? '').trim();
      const near = [img.closest('figure')?.querySelector('figcaption'), ...(img.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)),
        img.closest('p, li, td, th, dd, dt, blockquote, figure, section, article, div, main, body')].map(textOf).join(' ').slice(0, 2000);
      img.setAttribute('data-wrkr-ocr', String(k));
      out.push({ id: String(k++), alt, near, area: r.width * r.height });
    }
    return out.sort((a, b) => b.area - a.area);
  });
  if (!imgs.length) return;
  const scroll = await page.evaluate(() => [scrollX, scrollY]), count = tally(page, 'image-text', ['wrkr/image-text-not-in-alt']);
  const worker = await ocrWorker();
  // Only the image is painted while it is captured: a cookie banner, sticky
  // header or dialog over it would otherwise be read as the image's text.
  const solo = await page.addStyleTag({ content: 'html *{visibility:hidden!important}html [data-wrkr-ocr-now]{visibility:visible!important}' }).catch(() => null);
  try {
    for (const [n, im] of imgs.entries()) {
      if (overBudget()) { count.left(`images from ${n}, the smaller ones`, OVER, imgs.length - n); break; }
      let shot;
      const sel = `[data-wrkr-ocr="${im.id}"]`;
      try {
        await page.evaluate((s) => document.querySelector(s)?.setAttribute('data-wrkr-ocr-now', ''), sel);
        shot = await page.locator(sel).screenshot({ timeout: 5000, scale: 'css' });
      } catch { continue; } finally { await page.evaluate((s) => document.querySelector(s)?.removeAttribute('data-wrkr-ocr-now'), sel).catch(() => {}); }
      count.tried();
      let words = await readWords(worker, prepare(shot));
      if (!strongWords(words).length) words = await readWords(worker, prepare(shot, { invert: true }));
      const v = judgeImageText({ words, flat: flatness(shot), alt: im.alt, near: im.near });
      if (!v) continue;
      const q = (ws) => `"${ws.join(' ').slice(0, 80)}"`;
      const detail = v.why === 'empty' ? `alt="" but the image shows ${q(v.shows)}, which is not in the text around it`
        : v.why === 'different' ? `the image shows ${q(v.shows)}; its text alternative "${im.alt.slice(0, 60)}" says none of it`
          : v.why === 'number' ? `the image shows the number ${q(v.missing)}; neither its text alternative "${im.alt.slice(0, 60)}" nor the text around it gives it`
            : `the text alternative "${im.alt.slice(0, 60)}" leaves out ${v.missing.length} of the ${v.shows.length} words the image shows: ${q(v.missing)}`;
      await push(page, { rule: 'wrkr/image-text-not-in-alt', kind: 'fail', sc: ['1.1.1'], detail }, 'data-wrkr-ocr', im.id);
    }
  } finally {
    await count.done();
    await solo?.evaluate((e) => e.remove()).catch(() => {});
    await worker.terminate().catch(() => {});
    await page.evaluate(([x, y]) => window.scrollTo({ left: x, top: y, behavior: 'instant' }), scroll).catch(() => {});
  }
}
