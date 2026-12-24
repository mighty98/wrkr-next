// Form flows: valid and invalid values from input types and constraints, and
// how a form presents errors after a failed submission.
//
// Values. Valid values come from the field's type (HTML's value syntaxes) and
// its constraints (min/max/step/minlength/maxlength); a value is the simplest
// one the type accepts. Choosing a value from a field's label would be
// judgement (keywords), so it is never done. Invalid values are values the
// browser's constraint validation rejects: each is typed, then the field's
// ValidityState must report the expected flag, else the scenario is dropped.
//
// Error presentation (after submitting a scenario):
//   fields in error   aria-invalid became true, or the browser's validation
//                     blocked the submission on it, or its rendering changed
//   in text           new text appeared (not on screen before), or the
//                     browser's validation message
//   associated        the text is the field's description (aria-describedby,
//                     aria-errormessage), inside its label, or the browser's
//                     message for it
//   colour only       every property that changed on the field (and its
//                     labels) is a colour property, and no text or image is
//                     associated with it; measured on screenshots too: the
//                     field before and after, in colour and in grayscale
//   focus             where focus went: a field in error, the new text, or
//                     unchanged
//   live              the new text is inside a live region (aria-live,
//                     role alert/status/log), or focus moved into it or to a
//                     field it describes
import { PNG } from 'pngjs';
import { pointer } from './discover.js';
import { observed } from './page.js';

/** The value a persona types into a field: { value, policy }. undefined = leave the field as it is. */
export function valueFor(f) {
  const n = (x) => (x === null || x === '' || x === undefined ? null : Number(x));
  const fit = (s) => {
    let v = s;
    if (f.minlength && v.length < f.minlength) v = v.padEnd(f.minlength, 'x');
    if (f.maxlength !== null && f.maxlength >= 0 && v.length > f.maxlength) v = v.slice(0, f.maxlength);
    return v;
  };
  switch (f.type) {
    case 'email': return { value: fit('user@example.com'), policy: 'type email: a valid e-mail address' };
    case 'url': return { value: fit('https://example.com/'), policy: 'type url: an absolute URL' };
    case 'tel': return { value: fit('0123456789'), policy: 'type tel: digits (tel has no syntax constraint)' };
    case 'password': return { value: fit('Passw0rd-1'), policy: 'type password: letters, digits and a symbol' };
    case 'number': case 'range': {
      const min = n(f.min), max = n(f.max);
      const v = min ?? (max !== null && max < 1 ? max : 1);
      return { value: String(v), policy: 'number: min, else 1 (within max)' };
    }
    case 'checkbox': return { value: f.required ? true : undefined, policy: 'checkbox: checked only when required' };
    case 'radio': return { value: f.required ? true : undefined, policy: 'radio: the first of a required group' };
    case 'select': {
      const opt = (f.options ?? []).find((o) => o.value && !o.disabled);
      return { value: opt?.value, policy: 'select: the first option with a value' };
    }
    case 'date': case 'time': case 'datetime-local': case 'month': case 'week': case 'color': case 'file':
      return { value: undefined, policy: `type ${f.type}: not filled (needs its widget; not modelled)` };
    default: return { value: fit('Test'), policy: f.pattern ? 'text with a pattern: "Test" (generating a matching value is not modelled)' : 'text: "Test"' };
  }
}

/** Fill a form the pointer way: click each field, select all, type the value (true: click it). */
export async function fillBaseline(page, form, values) {
  for (const f of form.fields) {
    const v = values[f.path];
    if (v === undefined || v === true) { if (v === true) await pointer(page, 'click', f.path); continue; }
    if (f.tag === 'select') { await page.selectOption(f.path, v).catch(() => {}); continue; }
    await pointer(page, 'click', f.path);
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await page.keyboard.type(String(v));
  }
}

/** Candidate invalid values for a field, with the ValidityState flag each must raise. */
export function invalidCandidates(f) {
  const n = (x) => (x === null || x === '' || x === undefined ? null : Number(x));
  const out = [];
  if (f.type === 'email') out.push({ value: 'user', flag: 'typeMismatch' });
  if (f.type === 'url') out.push({ value: 'example', flag: 'typeMismatch' });
  if (f.minlength > 1 && !['checkbox', 'radio', 'select'].includes(f.type)) out.push({ value: 'x'.repeat(f.minlength - 1), flag: 'tooShort' });
  if (f.pattern) for (const v of ['x', '1', '-']) out.push({ value: v, flag: 'patternMismatch' });
  if (f.type === 'number') {
    if (n(f.min) !== null) out.push({ value: String(n(f.min) - 1), flag: 'rangeUnderflow' });
    if (n(f.max) !== null) out.push({ value: String(n(f.max) + 1), flag: 'rangeOverflow' });
  }
  return out;
}

/** Scenarios for a form: submit empty, then one type-invalid field at a time (others valid). */
export function scenarios(form) {
  const valid = Object.fromEntries(form.fields.map((f) => [f.path, valueFor(f).value]));
  const out = [{ id: 'empty', values: Object.fromEntries(form.fields.map((f) => [f.path, undefined])), invalid: null }];
  for (const f of form.fields) {
    for (const c of invalidCandidates(f)) out.push({ id: `invalid ${c.flag} "${c.value}" ${f.path}`, values: { ...valid, [f.path]: c.value }, invalid: { path: f.path, ...c } });
  }
  return out;
}

const COLOUR_PROPS = ['color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'outline-color', 'text-decoration-color', 'caret-color', 'fill', 'stroke', 'box-shadow', 'background-image'];
const SHAPE_PROPS = ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style', 'outline-style', 'outline-width', 'font-weight', 'font-style', 'text-decoration-line', 'display', 'visibility', 'width', 'height'];

// In-page: the state of each field (what a later comparison needs).
// Focus styles are not error styles: states are read with nothing focused
// (focus is put back afterwards).
const FIELD_STATE = ([paths, PROPS]) => {
  const active = document.activeElement;
  if (active && active !== document.body) active.blur();
  const out = paths.map((p) => {
  let el = null;
  try { el = document.querySelector(p); } catch {}
  if (!el) return { path: p, missing: true };
  const style = (e) => { const cs = getComputedStyle(e); return Object.fromEntries(PROPS.map((k) => [k, cs.getPropertyValue(k)])); };
  const pseudo = (e) => ['::before', '::after'].map((x) => getComputedStyle(e, x).content).join('|');
  const ids = (a) => (el.getAttribute(a) ?? '').split(/\s+/).filter(Boolean);
  const textOf = (id) => { const t = document.getElementById(id); return t ? (t.innerText || t.textContent || '').replace(/\s+/g, ' ').trim() : ''; };
  const labels = [...(el.labels ?? [])];
  const box = el.getBoundingClientRect();
  return {
    path: p,
    ariaInvalid: el.getAttribute('aria-invalid'),
    describedby: ids('aria-describedby').map(textOf).join(' | '),
    errormessage: ids('aria-errormessage').map(textOf).join(' | '),
    labelText: labels.map((l) => (l.innerText || '').replace(/\s+/g, ' ').trim()).join(' | '),
    valid: el.validity ? el.validity.valid : true,
    validationMessage: el.validationMessage || '',
    style: style(el),
    labelStyle: labels.map(style),
    pseudo: pseudo(el) + '|' + labels.map(pseudo).join('|') + '|' + (el.parentElement ? pseudo(el.parentElement) : ''),
    images: (el.parentElement?.querySelectorAll('img, svg, [role=img]').length ?? 0),
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
  };
  });
  if (active && active !== document.body) active.focus({ preventScroll: true });
  return out;
};

export const fieldStates = (page, form) => page.evaluate(FIELD_STATE, [form.fields.map((f) => f.path), [...COLOUR_PROPS, ...SHAPE_PROPS]]);

function styleDiff(a, b) {
  const changed = [];
  for (const k of Object.keys(a.style)) if (a.style[k] !== b.style[k]) changed.push(k);
  a.labelStyle.forEach((ls, i) => { for (const k of Object.keys(ls)) if (b.labelStyle[i] && ls[k] !== b.labelStyle[i][k]) changed.push(`label ${k}`); });
  return changed;
}
const isColour = (k) => COLOUR_PROPS.includes(k.replace(/^label /, ''));

// Mean absolute difference (0-255) between two same-size PNG crops.
function meanDiff(a, b) {
  const x = PNG.sync.read(a), y = PNG.sync.read(b);
  if (x.width !== y.width || x.height !== y.height) return null;
  let s = 0;
  for (let i = 0; i < x.data.length; i += 4) s += Math.abs(x.data[i] - y.data[i]) + Math.abs(x.data[i + 1] - y.data[i + 1]) + Math.abs(x.data[i + 2] - y.data[i + 2]);
  return Math.round((s / (x.data.length / 4) / 3) * 100) / 100;
}

const GRAY_ID = 'wrkr-flows-grayscale';
const setGray = (page, on) => page.evaluate(([on, id]) => {
  document.getElementById(id)?.remove();
  if (on) { const s = document.createElement('style'); s.id = id; s.textContent = 'html { filter: grayscale(1) !important; }'; document.head.append(s); }
}, [on, GRAY_ID]);

/** Crops of fields (padded), in colour and in grayscale. */
export async function crops(page, states) {
  const pad = 4;
  const out = {};
  await page.evaluate(() => { const a = document.activeElement; if (a && a !== document.body) { window.__flowsRefocus = a; a.blur(); } });
  for (const gray of [false, true]) {
    await setGray(page, gray);
    for (const s of states) {
      if (s.missing || !s.box.width) continue;
      const clip = { x: Math.max(0, s.box.x - pad), y: Math.max(0, s.box.y - pad), width: s.box.width + 2 * pad, height: s.box.height + 2 * pad };
      const png = await page.screenshot({ clip, timeout: 5000 }).catch(() => null);
      (out[s.path] ??= {})[gray ? 'gray' : 'colour'] = png;
    }
  }
  await setGray(page, false);
  await page.evaluate(() => { window.__flowsRefocus?.focus({ preventScroll: true }); window.__flowsRefocus = null; });
  return out;
}

// In-page: where focus is relative to new text and fields, and whether new text is in a live region.
const PLACEMENT = ([shown, fieldPaths]) => {
  const q = (p) => { try { return p && document.querySelector(p); } catch { return null; } };
  const a = document.activeElement;
  const LIVE = '[aria-live]:not([aria-live=off]), [role=alert], [role=status], [role=log], output';
  return {
    focus: a && a !== document.body ? window.__flows.pathOf(a) : null,
    focusInNew: shown.some((s) => { const e = q(s.path); return e && a && (e === a || a.contains(e) || e.contains(a)); }),
    focusField: fieldPaths.find((p) => q(p) === a) ?? null,
    live: shown.map((s) => { const e = q(s.path); const r = e?.closest(LIVE); return { path: s.path, live: !!r, region: r ? window.__flows.pathOf(r) : null }; }),
  };
};

/**
 * Submit one scenario with the baseline persona (pointer) on a fresh page and
 * describe the error presentation.
 * @param {(page) => Promise} fill  fills the fields (values from the scenario)
 */
export async function errorFlow(page, form, scenario, fill) {
  await fill();
  // The invalid value must be invalid for the browser too.
  const pre = await fieldStates(page, form);
  if (scenario.invalid) {
    const flag = await page.evaluate(([p, flag]) => document.querySelector(p)?.validity?.[flag] === true, [scenario.invalid.path, scenario.invalid.flag]);
    if (!flag) return { skipped: `the value "${scenario.invalid.value}" does not raise ${scenario.invalid.flag}` };
  }
  const before = await crops(page, pre);
  let r = null;
  if (form.submit) r = await pointer(page, 'click', form.submit.path);
  else {
    const text = form.fields.find((f) => !['checkbox', 'radio', 'select'].includes(f.type));
    if (text) { await pointer(page, 'click', text.path); r = await observed(page, () => page.keyboard.press('Enter')); }
  }
  if (!r) return { skipped: 'no way to submit (no submit button, no text field)' };
  const e = r.effects;
  const submitted = e.submits.some((s) => s.form === form.path);
  // A new page or route is a change of context: what it shows is not a status message.
  if (e.newDocument || e.url) return { submitted, navigated: e.url ?? true, note: 'the page or route changed (a change of context); not judged as error presentation' };
  const post = await fieldStates(page, form);
  const after = await crops(page, post);
  const fresh = e.shown.filter((s) => s.fresh);
  const place = await page.evaluate(PLACEMENT, [fresh, form.fields.map((f) => f.path)]);
  const blocked = !submitted && post.some((s) => !s.valid);
  const fields = [];
  for (const [i, s1] of post.entries()) {
    const s0 = pre[i];
    if (s0.missing || s1.missing) continue;
    const changed = styleDiff(s0, s1);
    const ariaInvalid = s1.ariaInvalid === 'true' && s0.ariaInvalid !== 'true';
    const native = blocked && !s1.valid;
    const describedNew = (s1.describedby && s1.describedby !== s0.describedby) || (s1.errormessage && s1.errormessage !== s0.errormessage);
    const labelNew = s1.labelText !== s0.labelText;
    const icon = s1.pseudo !== s0.pseudo || s1.images > s0.images;
    const inError = ariaInvalid || native || changed.length > 0 || describedNew || labelNew || icon;
    if (!inError) continue;
    const b = before[s1.path], a = after[s1.path];
    const pixels = b?.colour && a?.colour ? { colour: meanDiff(b.colour, a.colour), gray: meanDiff(b.gray, a.gray) } : null;
    fields.push({
      path: s1.path, ariaInvalid, native, validationMessage: native ? s1.validationMessage : null,
      changed, colourOnlyStyle: changed.length > 0 && changed.every(isColour),
      text: native ? 'browser message' : describedNew ? 'aria-describedby/errormessage' : labelNew ? 'label' : null,
      describedby: s1.describedby || null, labelText: s1.labelText, icon, pixels,
    });
  }
  return {
    submitted, blocked, prevented: e.submits.find((s) => s.form === form.path)?.prevented ?? null,
    newText: fresh.map((s) => s.text), newTextPaths: fresh.map((s) => s.path),
    fields, focus: place.focus, focusOnField: place.focusField, focusInNewText: place.focusInNew, live: place.live,
    screenshot: await page.screenshot({ type: 'jpeg', quality: 50, timeout: 5000 }).catch(() => null),
  };
}

/**
 * Judge an error flow. Returns findings ({ rule, sc, claim, message, evidence }).
 * claim 'fail' only where the criterion's own definition decides; 'review'
 * where meaning is involved (does this text describe that field?).
 */
export function judgeErrors(flow, form, scenario) {
  const out = [];
  if (!flow || flow.skipped || flow.navigated || flow.error || !flow.newText) return out;
  const marked = flow.fields;
  const anyText = flow.newText.length > 0;
  if (!marked.length && !anyText) return out; // accepted, or nothing observable: nothing to judge
  for (const f of marked) {
    if (f.text) continue;
    if (!anyText) {
      out.push({ rule: 'flows/error-not-in-text', sc: ['3.3.1'], claim: 'fail', element: f.path,
        message: `After submitting (${scenario.id}) the field changed (${f.changed.join(', ') || (f.ariaInvalid ? 'aria-invalid' : 'icon')}) but no text appeared anywhere: the error is not described in text.`, evidence: { field: f, scenario: scenario.id } });
    } else {
      out.push({ rule: 'flows/error-not-associated', sc: ['3.3.1'], claim: 'review', element: f.path,
        message: `After submitting (${scenario.id}) new text appeared (${flow.newText.slice(0, 3).map((t) => `"${t}"`).join(', ')}) but none of it is this field's description or label: does it identify this field?`, evidence: { field: f, newText: flow.newText, scenario: scenario.id } });
    }
    if (f.colourOnlyStyle && !f.icon && !f.ariaInvalid) {
      out.push({ rule: 'flows/error-colour-only', sc: ['1.4.1'], claim: anyText ? 'review' : 'fail', element: f.path,
        message: `The field is marked only by colour (${f.changed.join(', ')}); no text or image is tied to it.${f.pixels ? ` Pixel change: ${f.pixels.colour} in colour, ${f.pixels.gray} in grayscale (0-255 mean).` : ''}${anyText ? ' New text appeared elsewhere: whether it names this field is judgement.' : ''}`, evidence: { field: f, scenario: scenario.id } });
    }
  }
  if (marked.length && !anyText && marked.every((f) => !f.text)) {
    // (already reported per field)
  }
  // 3.3.3: the field's constraint is known (the value broke it), so a suggestion is known: the
  // error should give it. The browser's own message does (it names the rule). Page text that
  // gives no length for a length rule, no bound for a range rule: fail; for the others (format,
  // pattern) whether the text says how to fix it is meaning: review when it names neither a
  // format, an example nor the rule.
  const inv = scenario.invalid;
  const target = inv && marked.find((f) => f.path === inv.path);
  if (target && target.text !== 'browser message' && anyText) {
    const spec = form.fields?.find((f) => f.path === inv.path) ?? {};
    const words = flow.newText.join(' ');
    const num = (x) => x !== null && x !== undefined && x !== '' && new RegExp(`(^|\\D)${String(Number(x)).replace('.', '\\.')}(\\D|$)`).test(words);
    const known = { tooShort: num(spec.minlength), rangeUnderflow: num(spec.min), rangeOverflow: num(spec.max) }[inv.flag];
    if (known === false) {
      out.push({ rule: 'flows/error-without-suggestion', sc: ['3.3.3'], claim: 'fail', element: inv.path,
        message: `After submitting "${inv.value}" (${inv.flag}) the error says ${flow.newText.slice(0, 2).map((t) => `"${t}"`).join(', ')}, but not the ${inv.flag === 'tooShort' ? `minimum length (${spec.minlength})` : inv.flag === 'rangeUnderflow' ? `minimum (${spec.min})` : `maximum (${spec.max})`} that would correct it.`, evidence: { scenario: scenario.id, newText: flow.newText } });
    } else if (known === undefined && !/format|example|e\.g\.|such as|like |must|should|only|include|contain|characters|digits|letters|@|https?:|\d/i.test(words) && !(spec.title && words.includes(spec.title))) {
      out.push({ rule: 'flows/error-without-suggestion', sc: ['3.3.3'], claim: 'review', element: inv.path,
        message: `After submitting "${inv.value}" (${inv.flag}) the error says ${flow.newText.slice(0, 2).map((t) => `"${t}"`).join(', ')}: it names no format, example or rule. Does it say how to correct the value?`, evidence: { scenario: scenario.id, newText: flow.newText } });
    }
  }
  // 4.1.3: new text after the action, not in a live region, focus not moved to it or to a field it describes.
  const heard = flow.live.filter((l) => !l.live);
  if (anyText && heard.length && !flow.focusInNewText) {
    const focusDescribed = flow.focusOnField && marked.some((f) => f.path === flow.focusOnField && f.text);
    if (!focusDescribed) {
      out.push({ rule: 'flows/status-not-announced', sc: ['4.1.3'], claim: 'fail', element: heard[0].path,
        message: `After submitting (${scenario.id}) new text appeared (${flow.newText.slice(0, 3).map((t) => `"${t}"`).join(', ')}) outside any live region, and focus did not move to it or to a field it describes (focus: ${flow.focus ?? 'none'}): a screen reader is not told.`, evidence: { live: flow.live, focus: flow.focus, scenario: scenario.id } });
    }
  }
  return out;
}

/**
 * Fields of the same kind in one form that render differently, where every
 * difference is a colour property and nothing else tells them apart (no
 * aria-invalid, no description, no icon). The meaning of the difference is
 * judgement: review (1.4.1). Also: a live region inside the form with text
 * while no field is marked in any way (3.3.1 review).
 */
export async function peerDifferences(page, form) {
  const states = await fieldStates(page, form);
  const out = [];
  const groups = new Map();
  form.fields.forEach((f, i) => { const k = f.type; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(states[i]); });
  for (const [type, list] of groups) {
    if (list.length < 2) continue;
    const sig = (s) => JSON.stringify(s.style);
    const classes = new Map();
    for (const s of list) { if (!classes.has(sig(s))) classes.set(sig(s), []); classes.get(sig(s)).push(s); }
    if (classes.size < 2) continue;
    const [first, ...rest] = [...classes.values()];
    for (const other of rest) {
      const changed = styleDiff(first[0], other[0]).filter((k) => !k.startsWith('label '));
      const sameMeta = first[0].ariaInvalid === other[0].ariaInvalid && !!first[0].describedby === !!other[0].describedby && first[0].pseudo === other[0].pseudo;
      if (!changed.length || !sameMeta) continue;
      const c = await crops(page, [first[0], other[0]]);
      const evidence = { groups: [first.map((s) => s.path), other.map((s) => s.path)], changed, grayscaleDiff: sameImage(c[first[0].path]?.gray, c[other[0].path]?.gray), colourDiff: sameImage(c[first[0].path]?.colour, c[other[0].path]?.colour) };
      if (changed.every(isColour)) {
        out.push({ rule: 'flows/fields-differ-by-colour', sc: ['1.4.1'], claim: 'review', element: other[0].path,
          message: `Fields of type ${type} in this form differ only in colour (${changed.join(', ')}): ${first.map((s) => s.path).join(', ')} vs ${other.map((s) => s.path).join(', ')}. If the difference means something (an error), it is conveyed by colour alone.`, evidence });
      } else {
        out.push({ rule: 'flows/fields-differ-unexplained', sc: ['3.3.1'], claim: 'review', element: other[0].path,
          message: `Fields of type ${type} in this form look different (${changed.join(', ')}) with nothing in text or markup telling them apart (no aria-invalid, description or icon): ${first.map((s) => s.path).join(', ')} vs ${other.map((s) => s.path).join(', ')}. If the difference marks an error, the field in error is not identified in text.`, evidence });
      }
    }
  }
  const marked = states.some((s) => s.ariaInvalid === 'true') || out.length > 0;
  const live = await page.evaluate((p) => {
    const form = document.querySelector(p);
    return [...form.querySelectorAll('[aria-live]:not([aria-live=off]), [role=alert], [role=status]')].filter((e) => window.__flows.isVisible(e) && e.innerText.trim()).map((e) => ({ path: window.__flows.pathOf(e), text: e.innerText.replace(/\s+/g, ' ').trim().slice(0, 160) }));
  }, form.path);
  if (live.length && !marked) {
    out.push({ rule: 'flows/form-message-no-field', sc: ['3.3.1'], claim: 'review', element: live[0].path,
      message: `The form shows a live message ("${live[0].text}") while no field is marked (no aria-invalid, no description, no visual difference between fields of the same kind): if it reports an error, the item in error is not identified.`, evidence: { live } });
  }
  return out;
}

function sameImage(a, b) {
  if (!a || !b) return null;
  const x = PNG.sync.read(a), y = PNG.sync.read(b);
  if (x.width !== y.width || x.height !== y.height) return null;
  return meanDiff(a, b);
}
