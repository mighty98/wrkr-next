// What a field asks for, what it is called and which language a page is in: the check sees that something is written there, not
// that it is right. The model that writes the edit says one thing; a second reader, who is not told what was written, answers
// the same question from what is on the page. The same answer: the repair is proven when the finding is gone.
import { offList } from './facts.js';
import { letter, lot } from './names.js';

const text = { type: 'string' };
export const answer = (says) => ({ type: 'object', additionalProperties: false, required: ['answer', 'why'], properties: { answer: { ...text, description: says }, why: { ...text, description: 'one short sentence' } } });

/** In page, of the element of a finding (cli/find.js inPage): the fields of its form (without one, of the page), and which of them it is; the text of the page. */
export const FIELDS = (here, place) => {
  const el = here(place);
  if (!el) return null;
  const words = (s) => (s ?? '').replace(/\s+/g, ' ').trim(), seen = (e) => e.checkVisibility?.({ visibilityProperty: true }) !== false;
  if (el === document.documentElement) return { title: document.title, address: location.pathname + location.hash, text: words(document.body.innerText).slice(0, 2000) };
  const form = el.closest('form') ?? document.body, all = [...form.querySelectorAll('input:not([type=hidden], [type=submit], [type=button], [type=image], [type=reset]), select, textarea')].filter(seen);
  const before = (e) => { const w = document.createTreeWalker(form, NodeFilter.SHOW_TEXT); let last = ''; for (let n = w.nextNode(); n; n = w.nextNode()) { if (!(e.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_PRECEDING)) break; if (words(n.data) && seen(n.parentElement) && !n.parentElement.closest('select, textarea')) last = words(n.data); } return last.slice(0, 80); };
  return {
    title: document.title, address: location.pathname + location.hash, form: form === document.body ? null : words([...form.querySelectorAll('button, [type=submit]')].map((b) => b.innerText || b.value).join(', ')).slice(0, 80),
    headings: [...document.querySelectorAll('h1, h2, h3, legend')].filter(seen).map((h) => words(h.innerText).slice(0, 80)), it: all.indexOf(el),
    fields: all.map((e) => ({ kind: e.localName === 'input' ? e.type : e.localName, name: e.name || null, placeholder: e.placeholder || null, label: words(e.labels?.[0]?.innerText) || null, before: before(e) || null, options: e.localName === 'select' ? [...e.options].slice(0, 6).map((o) => words(o.text)) : null })),
  };
};

const told = (f) => [`${f.kind} field`, f.label && `label "${f.label}"`, f.placeholder && `placeholder "${f.placeholder}"`, f.name && `name="${f.name}"`, f.before && `after the text "${f.before}"`, f.options && `choices ${f.options.map((o) => `"${o}"`).join(', ')}`].filter(Boolean).join(', ');
const page = (p) => [`Page "${p.title}", address ${p.address}.`, p.headings?.length ? `Headings: ${p.headings.map((h) => `"${h}"`).join(', ')}.` : '', p.form ? `The form is sent with: "${p.form}".` : ''].filter(Boolean).join('\n');

/**
 * What an edit writes, when that is all it does: { autocomplete, 'aria-label', lang } (`names`) with plain values; null when it changes
 * something else as well, or writes a value only the running app knows.
 */
export function written(edits, names = ['autocomplete', 'aria-label', 'lang']) {
  const out = {}, ATTR = new RegExp(String.raw`\s+(${names.join('|')})\s*=\s*(?:"([^"{}]*)"|'([^'{}]*)'|\{\s*["']([^"'{}]*)["']\s*\})`, 'gi');
  for (const e of edits) {
    if (e.oldLines == null || e.newLines == null) return null;
    const of = (s) => { const at = {}; return { rest: s.replace(ATTR, (_, k, a, b, c) => { (at[k.toLowerCase()] ??= []).push(a ?? b ?? c); return ' '; }).replace(/\s+/g, ' ').replace(/ ?(\/?>)/g, '$1').trim(), at }; };
    const was = of(e.oldLines), is = of(e.newLines);
    if (was.rest !== is.rest) return null;
    for (const [k, l] of Object.entries(is.at)) { const fresh = [...l]; for (const v of was.at[k] ?? []) { const i = fresh.indexOf(v); if (i >= 0) fresh.splice(i, 1); } if (fresh.length > 1 || (fresh.length && out[k])) return null; if (fresh.length) out[k] = fresh[0]; }
  }
  return Object.keys(out).length ? out : null;
}

/** The questions for what was written, and whether an answer is the same: [{ request, right(answer) -> { ok, said, why }, no(said) -> text }], or a text, why nobody can be asked. */
export function fieldRequests(wrote, seen, seed) {
  if (!seen) return 'the field could not be found again on the page';
  const ask = (system, schema, user) => ({ system, schema, user, maxTokens: 1000, effort: 'low', images: [] }), out = [];
  const TOLD = 'a second reader, who was not told what was written,', other = (x) => `${TOLD} said ${x.said}: ${x.why}`;
  const say = (r) => String(r?.answer ?? '').trim(), result = (ok, r) => ({ ok, said: say(r) || 'nothing', why: r?.why ?? '' });
  if (wrote.lang) {
    if (!seen.text) return 'there is no text on the page to tell its language by';
    out.push({ no: other, request: ask('You say which language the text of a web page is written in, for a screen reader that has to pronounce it.', answer('the language tag (BCP 47), such as "de" or "pt-BR"; "none" when it cannot be told'), `${page(seen)}\n\nIts text:\n${seen.text}`),
      right: (r) => result(say(r).toLowerCase().split('-')[0] === wrote.lang.toLowerCase().split('-')[0], r) });
  }
  if ((wrote.autocomplete || wrote['aria-label']) && !(seen.it >= 0)) return 'it is not one of the fields of the page';
  if (wrote.autocomplete) out.push({ no: other, request: ask('A browser can fill in a field with what it knows about the person who uses it, when the field says what it asks for: with one of the autocomplete tokens of the HTML standard. That helps people who find it hard to type or to remember. You say which token belongs to a field.\n\n- Only a field that asks for something about the person who fills it in gets one. A search, a title, somebody else\'s address: "none".\n- An account\'s sign-in name and a person\'s real name are different things, and so are a password that is chosen and one that is known.',
    answer('the token, or "none"'), `${page(seen)}\n\nThe fields of the form:\n${seen.fields.map((f, i) => `${i + 1}. ${told(f)}`).join('\n')}\n\nWhich token belongs to field ${seen.it + 1}?`),
    right: (r) => result(say(r).toLowerCase() === wrote.autocomplete.trim().toLowerCase(), r) });
  if (wrote['aria-label']) {
    if (seen.fields.length < 2) return 'it is the only field there: nothing to take it for instead';
    const list = lot(seen.fields.map((f, i) => ({ f, i })), seed, (x) => String(x.i));
    out.push({ no: (x) => `${TOLD} did not find this field by its name: ${x.why}`, request: ask('Somebody who cannot see a web page hears only the name of a field and has to fill it in. You get the name and the fields of the form. Which field does the name belong to? When it fits two equally well, or none, answer "none".', answer('the letter of the field, or "none"'),
      `${page(seen)}\n\nThe fields:\n${list.map((x, k) => `${letter(k)}. ${told(x.f)}`).join('\n')}\n\nThe name: "${wrote['aria-label']}"`),
      wrong: (r) => offList(r.answer, list.length),
      right: (r) => result(list.findIndex((x) => x.i === seen.it) === list.findIndex((_, k) => letter(k) === say(r).replace(/[.\s].*$/, '').toUpperCase()), r) });
  }
  return out;
}
