// Activation probes: move to a control, activate it the way a keyboard user
// does (Space or Enter), and record what the screen reader said next next to
// what changed in the DOM. Used for "state change not announced" and
// "dialog opened without being announced".
import { readText } from './speech.js';

// Roles whose activation toggles a state ARIA defines for them.
const STATEFUL = new Set(['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'treeitem']);
const SPACE_ROLES = new Set(['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio', 'option']);

// DOM snapshot around one element: its ARIA/native states, whether content it
// controls is rendered, open dialogs, and the URL.
const SNAPSHOT = (path) => `(() => {
  const el = document.querySelector(${JSON.stringify(path)});
  if (!el) return null;
  const shown = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const dialogs = [...document.querySelectorAll('[role=dialog],[role=alertdialog],dialog')]
    .filter(shown).map((d) => ({
      role: d.localName === 'dialog' ? 'dialog' : d.getAttribute('role'),
      name: (d.getAttribute('aria-label') || (d.getAttribute('aria-labelledby') || '').split(/\\s+/)
        .map((id) => document.getElementById(id)?.textContent || '').join(' ')).trim(),
      contains: d.contains(document.activeElement),
    }));
  const controls = (el.getAttribute('aria-controls') || '').split(/\\s+/).filter(Boolean)
    .map((id) => document.getElementById(id)).filter(Boolean);
  const next = el.nextElementSibling;
  return {
    url: location.href,
    attrs: Object.fromEntries(['aria-expanded', 'aria-checked', 'aria-pressed', 'aria-selected', 'class']
      .map((a) => [a, el.getAttribute(a)])),
    checked: 'checked' in el ? el.checked : null,
    controlled: controls.map(shown),
    nextShown: next ? shown(next) : null,
    nextText: next ? (next.innerText || '').length : 0,
    focusInside: el.contains(document.activeElement) || el === document.activeElement,
    connected: el.isConnected,
    dialogs,
  };
})()`;

/** Candidate controls from facts: stateful roles, ARIA state holders, buttons. */
export function candidates(facts, limit = 12) {
  const c = facts.filter((n) => n.focusable && n.visible && (
    STATEFUL.has(n.role) || n.expanded !== undefined || n.pressed !== undefined ||
    n.role === 'button' || n.role === 'togglebutton' || n.role === 'combobox'));
  // Stateful first: they are what the state check is about.
  c.sort((a, b) => (STATEFUL.has(b.role) || b.expanded !== undefined) - (STATEFUL.has(a.role) || a.expanded !== undefined));
  return c.slice(0, limit);
}

/** Probe one control; returns { node, key, before, after, speech, text }. */
export async function probe(sr, node, { reopen }) {
  const path = node.path;
  // Move to the control. Focus is set from the page so the probe needs no
  // knowledge of the tab order; Orca follows the focus event like any other.
  await sr.listen({ min: 0, quiet: 1200, max: 8000 }); // let Orca finish reading the page
  await sr.eval(`(document.querySelector(${JSON.stringify(path)})?.focus(), true)`);
  await sr.listen({ first: true, min: 300, quiet: 700, max: 5000 }); // Orca announces the focused control
  const before = await sr.eval(SNAPSHOT(path));
  if (!before) return null;
  const key = SPACE_ROLES.has(node.role) ? 'space' : 'activate';
  const step = await sr.press(key);
  // Dialogs and live updates are announced from accessibility events that can
  // trail the key press; listen a little longer before judging.
  step.speech.push(...await sr.listen({ min: 0, quiet: 800, max: 3000 }));
  let after = await sr.eval(SNAPSHOT(path)).catch(() => null);
  // Under load Orca can take seconds to present a state change or a dialog.
  // If the DOM changed and Orca has not said anything about it yet, give it
  // up to 6 s more before the probe is judged.
  const changed = after && (JSON.stringify(after.attrs) !== JSON.stringify(before.attrs) || after.dialogs.length !== before.dialogs.length || !after.connected);
  if (changed && !/\b(expanded|collapsed|checked|pressed|selected|dialog|on|off)\b/i.test(step.speech.map((u) => u.text).join(' '))) {
    step.speech.push(...await sr.listen({ first: true, min: 0, quiet: 800, max: 6000 }));
    after = await sr.eval(SNAPSHOT(path)).catch(() => after);
  }
  const url = await sr.eval('location.href').catch(() => null);
  const result = { node, key, before, after, speech: step.speech, text: readText(step.speech), where: step.where };
  // Put the page back for the next probe.
  if (url !== before.url || (after && after.dialogs.length > before.dialogs.length)) {
    await sr.press('escape');
    const still = await sr.eval(SNAPSHOT(path)).catch(() => null);
    if (url !== before.url || !still || still.dialogs.length > before.dialogs.length) await reopen();
  } else if (after && JSON.stringify(after.attrs) !== JSON.stringify(before.attrs)) {
    // Toggle back so later probes see the page as loaded.
    await sr.press(key);
  }
  return result;
}
