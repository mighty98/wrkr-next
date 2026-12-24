// Structured screen-reader transcript of one page: the passes a blind user
// makes to survey it. Works with any session that has the orca.js / nvda.js
// interface (open, press, eval, transcript).
//
//   headings   H from the top until Orca wraps or says there are no more
//   links      K likewise
//   landmarks  M (Orca's landmark key; NVDA's is D)
//   forms      F (next form field)
//   buttons    B
//   tab        Tab from the top until focus cycles
//   sayAll     read from the top to the end
//
// Each step: { command, speech: [{t, text}], text, where: {caret, focus} }.
import { readText } from './speech.js';

const CAP = 80; // steps per pass; a page with more is sampled, and the pass says so

const NAV = {
  headings: 'nextHeading',
  links: 'nextLink',
  landmarks: 'nextLandmark',
  forms: 'nextFormField',
  buttons: 'nextButton',
};

// Orca's spoken end-of-pass messages (en): "Wrapping to top.", "No more headings."
const WRAP = /\bwrapping to (top|bottom)\b/i;
const NONE = /\bno more \w+/i;

const strip = (s) => ({ command: s.command, text: readText(s.speech), speech: s.speech, where: s.where, ms: s.ms });
const key = (w) => (w?.caret?.path ?? '') + '|' + (w?.focus?.path ?? '');

// Start every pass in browse mode with nothing focused: if a page autofocuses
// a text field Orca is in focus mode, and structural keys (h, k, ...) would be
// typed into the field instead of moving the caret.
// Orca stays in focus mode after the field loses focus, so the last mode it
// announced decides: Orca+A toggles back to browse mode.
async function reset(sr) {
  await sr.press('escape');
  await sr.eval('(document.activeElement && document.activeElement !== document.body && document.activeElement.blur(), true)');
  for (let i = 0; i < 2 && sr.mode === 'focus'; i++) await sr.press('toggleBrowseMode');
}

async function toTop(sr) {
  await reset(sr);
  await sr.press('top');
}

// A navigation pass starts at the top (Ctrl+Home, recorded as the pass's
// first step, so a match the caret already sits on counts) and presses the
// key until Orca wraps, says there are no more, or repeats itself. (Starting
// from the bottom does not work everywhere: on rw-vue Orca answers H pressed
// in the footer with "No more headings." although H from the top finds the h1.)
async function navPass(sr, command) {
  await reset(sr);
  const top = strip(await sr.press('top'));
  const steps = [{ ...top, start: true }];
  const seen = new Set();
  let end = 'cap';
  for (let i = 0; i < CAP; i++) {
    const s = strip(await sr.press(command));
    const text = s.text;
    if (NONE.test(text)) { end = steps.length > 1 ? 'wrap' : 'none'; steps.push({ ...s, end: true }); break; }
    if (WRAP.test(text)) { end = 'wrap'; steps.push({ ...s, end: true }); break; }
    const k = key(s.where) + '|' + text;
    if (seen.has(k)) { end = 'repeat'; steps.push({ ...s, end: true }); break; }
    seen.add(k);
    steps.push(s);
    // Landing in a text field can switch Orca to focus mode; the next letter
    // key would then be typed into the field. Switch back first.
    for (let j = 0; j < 2 && sr.mode === 'focus'; j++) await sr.press('toggleBrowseMode');
  }
  return { command, end, steps };
}

async function tabPass(sr) {
  await toTop(sr);
  const steps = [];
  const seen = new Set();
  let end = 'cap';
  for (let i = 0; i < CAP; i++) {
    const s = strip(await sr.press('tab'));
    const f = s.where?.focus?.path ?? null;
    if (f && seen.has(f)) { end = 'cycle'; steps.push({ ...s, end: true }); break; }
    if (!f && steps.length) { end = 'left-page'; steps.push({ ...s, end: true }); break; }
    if (f) seen.add(f);
    steps.push(s);
  }
  return { command: 'tab', end, steps };
}

async function sayAllPass(sr) {
  await toTop(sr);
  const s = strip(await sr.press('sayAll'));
  await sr.press('escape'); // stop speech if the cap was hit
  return { command: 'sayAll', end: 'quiet', steps: [s] };
}

export const PASSES = ['headings', 'landmarks', 'links', 'forms', 'buttons', 'tab', 'sayAll'];

/** Open `url` and run the passes; returns the structured transcript. */
export async function transcribe(sr, url, { passes = PASSES } = {}) {
  const t0 = Date.now();
  const open = await sr.open(url);
  const out = { url, screenReader: sr.transcript().screenReader, opened: { text: readText(open.speech), speech: open.speech }, passes: {} };
  for (const p of passes) {
    const t = Date.now();
    if (p === 'tab') out.passes.tab = await tabPass(sr);
    else if (p === 'sayAll') out.passes.sayAll = await sayAllPass(sr);
    else out.passes[p] = await navPass(sr, NAV[p]);
    out.passes[p].ms = Date.now() - t;
  }
  out.ms = Date.now() - t0;
  return out;
}
