// wrkr checker: axe-core rules + wrkr checks that need a real browser
// (keyboard traversal, traps, focus visibility by pixel diff, focus obscured,
// reflow at 320px, event listeners) or structure/meaning heuristics that rule
// engines skip.
//
// Findings: [{ rule, kind: 'fail' | 'review', sc: [...], el }]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PNG } from 'pngjs';
import { domChecks } from './dom-checks.js';
import { installIdleTracker, settle, baseline, deadline, overBudget, lanes, SETTLE_BUDGET_MS } from './idle.js';
import { judgeFindings } from './decide/judge.js';
import { contrastOnPixels, textSpacing, textResize, hoverContent, layerFocus, languageOfParts, sameNameLinks, autoplayAudio, selectChangesContext, animatedGifs, pointerOnlyControls, fieldBoundary, linkHoverCue, buttonSpace, characterKeyShortcuts, motionActuation, imagesOfText, pasteBlocked, pointerCancellation, flashes, pointerGestures, redundantEntry, commitmentForms, outline, tally, watchTransient, transientContent, imageText } from './render-checks.js';

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const MARK = 'data-wrkr-id';

// Precision gate (HEURISTICS.md "Precision gate"): a rule may report "fail"
// only if its measured real-site precision reaches axe's level, or, before any
// real-site measurement, if its fail is a direct spec measurement validated on
// the W3C ACT suite with no false alarms. Generated from data by
// bench/realsites/policy.js; any other fail is reported as review and keeps
// its raw verdict in `claim`.
const POLICY = JSON.parse(readFileSync(new URL('./policy.json', import.meta.url), 'utf8'));
export const mayFail = (rule) => POLICY.rules[rule]?.fail === true;

export const VERSION = '0.7.0';

// Run-time budgets (not tuning): one browser operation (a screenshot), and one
// whole check on one page. Exceeding a budget is recorded in checkErrors and
// the check's measurements so far are kept.
const OP_BUDGET_MS = 5000;
const CHECK_SECONDS = 120;

// Rules from axe we drop: page-wide best practices that point at every element
// rather than at a defect.
const AXE_SKIP = new Set(['region']);

// axe rules that cite no WCAG criterion (best practice: landmark-one-main,
// empty-table-header, ...) are left out by default: they can never be a WCAG
// finding, and on W3C's repaired BAD pages they were 7 of 145 review items.
// check(page, { bestPractice: true }) keeps them, as review.
async function runAxe(page, { bestPractice = false } = {}) {
  await page.addScriptTag({ content: axeSource });
  return page.evaluate(async ([skip, bestPractice]) => {
    // (axe ships its WCAG AAA rules switched off. wrkr reports every level, each finding labelled
    // with it, and the conformance report keeps a Level AAA table: they run.)
    const r = await window.axe.run(document, { rules: { 'color-contrast-enhanced': { enabled: true }, 'meta-refresh-no-exceptions': { enabled: true }, 'identical-links-same-purpose': { enabled: true } } });
    const out = [];
    // What the check read off the page and held against a number of the standard. A check that has none says that
    // something is there or not, never whether it is right (`measure`: fix/ counts only those as proof).
    const measure = (id, n, el) => {
      const d = [...n.any, ...n.all, ...n.none].map((c) => c.data).find((x) => x && (x.expectedContrastRatio ?? x.requiredContrastRatio ?? x.minSize) != null);
      if (id === 'tabindex') return { measure: { what: 'tabindex', is: el.tabIndex, needs: '0 or none' } };
      // (A "cannot tell" says so with a contrast of 0, which no two colours have: nothing was measured then.)
      return !d || (d.minSize == null && !d.contrastRatio) || (d.minSize != null && !(d.width > 0)) ? {} : { measure: d.minSize != null ? { what: 'size in px', is: `${d.width} x ${d.height}`, needs: d.minSize } : { what: 'contrast', is: d.contrastRatio, needs: parseFloat(d.expectedContrastRatio ?? d.requiredContrastRatio) } };
    };
    const add = (list, kind) => {
      for (const v of list) {
        if (skip.includes(v.id)) continue;
        const sc = v.tags.filter((t) => /^wcag\d{3,4}$/.test(t))
          .map((t) => t.slice(4).split('').join('.').replace(/^(\d)\.(\d)\.(\d)\.(\d)$/, '$1.$2.$3$4'));
        // A "fail" from wrkr means "fails WCAG": axe best-practice rules (no
        // success criterion) are reported as review.
        if (!sc.length && !bestPractice) continue;
        for (const n of v.nodes) {
          const el = document.querySelector(n.target[0]);
          if (el) out.push({ rule: `axe/${v.id}`, kind: sc.length ? kind : 'review', sc, el, ...(list === r.incomplete && { detail: `axe could not tell: ${[...n.any, ...n.all, ...n.none].map((c) => c.message).filter(Boolean).join(' ')}` }), ...measure(v.id, n, el) });
        }
      }
    };
    add(r.violations, 'fail');
    add(r.incomplete, 'review');
    window.__wrkr.findings.push(...out);
  }, [[...AXE_SKIP], bestPractice]);
}

// IBM Equal Access (Apache-2.0), WCAG 2.2 ruleset, beside axe. On the 104 documented A/AA
// issues of the detection benchmarks (engine/RESULTS-detection.md), axe failed 32 and IBM 35
// with only 37 between them: each finds what the other misses. A rule that failed W3C's
// repaired pages is held at review (aria_form_label_unique, 2 false alarms); so is any rule
// policy.json holds. A finding axe already made on the same element and criterion is not
// repeated.
const ibmSource = (() => { try { return readFileSync(require.resolve('accessibility-checker-engine/ace.js'), 'utf8'); } catch { return null; } })();
const IBM_HOLD = new Set(['aria_form_label_unique']);
async function runIbm(page) {
  if (!ibmSource) return;
  await page.addScriptTag({ content: ibmSource });
  const held = [...IBM_HOLD, ...Object.entries(POLICY.rules).filter(([k, v]) => k.startsWith('ibm/') && v.fail === false).map(([k]) => k.slice(4))];
  await page.evaluate(async (held) => {
    const checker = new window.ace.Checker();
    const scByRule = {};
    for (const g of checker.getGuidelines().filter((g) => g.id === 'WCAG_2_2')) {
      for (const cp of g.checkpoints) for (const r of cp.rules ?? []) (scByRule[r.id] ??= []).push(cp.num);
    }
    const report = await checker.check(document, ['WCAG_2_2']);
    const have = window.__wrkr.findings.filter((f) => f.rule.startsWith('axe/'));
    const out = [];
    for (const r of report.results) {
      const [policy, outcome] = r.value;
      if (policy !== 'VIOLATION' || outcome === 'PASS') continue;
      const sc = scByRule[r.ruleId] ?? [];
      if (!sc.length) continue;
      // (Some paths, into SVG or shadow content, are not valid XPath here: skipped.)
      let el = null;
      try { el = document.evaluate(r.path.dom, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue; } catch {}
      if (!el || el.nodeType !== 1) continue;
      const kind = outcome === 'FAIL' && !held.includes(r.ruleId) ? 'fail' : 'review';
      if (have.some((f) => f.el === el && f.sc.some((s) => sc.includes(s)) && (f.kind === 'fail' || kind === 'review'))) continue;
      out.push({ rule: `ibm/${r.ruleId}`, kind, sc, el });
      // The rule's own words, as axe's are kept: its title, why this element, and the help page.
      const meta = (window.__wrkr.ibmMeta ??= {});
      if (!meta[`ibm/${r.ruleId}`]) {
        const eng = checker.engine ?? checker;
        const said = (f) => { try { const v = f(); return typeof v === 'string' && v && !v.startsWith(r.ruleId) ? v : null; } catch { return null; } };
        meta[`ibm/${r.ruleId}`] = { help: said(() => eng.getMessage(r.ruleId, 'group')), description: typeof r.message === 'string' ? r.message : null, helpUrl: said(() => eng.getHelp(r.ruleId, r.reasonId)) };
      }
    }
    window.__wrkr.findings.push(...out);
  }, held);
}

// Mark elements with pointer listeners (data-wrkr-click) and key listeners
// (data-wrkr-key), including ones added with addEventListener, which static
// analysis can't see.
async function markListeners(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Runtime.evaluate', {
    includeCommandLineAPI: true,
    expression: `(() => {
      const keys = (l) => !!(l.keydown || l.keyup || l.keypress);
      for (const el of document.querySelectorAll('body *')) {
        const l = getEventListeners(el);
        if (l.click || l.mousedown || l.mouseup || l.pointerdown || el.hasAttribute('onclick')) el.setAttribute('data-wrkr-click', '');
        if (l.mouseenter || l.mouseover || el.hasAttribute('onmouseover') || el.hasAttribute('onmouseenter')) el.setAttribute('data-wrkr-hover', '');
        if (keys(l) || el.hasAttribute('onkeydown') || el.hasAttribute('onkeyup') || el.hasAttribute('onkeypress')) el.setAttribute('data-wrkr-key', '');
      }
    })()`,
  });
  await cdp.detach();
}

// Record the role the browser exposes to assistive technology for elements
// whose exposure decides a check (tables: data table vs layout table).
async function markAxRoles(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'table' });
    for (const nodeId of nodeIds) {
      const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
      const role = nodes?.[0]?.role?.value;
      if (role) await cdp.send('DOM.setAttributeValue', { nodeId, name: 'data-wrkr-axrole', value: String(role) });
    }
  } finally {
    await cdp.detach();
  }
}

const report = (page, id, finding) => page.evaluate(([MARK, id, f]) => {
  const el = document.querySelector(`[${MARK}="${id}"]`);
  if (el) window.__wrkr.findings.push({ ...f, el });
}, [MARK, id, finding]);

// One evaluation per keyboard step: which element has focus, whether focus
// was thrown away on arrival, whether the focused element is entirely covered
// by other content (sampling points of its visible box: covered only if every
// point is), and where its focus indicator can be drawn. Also arms the idle
// tracker for the next key press, so a step costs one round trip besides the
// key press itself.
async function stepState([MARK, cause, budget, style]) {
  // Wait for the page to finish reacting to the key press (idle.js settle,
  // in the page: one round trip per step instead of two).
  const t0 = window.__wrkrIdle;
  if (t0 && cause) {
    t0.armed = 0; t0.open = 0;
    const end = performance.now() + budget;
    await new Promise((resolve) => { const poll = () => (window.__wrkrPending(cause) === 0 || performance.now() > end ? resolve() : t0.setTimeout.call(window, poll, 16)); poll(); });
  }
  const el = document.activeElement;
  const id = el?.getAttribute?.(MARK) ?? null;
  const out = { id, lost: window.__wrkrLastFocus ?? null, tag: el?.tagName ?? null, cover: null, cause: null, box: null };
  window.__wrkrLastFocus = null;
  if (id !== null) {
    const r = el.getBoundingClientRect();
    const x0 = Math.max(r.left, 0) + 2, x1 = Math.min(r.right, innerWidth) - 2;
    const y0 = Math.max(r.top, 0) + 2, y1 = Math.min(r.bottom, innerHeight) - 2;
    if (x1 <= x0 || y1 <= y0) out.cover = 'offscreen';
    else {
      const pts = [[(x0 + x1) / 2, (y0 + y1) / 2], [x0, y0], [x1, y0], [x0, y1], [x1, y1]];
      const tops = pts.map(([x, y]) => document.elementFromPoint(x, y));
      const covered = tops.filter((t) => t && t !== el && !el.contains(t));
      out.cover = covered.length === pts.length ? 'hidden' : covered.length ? 'partial' : 'visible';
      if (out.cover === 'hidden') {
        // The cause: the outermost positioned (fixed / sticky / absolute)
        // ancestor of what covers the centre, i.e. the overlay itself.
        let layer = tops[0];
        for (let a = tops[0]; a && a !== document.body; a = a.parentElement) if (getComputedStyle(a).position !== 'static') layer = a;
        const path = (e) => { const p = []; for (let x = e; x && x.parentElement && x !== document.body; x = x.parentElement) p.unshift(`${x.tagName.toLowerCase()}:nth-child(${[...x.parentElement.children].indexOf(x) + 1})`); return `body > ${p.join(' > ')}`; };
        out.cause = path(layer);
        const cls = typeof layer.className === 'string' && layer.className.trim() ? '.' + layer.className.trim().split(/\s+/)[0] : '';
        out.causeTag = `<${layer.tagName.toLowerCase()}${layer.id ? '#' + layer.id : ''}${cls}>`;
      }
    }
    // Where a focus indicator of this element can be drawn: its border box
    // plus its outline (width + offset) and box-shadow extents (CSS UI 4,
    // Backgrounds 3), plus one pixel of antialiasing; document coordinates.
    const cs = getComputedStyle(el);
    const outline = cs.outlineStyle !== 'none' ? parseFloat(cs.outlineWidth) + Math.max(0, parseFloat(cs.outlineOffset) || 0) : 0;
    const shadow = cs.boxShadow === 'none' ? 0 : Math.max(0, ...cs.boxShadow.split(/,(?![^(]*\))/).map((sh) => {
      const n = (sh.replace(/rgba?\([^)]*\)/, '').match(/-?[\d.]+px/g) ?? []).map(parseFloat);
      return Math.abs(n[0] ?? 0) + Math.abs(n[1] ?? 0) + (n[2] ?? 0) + Math.max(0, n[3] ?? 0);
    }));
    const pad = Math.ceil(Math.max(outline, shadow)) + 1;
    // Only the part inside the viewport: that is where the user sees it.
    const x = Math.max(0, Math.floor(r.left - pad)), y = Math.max(0, Math.floor(r.top - pad));
    const width = Math.min(innerWidth, Math.ceil(r.right + pad)) - x, height = Math.min(innerHeight, Math.ceil(r.bottom + pad)) - y;
    if (el.checkVisibility() && r.width && r.height && width > 0 && height > 0) out.box = { x: x + scrollX, y: y + scrollY, width, height };
    // An indicator drawn on an ancestor (focus-within, :has): the union of the
    // ancestors' boxes below <body>, inside the viewport.
    let ax0 = Infinity, ay0 = Infinity, ax1 = -Infinity, ay1 = -Infinity;
    for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const q = a.getBoundingClientRect();
      if (!q.width || !q.height) continue;
      ax0 = Math.min(ax0, q.left); ay0 = Math.min(ay0, q.top); ax1 = Math.max(ax1, q.right); ay1 = Math.max(ay1, q.bottom);
    }
    ax0 = Math.max(0, Math.floor(ax0)); ay0 = Math.max(0, Math.floor(ay0)); ax1 = Math.min(innerWidth, Math.ceil(ax1)); ay1 = Math.min(innerHeight, Math.ceil(ay1));
    out.viewport = { x: scrollX, y: scrollY, width: innerWidth, height: innerHeight };
    out.ancestors = ax1 > ax0 && ay1 > ay0 ? { x: ax0 + scrollX, y: ay0 + scrollY, width: ax1 - ax0, height: ay1 - ay0 } : null;
  }
  // 2.4.7, first test (forward pass with pixels): does blurring change how the
  // element or its ::before/::after paint (a painted outline, shadow, border,
  // background, colour, decoration, opacity, transform)? Then the focus
  // state is drawn. Done here, at the same moment, to save round trips;
  // focus is given back before the next key press.
  if (style && id !== null && out.box && out.tag !== 'IFRAME' && out.cover !== 'hidden') {
    const alpha = (c) => { const v = (c.match(/[\d.]+/g) ?? []).map(Number); return v.length < 4 ? 1 : v[3]; };
    const paint = (cs) => [
      cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && alpha(cs.outlineColor) > 0 ? `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor} ${cs.outlineOffset}` : '',
      cs.boxShadow, cs.borderTopColor, cs.borderRightColor, cs.borderBottomColor, cs.borderLeftColor, cs.borderTopWidth, cs.borderBottomWidth,
      cs.borderTopStyle, cs.borderBottomStyle, cs.backgroundColor, cs.backgroundImage, cs.color, cs.textDecorationLine, cs.textDecorationColor,
      cs.opacity, cs.transform, cs.filter, cs.content,
    ].join('|');
    const sig = () => ['', '::before', '::after'].map((p) => paint(getComputedStyle(el, p || null))).join('#');
    // (The page's own focus and blur handlers don't see the probe: one that starts a timer moving
    // focus, ACT 80af7b Passed Example 7's, moved it in the middle of a later step, and under load
    // that read as a trap. An indicator a script draws isn't seen here then: the pixel test is.)
    window.__wrkrQuiet = true;
    let focused, blurred;
    try {
      focused = sig();
      el.blur();
      blurred = sig();
      el.focus({ preventScroll: true });
    } finally { window.__wrkrQuiet = false; }
    out.styleChanged = focused !== blurred;
    // Focus handlers may have moved focus elsewhere: give it back.
    if (out.styleChanged && document.activeElement !== el) el.focus({ preventScroll: true });
  }
  const t = window.__wrkrIdle;
  if (t) { t.armed = ++t.cause; t.open = 0; out.next = t.cause; }
  return out;
}

// Tab through the page like a keyboard user, forwards then backwards.
// Forwards: focus visibility and traps. Both directions: focused element
// hidden behind author content (grouped by the content that hides it).
// One pass per direction, one evaluation per step, captures only around the
// focused element (v0.6 captured every candidate full-page before traversal).
async function keyboardChecks(page, { pixels = true } = {}) {
  const count = tally(page, pixels ? 'keyboard' : 'keyboard-phone', ['wrkr/focus-obscured', 'wrkr/keyboard-trap', 'wrkr/keyboard-trap-cycle', 'wrkr/focus-removed-on-focus', ...(pixels ? ['wrkr/focus-not-visible'] : [])]);
  const candidates = await page.evaluate((MARK) => {
    const sel = 'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable=""], [contenteditable="true"]';
    return [...document.querySelectorAll(sel)].map((el, i) => { el.setAttribute(MARK, String(i)); return String(i); });
  }, MARK);
  const cdp = pixels ? await page.context().newCDPSession(page) : null;
  // Capture a document region as decoded pixels.
  const capture = async (box) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip: { ...box, scale: 1 }, fromSurface: true });
    return PNG.sync.read(Buffer.from(data, 'base64')).data;
  };
  const active = () => page.evaluate((MARK) => document.activeElement?.getAttribute(MARK) ?? null, MARK);
  // Move focus past a trap so traversal can continue, the way a tester would.
  const escape = (from, backwards = false) => page.evaluate(([MARK, from, backwards]) => {
    const all = [...document.querySelectorAll(`[${MARK}]`)];
    const at = all.findIndex((e) => e.getAttribute(MARK) === from);
    for (const el of backwards ? all.slice(0, at).reverse() : all.slice(at + 1)) {
      el.focus();
      if (document.activeElement === el) return true;
    }
    return false;
  }, [MARK, from, backwards]);

  // focus-obscured, grouped by cause: one finding per covering layer, with
  // every control it hides as an instance (CHECKER_ISSUES.md #14).
  const obscured = new Map();
  const seenObscured = new Set();
  const noteObscured = (s) => {
    if (s.cover !== 'hidden' || seenObscured.has(s.id)) return;
    seenObscured.add(s.id);
    const g = obscured.get(s.cause) ?? { ids: [], tag: s.causeTag };
    g.ids.push(s.id);
    obscured.set(s.cause, g);
  };

  await page.evaluate((MARK) => {
    document.activeElement?.blur();
    window.scrollTo({ left: 0, top: 0, behavior: 'instant' }); // instant: pages may set scroll-behavior: smooth
    // Remember which element last received focus, to catch focus being thrown
    // away as soon as it arrives (onfocus="blur()": failure technique F55).
    window.__wrkrLastFocus = null;
    if (!window.__wrkrFocusLog) {
      window.__wrkrFocusLog = true;
      // 'focus' in the capture phase, not 'focusin': it runs before the
      // element's own focus handler, and when that handler calls blur() the
      // browser never fires focusin (Chromium).
      document.addEventListener('focus', (e) => { window.__wrkrLastFocus = e.target?.getAttribute?.(MARK) ?? null; }, true);
      // (While the style probe moves focus, window.__wrkrQuiet: the page's handlers don't run.)
      for (const type of ['focus', 'blur', 'focusin', 'focusout']) window.addEventListener(type, (e) => { if (window.__wrkrQuiet) e.stopImmediatePropagation(); }, true);
    }
  }, MARK);
  let st = await page.evaluate(stepState, [MARK]);
  // Press a key, then let the page finish what it did in response (focus
  // handlers often move focus from a timer); the previous step armed the
  // idle tracker (st.next).
  const prof = { press: 0, settle: 0, state: 0, shots: 0, n: 0 };
  let styleStep = pixels;
  const press = async (key) => {
    let t = Date.now();
    await page.keyboard.press(key);
    prof.press += Date.now() - t; t = Date.now();
    st = await page.evaluate(stepState, [MARK, st.next, SETTLE_BUDGET_MS, styleStep]);
    prof.state += Date.now() - t; prof.n++;
    return st.id;
  };
  const resync = async () => { st = await page.evaluate(stepState, [MARK]); return st.id; };

  // Focus reaches the browser's own UI from the page's last control by Tab, or its first by
  // Shift+Tab. ACT 80af7b counts that as getting out even when a timer then pulls focus back:
  // its Failed Example 1 note, and Passed Example 7. (A blur to no element is no sign of it: a
  // blur handler that moves focus itself makes one.)
  const edge = (key) => page.evaluate(([MARK, back]) => {
    const tabbable = [...document.querySelectorAll(`[${MARK}]`)].filter((e) => e.tabIndex >= 0 && !e.disabled && !e.closest('[inert]') && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden');
    const order = [...tabbable.filter((e) => e.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex), ...tabbable.filter((e) => e.tabIndex === 0)];
    return document.activeElement === (back ? order[0] : order.at(-1));
  }, [MARK, key === 'Shift+Tab']);
  // A cycle of controls (cyc, the ids in tab order) that Tab came round on. It traps only
  // when controls outside it are never reached and focus can't leave it: by Shift+Tab, by Esc,
  // or by a key combination the page's text advises (never a function key: F5 reloads) (ACT 80af7b's Failed Examples 3 to 5:
  // controls whose blur hands focus to each other; its Passed Examples 4 and 5: Ctrl+M,
  // advised, gets out). A cycle inside a modal dialog is the dialog's focus containment
  // (ARIA APG), not a trap; one with a help control in it may say how to leave: a review.
  // (Its own rule: shaped on ACT's examples, so its ACT hits are fitted, not evidence. The
  // precision gate keeps it review until it is measured elsewhere: bench/act/policy.mjs FITTED.)
  const cycleTrap = async (cyc) => {
    const inCycle = new Set(cyc);
    const info = await page.evaluate(([MARK, cyc]) => {
      const els = cyc.map((c) => document.querySelector(`[${MARK}="${c}"]`)).filter(Boolean);
      const tabbable = (e) => e.tabIndex >= 0 && !e.disabled && !e.closest('[inert]') && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
      const outside = [...document.querySelectorAll(`[${MARK}]`)].filter((e) => !cyc.includes(e.getAttribute(MARK)) && tabbable(e)).length;
      const modal = els.length > 0 && els.every((e) => e.closest('dialog[open], [aria-modal="true"]'));
      const help = els.some((e) => /\b(how to|help|instructions?|exit|escape|skip)\b/i.test(e.textContent + ' ' + (e.getAttribute('aria-label') ?? '')));
      const advised = (document.body.innerText.match(/\b(?:press|use|hit)\s+((?:(?:ctrl|control|alt|shift|meta|cmd)\s*\+\s*)+[a-z0-9]|esc(?:ape)?\b)/i) ?? [])[1] ?? null;
      return { outside, modal, help, advised };
    }, [MARK, cyc]);
    if (!info.outside || info.modal) return;
    const out = async (key) => {
      const left = /^(Shift\+)?Tab$/.test(key) && (await edge(key));
      const at = await press(key);
      return left || at === null || !inCycle.has(at);
    };
    for (let i = 0; i < cyc.length + 2; i++) if (await out('Shift+Tab')) return;
    if (await out('Escape')) return;
    if (await out('Tab')) return;
    if (info.advised) {
      const key = info.advised.replace(/\s+/g, '').replace(/^esc(ape)?$/i, 'Escape').replace(/(ctrl|control)/i, 'Control').replace(/cmd/i, 'Meta').replace(/(alt|shift|meta)/gi, (m) => m[0].toUpperCase() + m.slice(1).toLowerCase()).replace(/\+([a-z])$/i, (m, c) => `+${c.toLowerCase()}`); // (a letter as typed: "Q" would send e.key "Q", Shift held)
      if (await out(key).catch(() => false)) return;
    }
    await report(page, cyc[0], { rule: 'wrkr/keyboard-trap-cycle', kind: info.help ? 'review' : 'fail', sc: ['2.1.2'], detail: `focus cycles among ${cyc.length} controls; Tab, Shift+Tab and Esc${info.advised ? ` and the advised ${info.advised}` : ''} never leave them` });
  };

  const order = [], covers = new Map(); // (covers: what was over a control each time the focus stood on it)
  const seen = new Set();
  let prev = null;
  let frameSteps = 0;
  const lostSeen = new Set();
  for (let i = 0; i < candidates.length * 2 + 5 && !overBudget(); i++) {
    let id = await press('Tab');
    if (id === null && st.lost !== null) {
      // F55: confirm that focus is really removed on arrival: give the element
      // focus again and let the page react. Elements that keep focus (skip
      // links moving on-screen during the first check) are not reported
      // (CHECKER_ISSUES.md #11).
      const lost = st.lost;
      const removed = await page.evaluate(async ([MARK, lost]) => {
        const el = document.querySelector(`[${MARK}="${lost}"]`);
        el?.focus();
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
        return !!el && document.activeElement !== el;
      }, [MARK, lost]);
      if (removed) {
        // Focus is on <body> now, but the browser keeps its place at the
        // element, so the next Tab goes on from it: continue the traversal
        // (the next elements that throw focus away are found the same way;
        // treating "no focus" as the end stopped at the first one).
        // Only if the same element comes round again, skip past it.
        if (!lostSeen.has(lost)) {
          lostSeen.add(lost);
          await report(page, lost, { rule: 'wrkr/focus-removed-on-focus', kind: 'fail', sc: ['2.1.1', '2.4.7'] });
          continue;
        }
        if (!(await escape(lost))) break;
      }
      id = await resync();
    }
    if (id !== null && id === prev) {
      if (st.tag === 'IFRAME') {
        // Focus inside an iframe: the top document's activeElement stays the
        // <iframe> while Tab moves through the frame's own controls
        // (CHECKER_ISSUES.md #12), so keep pressing; a frame that keeps focus
        // for as many presses as the page has controls is a review item.
        if (++frameSteps <= candidates.length + 5) continue;
        await report(page, id, { rule: 'wrkr/keyboard-trap', kind: 'review', sc: ['2.1.2'], detail: 'focus stayed in this frame for the whole traversal' });
      } else {
        // A trap (WCAG 2.1.2, ACT 80af7b) means focus can't be moved away with
        // the standard keys: confirm that Shift+Tab can't leave either.
        // (Shift+Tab from the page's first control reaches the browser UI: out, whatever a
        // timer does next. ACT 80af7b Passed Example 7, which this flagged under load.)
        const first = await edge('Shift+Tab');
        const back = await press('Shift+Tab');
        if (back === id && !first) await report(page, id, { rule: 'wrkr/keyboard-trap', kind: 'fail', sc: ['2.1.2'] });
      }
      frameSteps = 0;
      if (!(await escape(id))) break;
      id = await resync();
    }
    frameSteps = 0;
    if (id === null) { if (order.length) break; else continue; }
    if (seen.has(id)) {
      // Tab came back to a control it already passed without leaving the page: focus cycles.
      // The end of a page's tab order goes to the browser UI (id null, above), so a cycle is a
      // trap (2.1.2, ACT 80af7b) unless the standard keys or a key the page advises get out.
      await cycleTrap(order.slice(order.indexOf(id)));
      break;
    }
    seen.add(id);
    order.push(id);
    prev = id;
    noteObscured(st);
    if (st.cover) covers.set(id, [st.cover]);
    if (!pixels || !st.box || st.tag === 'IFRAME' || st.cover === 'hidden') continue;
    // 2.4.7: compare the focused element with itself unfocused, at the same
    // scroll position and moment (v0.6 compared captures taken at different
    // times and scroll positions: CHECKER_ISSUES.md #5). First by style: if
    // blurring changes how the element or its ::before/::after paint (a
    // painted outline, shadow, border, background, colour, decoration,
    // opacity, transform), the focus state is drawn. Otherwise by pixels:
    // capture the viewport focused, blurred, and focused again, and look for
    // pixels that differ between focused and blurred around the element or,
    // for an indicator drawn on an ancestor (focus-within), in its ancestors'
    // area below <body>; pixels that differ between the two focused captures
    // moved by themselves and don't count. Movement can only hide a failure,
    // never invent one.
    let visible = st.styleChanged; const ts = Date.now();
    const pass = () => page.evaluate(([MARK, id]) => document.querySelector(`[${MARK}="${id}"]`)?.setAttribute('data-wrkr-focus-pass', ''), [MARK, id]).catch(() => {});
    if (visible) { await pass(); prof.shots += Date.now() - ts; continue; }
    try {
      if (!visible) {
        const vp = st.viewport;
        const f1 = await capture(vp);
        // Elements the page changes when focus leaves (onblur handlers that
        // toggle an indicator next to the control, ACT oj04fd passed example
        // 4) are where its indicator is drawn: their boxes are compared too.
        const changedBoxes = await page.evaluate(() => {
          window.__wrkrBlurred = document.activeElement;
          const mo = new MutationObserver(() => {});
          mo.observe(document.body, { attributes: true, childList: true, subtree: true, characterData: true });
          document.activeElement?.blur();
          const recs = mo.takeRecords();
          mo.disconnect();
          const els = new Set(recs.map((r) => (r.target.nodeType === 1 ? r.target : r.target.parentElement)).filter((e) => e && e !== document.body && e !== document.documentElement));
          return [...els].map((e) => e.getBoundingClientRect()).filter((q) => q.width && q.height).map((q) => {
            const x = Math.max(0, Math.floor(q.left)), y = Math.max(0, Math.floor(q.top));
            const w = Math.min(innerWidth, Math.ceil(q.right)) - x, h = Math.min(innerHeight, Math.ceil(q.bottom)) - y;
            return w > 0 && h > 0 ? { x: x + scrollX, y: y + scrollY, width: w, height: h } : null;
          }).filter(Boolean);
        });
        const u = await capture(vp);
        await page.evaluate(() => { window.__wrkrBlurred?.focus({ preventScroll: true }); window.__wrkrBlurred = null; });
        const f2 = await capture(vp);
        const differs = (box, stable) => {
          if (!box || f1.length !== u.length || f1.length !== f2.length) return !!box;
          for (let y = box.y - vp.y; y < box.y - vp.y + box.height; y++) {
            for (let x = box.x - vp.x; x < box.x - vp.x + box.width; x++) {
              const k = (y * vp.width + x) * 4;
              if (stable && (f1[k] !== f2[k] || f1[k + 1] !== f2[k + 1] || f1[k + 2] !== f2[k + 2])) continue;
              if (f1[k] !== u[k] || f1[k + 1] !== u[k + 1] || f1[k + 2] !== u[k + 2]) return true;
            }
          }
          return false;
        };
        visible = differs(st.box, false) || differs(st.ancestors, true) || changedBoxes.some((b) => differs(b, true));
      }
    } catch { continue; }
    // Blurring and refocusing may have moved focus elsewhere (focus handlers).
    if ((await active()) !== id) await page.evaluate(([MARK, id]) => document.querySelector(`[${MARK}="${id}"]`)?.focus({ preventScroll: true }), [MARK, id]);
    await resync();
    prof.shots += Date.now() - ts;
    if (!visible) await report(page, id, { rule: 'wrkr/focus-not-visible', kind: 'fail', sc: ['2.4.7'], measure: { what: 'pixels that change with the focus', is: 0, needs: 'any' } });
    // Measured: focus changes how the element is painted (answers IBM's style_focus_visible review).
    else await pass();
  }

  // What Tab should have come to and did not: a radio button that is not the one of its group Tab stops at is come to by the arrows.
  const cut = overBudget(), missed = await page.evaluate(([MARK, order]) => [...document.querySelectorAll(`[${MARK}]`)].filter((e) => {
    if (order.includes(e.getAttribute(MARK)) || e.tabIndex < 0 || e.matches(':disabled') || e.closest('[inert]') || !e.getClientRects().length || getComputedStyle(e).visibility === 'hidden') return false;
    return !(e.type === 'radio' && e.name && [...document.querySelectorAll('input[type=radio]')].some((o) => o !== e && o.name === e.name && o.form === e.form && order.includes(o.getAttribute(MARK))));
  }).length, [MARK, order]).catch(() => 0);
  for (const _ of order) count.tried();
  count.left(`${missed} controls`, cut ? 'when the time for it was over' : 'that Tab never came to', missed);

  styleStep = false;
  // Backwards from the end of the page: elements scroll in from the top,
  // which is where fixed headers hide them.
  await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo({ left: 0, top: document.documentElement.scrollHeight, behavior: 'instant' }); });
  await resync();
  let last = null;
  frameSteps = 0;
  for (let i = 0; i < order.length * 2 + 5 && !overBudget(); i++) {
    let now = await press('Shift+Tab');
    if (now !== null && now === last) {
      if (st.tag === 'IFRAME' && ++frameSteps <= candidates.length + 5) continue;
      frameSteps = 0;
      if (!(await escape(now, true))) break;
      now = await resync();
    }
    if (now === null) break;
    noteObscured(st);
    if (st.cover) covers.set(st.id, [...covers.get(st.id) ?? [], st.cover]);
    if (now === order[0]) break;
    last = now;
  }
  // (Of a walk that was cut short nobody knows what the rest would have been; one that Tab ended itself is the page's.)
  await count.done({ bind: cut });
  // Whether something lies on a focused control IBM asks a person. Stood on in both directions and seen each time: answered. (Covered: wrkr/focus-obscured says so.)
  if (pixels) await page.evaluate(([MARK, ids]) => { for (const id of ids) document.querySelector(`[${MARK}="${id}"]`)?.setAttribute('data-wrkr-focus-stood', ''); }, [MARK, [...covers].filter(([, l]) => l.length > 1 && !l.includes('offscreen')).map(([id]) => id)]).catch(() => {});
  if (cdp) await cdp.detach().catch(() => {});
  if (process.env.WRKR_DEBUG) console.log('keyboard profile', JSON.stringify(prof), 'candidates', candidates.length, 'order', order.length);
  for (const [cause, g] of obscured) {
    await page.evaluate(([MARK, ids, f]) => {
      const els = ids.map((id) => document.querySelector(`[${MARK}="${id}"]`)).filter(Boolean);
      if (els.length) window.__wrkr.findings.push({ ...f, el: els[0], instances: els.slice(1) });
    }, [MARK, g.ids, { rule: 'wrkr/focus-obscured', kind: 'fail', sc: ['2.4.11'], detail: `${g.ids.length} focused control(s) entirely hidden behind ${g.tag} (${cause})` }]);
  }
  return order;
}

// WCAG 1.4.10: at 320 CSS px wide, content must not need horizontal scrolling.
// Report the outermost elements that overflow while their parent fits.
async function reflowCheck(page) {
  const original = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    // Content that legitimately needs two dimensions is an exception: review, don't fail.
    const TWO_D = 'table, pre, code, img, video, canvas, svg, map, iframe, [role=grid], [role=application]';
    // Regions that make the user scroll sideways to read them, even when the
    // page itself doesn't (a box with overflow-x: auto/scroll around wide text).
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (!['auto', 'scroll'].includes(cs.overflowX) || el.scrollWidth <= el.clientWidth + 1 || !el.checkVisibility?.()) continue;
      if (!el.innerText?.trim()) continue;
      const twoD = el.matches(TWO_D) || el.querySelector(TWO_D) || el.closest(TWO_D);
      window.__wrkr.findings.push({ rule: 'wrkr/reflow-region-scrolls-sideways', kind: twoD ? 'review' : 'fail', sc: ['1.4.10'], el });
    }
    // The page scrolls sideways (1.4.10): report the outermost elements whose
    // content (text, images, media, controls) lies beyond the viewport and is
    // what widens the page. Not counted (CHECKER_ISSUES.md #9): content inside
    // an ancestor that clips or scrolls horizontally (a carousel scrolls in
    // its own region, clipped content doesn't widen the page), and boxes that
    // overflow with nothing in the overflowing part (no content is reached by
    // scrolling).
    if (document.documentElement.scrollWidth <= vw + 1) return;
    const clipCache = new Map();
    const clipsX = (e) => {
      if (!clipCache.has(e)) clipCache.set(e, e !== document.body && e !== document.documentElement && getComputedStyle(e).overflowX !== 'visible');
      return clipCache.get(e);
    };
    const contentBeyond = (el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      const range = document.createRange();
      for (let n = el; n; n = walker.nextNode()) {
        if (n.nodeType === 1) {
          if (n !== el && clipsX(n)) continue; // its content is contained (the walker still visits it; checked below)
          if (!n.matches('img, svg, video, canvas, iframe, object, embed, input, button, select, textarea, picture')) continue;
          if (!n.checkVisibility()) continue;
          const q = n.getBoundingClientRect();
          if (q.width && q.right > vw + 1 && !hasClip(n, el)) return true;
        } else if (n.textContent.trim() && n.parentElement?.checkVisibility()) {
          range.selectNodeContents(n);
          for (const q of range.getClientRects()) if (q.width && q.right > vw + 1 && !hasClip(n.parentElement, el)) return true;
        }
      }
      return false;
    };
    // A horizontally clipping or scrolling element between node and root (inclusive of node's ancestors below root).
    const hasClip = (node, root) => { for (let a = node; a && a !== root; a = a.parentElement) if (clipsX(a)) return true; return false; };
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.right <= vw + 1) continue;
      const pr = el.parentElement.getBoundingClientRect();
      if (pr.right > vw + 1 && el.parentElement !== document.body) continue;
      if (getComputedStyle(el).position === 'fixed') continue;
      if (hasClip(el.parentElement, document.body) || clipsX(el)) continue;
      if (!contentBeyond(el)) continue;
      const twoD = el.matches(TWO_D) || el.closest(TWO_D);
      window.__wrkr.findings.push({ rule: 'wrkr/reflow-horizontal-scroll', kind: twoD ? 'review' : 'fail', sc: ['1.4.10'], el });
    }
  });
  await page.setViewportSize(original);
}

export async function check(page, opts = {}) {
  // A page can load a new document by itself while it is being checked (a
  // reload or redirect from its own scripts; costco.com does it twice in its
  // first 15 s in replay). Every mark and finding is then gone: start over on
  // the new document, once, and record it.
  // A new document stops the running check at once (its loops see the
  // deadline passed) instead of letting it run on against a page without marks.
  const reloaded = { at: 0 };
  const onLoad = () => { reloaded.at = Date.now(); deadline.at = 0; for (const l of reloaded.lanes ?? []) l.at = 0; };
  page.on('domcontentloaded', onLoad);
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      reloaded.at = 0;
      await checkOnce(page, { ...opts, reloaded });
      const alive = !reloaded.at && await page.evaluate(() => !!window.__wrkr).catch(() => false);
      if (alive) {
        if (attempt > 1) await page.evaluate(() => window.__wrkr.checkErrors.push({ check: 'page', error: 'the page loaded a new document during the check; checked again' })).catch(() => {});
        return;
      }
      await page.waitForLoadState('load').catch(() => {});
    }
  } finally {
    page.off('domcontentloaded', onLoad);
  }
}

async function checkOnce(page, { only = null, reloaded = { at: 0 }, bestPractice = false, seconds = CHECK_SECONDS } = {}) {
  await page.evaluate((seconds) => {
    window.__wrkr = { findings: [], checkErrors: [], timings: [], seconds };
    // Each finding remembers where its element was when it was made
    // (CHECKER_ISSUES.md #13): checks that act on the page can re-render
    // elements, which would leave the report pointing at a detached copy.
    const path = (e) => { const p = []; for (let x = e; x && x.parentElement; x = x.parentElement) p.unshift(`${x.tagName.toLowerCase()}:nth-child(${[...x.parentElement.children].indexOf(x) + 1})`); return p.length ? `html > ${p.slice(0).join(' > ')}` : 'html'; };
    const list = window.__wrkr.findings;
    list.push = function (...fs) {
      for (const f of fs) if (f?.el?.isConnected) Object.defineProperty(f, 'at', { value: { path: path(f.el), tag: f.el.tagName }, enumerable: false });
      return Array.prototype.push.apply(this, fs);
    };
  }, seconds);
  // Each check is isolated: one failing check is recorded and the others still
  // report. (A crash in one check used to drop every finding on the page.)
  const original = page.viewportSize();
  const steps = [
    ['idle-tracker', () => installIdleTracker(page)],
    // (And which controls the page has: what a copy of it has to have before anything is tried there, render-checks.js openProbe.)
    ['listeners', async () => { await markListeners(page); const like = await outline(page); await page.evaluate((l) => { window.__wrkr.like = l; }, like); }],
    ['ax-roles', () => markAxRoles(page)],
    ['axe', () => runAxe(page, { bestPractice })],
    ['ibm', () => runIbm(page)],
    // Watches, from here to the end, for text a timer takes away after a user action shows it.
    ['transient-watch', () => watchTransient(page)],
    ['pointer', () => pointerOnlyControls(page)],
    ['key-shortcuts', () => characterKeyShortcuts(page)],
    ['motion', () => motionActuation(page)],
    ['pointer-cancel', () => pointerCancellation(page)],
    ['gestures', () => pointerGestures(page)],
    ['paste', () => pasteBlocked(page)],
    ['redundant-entry', () => redundantEntry(page)],
    ['commitments', () => commitmentForms(page)],
    ['keyboard', () => keyboardChecks(page)],
    // Fixed headers and footers hide focus mostly on small screens: repeat the
    // traversal at a phone viewport (obscured + traps only).
    ['keyboard-phone', async () => {
      await page.setViewportSize({ width: 375, height: 667 });
      try { await keyboardChecks(page, { pixels: false }); } finally { await page.setViewportSize(original); }
    }],
    ['reflow', () => reflowCheck(page)],
    ['dom', () => page.evaluate(domChecks)],
    ['same-name-links', () => sameNameLinks(page)],
    ['autoplay', () => autoplayAudio(page)],
    ['contrast-pixels', () => contrastOnPixels(page)],
    ['images-of-text', () => imagesOfText(page)],
    ['field-boundary', () => fieldBoundary(page)],
    ['text-spacing', () => textSpacing(page)],
    ['text-resize', () => textResize(page)],
    ['hover', () => hoverContent(page)],
    ['link-hover-cue', () => linkHoverCue(page)],
    ['language', () => languageOfParts(page)],
    ['layers', () => layerFocus(page)],
    ['select-context', () => selectChangesContext(page)],
    // Space on a role=button is an APG convention, not a WCAG requirement when
    // Enter works (2.1.1 is met): best practice only (--best-practice).
    ...(bestPractice ? [['button-space', () => buttonSpace(page)]] : []),
    ['animated-gifs', () => animatedGifs(page)],
    ['flashes', () => flashes(page)],
    ['transient', () => transientContent(page)],
    ['image-text', () => imageText(page)],
  ];
  // `only`: run a subset of checks (development and profiling); the set-up
  // steps always run.
  const SETUP = ['idle-tracker', 'listeners', 'ax-roles'];
  const wanted = steps.filter(([n]) => !only || SETUP.includes(n) || only.includes(n));
  const runStep = async ([name, run], { mainPage }) => {
    if (reloaded.at) return;
    let timer;
    const t0 = Date.now();
    deadline.at = Date.now() + seconds * 1000;
    if (reloaded.at) deadline.at = 0;
    // (A check ends at its deadline by itself and says what it did not get to; one that hangs in an operation is stopped after that.)
    const running = run();
    try {
      await Promise.race([running, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`check exceeded ${seconds}s budget`)), seconds * 1000 + OP_BUDGET_MS); })]);
    } catch (e) {
      // Stop the check before the next one starts: its loops end at the
      // deadline, and its clean-up (e.g. restoring the viewport) runs. v0.6
      // let an over-budget check run on while the next check reset the
      // shared deadline, so a phone-size traversal could keep the page at
      // 375 px under later checks. Waiting is bounded by one operation budget.
      deadline.at = 0;
      await Promise.race([running.catch(() => {}), new Promise((r) => setTimeout(r, OP_BUDGET_MS))]);
      await page.evaluate(([name, msg]) => window.__wrkr?.checkErrors.push({ check: name, error: msg }), [name, String(e.message ?? e).slice(0, 300)]).catch(() => {});
    } finally {
      clearTimeout(timer);
      const vp = page.viewportSize();
      if (mainPage && original && vp && (vp.width !== original.width || vp.height !== original.height)) await page.setViewportSize(original).catch(() => {});
      if (process.env.WRKR_DEBUG) console.log(`  check ${name} ${Date.now() - t0} ms`);
      // Run time per check (RUNTIME.md profile).
      await page.evaluate(([name, ms]) => window.__wrkr?.timings.push({ check: name, ms }), [name, Date.now() - t0]).catch(() => {});
    }
  };
  // Two lanes after set-up and axe: checks that act on a probe copy of the
  // page (pointer, layers, select-context) run alongside the checks on the
  // page itself; each lane runs its checks in order with its own deadline.
  // The target-size check (dom) uses what the pointer check observed, so it
  // waits for it. A probe never touches the checked page's viewport, focus,
  // pointer or DOM; it only adds findings.
  const PROBE = ['pointer', 'layers', 'select-context', 'key-shortcuts', 'motion', 'pointer-cancel', 'gestures'];
  const first = wanted.filter(([n]) => SETUP.includes(n) || n === 'axe' || n === 'ibm' || n === 'transient-watch');
  const probeLane = wanted.filter(([n]) => PROBE.includes(n));
  const pageLane = wanted.filter(([n]) => !PROBE.includes(n) && !first.some(([m]) => m === n));
  for (const s of first) await runStep(s, { mainPage: true });
  const laneB = { at: Infinity }, laneA = { at: Infinity };
  reloaded.lanes = [laneA, laneB];
  let pointerDone;
  const pointerSettled = new Promise((r) => { pointerDone = r; });
  if (!probeLane.some(([n]) => n === 'pointer')) pointerDone();
  await Promise.all([
    lanes.run(laneB, async () => {
      for (const s of probeLane) { await runStep(s, { mainPage: false }); if (s[0] === 'pointer') pointerDone(); }
      pointerDone();
    }),
    lanes.run(laneA, async () => {
      for (const s of pageLane) {
        if (s[0] === 'dom') await pointerSettled;
        await runStep(s, { mainPage: true });
      }
    }),
  ]);
  // Elements detached since their finding was made: the element now at the
  // same place, if it is the same kind of element.
  await page.evaluate(() => {
    for (const f of window.__wrkr?.findings ?? []) {
      if (!f.el || f.el.isConnected || !f.at) continue;
      let now = null;
      try { now = document.querySelector(f.at.path.replace(/^html > /, ':root > ')); } catch {}
      if (now?.tagName === f.at.tag) f.el = now;
    }
  }).catch(() => {});
  // Reviews another check answered by measurement: axe's colour-contrast
  // "incomplete" (it cannot read text over a background image, or of one character) on an element
  // whose text the pixel check measured, as enough or as a failure of its own (data-wrkr-px-said).
  await page.evaluate(() => {
    const list = window.__wrkr?.findings ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const f = list[i];
      if (f.rule === 'axe/color-contrast' && f.kind === 'review' && f.el?.hasAttribute?.('data-wrkr-px-said')) list.splice(i, 1);
      // IBM asks a person to confirm a focus indicator the focus check measured, by style or on pixels.
      else if (f.rule === 'ibm/style_focus_visible' && f.kind === 'review' && f.el?.hasAttribute?.('data-wrkr-focus-pass')) list.splice(i, 1);
      // And whether anything lies on a control while it has the focus: it was stood on, from both sides.
      else if (f.rule === 'ibm/element_tabbable_unobscured' && f.kind === 'review' && f.el?.hasAttribute?.('data-wrkr-focus-stood')) list.splice(i, 1);
    }
  }).catch(() => {});
  const allowed = Object.entries(POLICY.rules).filter(([, e]) => e.fail).map(([r]) => r);
  await page.evaluate((allowed) => {
    const ok = new Set(allowed);
    for (const f of window.__wrkr?.findings ?? []) {
      f.claim = f.kind;
      if (f.kind === 'fail' && !ok.has(f.rule)) f.kind = 'review';
    }
    // A control nobody can tab to is one fault, whoever tells it, and is told once (IBM's: that one is walked to and repaired, fix/keys.js), unless ours says more: a fault where IBM asks.
    const list = window.__wrkr?.findings ?? [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].rule === 'wrkr/role-not-focusable' && list.some((x) => x.rule === 'ibm/widget_tabbable_exists' && x.el === list[i].el && (x.kind === 'fail' || list[i].kind !== 'fail'))) list.splice(i, 1);
  }, allowed).catch(() => { reloaded.at ||= Date.now(); }); // a navigation destroyed the context: check() starts over
  // Review findings a judge can answer (engine/decide/judge.js), when WRKR_JUDGE names one.
  if (process.env.WRKR_JUDGE && process.env.WRKR_JUDGE !== 'off') await judgeFindings(page).catch(() => {});
}

// Benchmark adapter.
export const tool = {
  version: () => VERSION,
  async run(page, options) {
    await check(page, options);
    return page.evaluate(() => window.__wrkrScore(window.__wrkr.findings));
  },
};
