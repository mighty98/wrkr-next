// WCAG 2.2.1 Timing Adjustable: content that appears and is then removed or
// hidden by a timer, with no user input in between.
//
// The observer (observe.js) records, from page start, when each text-bearing
// element became visible, when it stopped being visible, whether the change
// ran inside a timer / animation-frame callback, and every trusted input
// event. A candidate: hidden inside a timer callback, no input between shown
// and hidden. Measured: the time it was on screen.
//
// Content shown before the load event and hidden by a timer is not counted:
// that is markup rendered while the page initialises, then hidden by its own
// script (seen on real sites: menus and consent dialogs for 180-215 ms).
//
// Replaced (something else became visible in the same callback): content
// that updates by itself (a carousel, a ticker) is 2.2.2's subject, so it is
// reported as review under 2.2.2, not as a 2.2.1 time limit.
// A control to stop or extend: a focusable control inside the content, or an
// element whose aria-controls names it or an ancestor. If one exists, or the
// element is gone so it can't be checked, the finding is review (whether the
// control turns off/adjusts/extends the limit is judgement); else the claim
// is fail (WCAG 2.2.1: none of turn off / adjust / extend is offered).

// Run-time budget: how long a page is watched with no input (cost bound).
export const WATCH_MS = 10000;

// In-page, at the end of a run: timer-hidden content with no input between.
export const TIMING_FN = `(() => {
  const F = window.__flows;
  if (!F) return [];
  F.flush();
  const out = [];
  for (const h of F.hidden) {
    if (h.ctx !== 'timer') continue;
    // Shown while the page was still loading: an initialisation artefact
    // (markup rendered, then hidden by its script), not content given to the user.
    if (F.loadAt === undefined || h.since < F.loadAt) continue;
    // Visually hidden text (screen-reader messages in 1 px boxes) is not on screen.
    if (!h.onScreen) continue;
    const inputs = F.inputs.filter((i) => i.t > h.since && i.t <= h.t);
    if (inputs.length) continue;
    const replaced = F.shown.some((s) => s.t === h.t);
    let el = null;
    try { el = h.path && h.how !== 'removed' ? document.querySelector(h.path) : null; } catch {}
    let control = null;
    if (el) {
      const inside = el.querySelector('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"]), [role=button]');
      if (inside) control = F.pathOf(inside);
      for (let a = el; a && a !== document.body && !control; a = a.parentElement) {
        const c = a.id && document.querySelector('[aria-controls~="' + CSS.escape(a.id) + '"]');
        if (c) control = F.pathOf(c);
      }
    }
    out.push({ text: h.text, path: h.path, how: h.how, shownAt: Math.round(h.since), hiddenAt: Math.round(h.t), onScreenMs: Math.round(h.t - h.since), replaced, control, checked: !!el });
  }
  return out;
})()`;

/** Findings from timing records (deduplicated by element and text). */
export function timingFindings(records, where) {
  const seen = new Map();
  for (const r of records) {
    const k = `${r.path}|${r.text}`;
    if (!seen.has(k)) seen.set(k, { ...r, runs: [] });
    seen.get(k).runs.push({ run: r.run, onScreenMs: r.onScreenMs });
  }
  const out = [];
  for (const r of seen.values()) {
    if (r.replaced) {
      out.push({ rule: 'flows/content-replaced-by-timer', sc: ['2.2.2'], claim: 'review', element: r.path, where,
        message: `"${r.text}" was replaced by other content after ${r.onScreenMs} ms on screen, by a timer, with no user input: content that updates by itself needs a way to pause, stop or hide it.`, evidence: r });
      continue;
    }
    const claim = r.control || !r.checked ? 'review' : 'fail';
    out.push({ rule: 'flows/content-disappears', sc: ['2.2.1'], claim, element: r.path, where,
      message: `"${r.text}" was on screen for ${r.onScreenMs} ms and was then ${r.how === 'removed' ? 'removed' : 'hidden'} by a timer, with no user input in between. ${r.control ? `A control (${r.control}) may turn off or extend this: review.` : r.checked ? 'No control inside or controlling it.' : 'The element is gone, so controls could not be checked: review.'}`,
      evidence: r });
  }
  return out;
}
