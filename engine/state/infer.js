// Field type inference by observation, not by field names.
//
// 1. Sentinel tracing: give every unresolved field a unique marker string,
//    render once, and find where each marker landed (render.js). Text node
//    -> text; <img src> -> image; whole href -> link; part of a URL -> segment;
//    datetime -> date.
// 2. Fields that never reach the page are used in logic. Each candidate value
//    is rendered in its own world (learned until it stops changing), and is
//    judged for VALIDITY only: it must cause no errors and no garbage that the
//    other candidates don't also produce, and a structure (list, object) needs
//    evidence that something reads into it. Every valid candidate the app
//    treats differently is kept as an alternative and explored as a state
//    dimension; coverage decides which states are kept, not which type wins.
// 3. The primary (most realistic) value among the valid ones comes from
//    evidence only: reads into a structure, where the marker landed, garbage
//    a wrong type produced ("Invalid Date" -> date, "NaN" -> number), or the
//    app treating every truthy value alike and every falsy value alike
//    (boolean). Without evidence the field doesn't change the page here, and
//    neutral text fills it.
//
// Garbage output = strings JavaScript itself produces when a value has the
// wrong type ("Invalid Date", "NaN", "undefined", "[object Object]", "null").

import { shownError } from '../static/coverage-from-run.mjs';

export const GARBAGE = ['Invalid Date', 'NaN', 'undefined', '[object Object]', 'null'];

// Leaf values by type. Neutral content: no meaning is guessed from names.
const IMAGE = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#8a8a8a"/></svg>');
export const VALUES = {
  text: (n) => `Lorem ipsum dolor ${n}`,
  image: () => IMAGE,
  link: (n) => `/wrkr-item-${n}`,
  segment: (n) => `item-${n}`,
  date: (n) => new Date(Date.UTC(2026, 0, 15 + n, 10, 30)).toISOString(),
  number: (n) => 3 * n,
  boolean: () => true,
  // (An address the app builds from it: absolute, or a host.)
  url: () => 'https://example.com/',
  host: () => 'acme',
};
export const SINK_TYPE = { text: 'text', attr: 'text', image: 'image', link: 'link', date: 'date', segment: 'segment', url: 'url', host: 'host' };

export const sentinel = (i) => `zq${i}x`;

// Candidate values for a field used in logic only, in a fixed order (the
// order only breaks exact ties between equally valid, equally evidenced
// candidates). Numbers include one more than each number the app itself put
// in its requests, so a value can cross the app's own thresholds.
export function candidates(marker, requestNumbers = []) {
  const numbers = [...new Set([VALUES.number(1), ...requestNumbers.map((n) => n + 1)])];
  return [
    { kind: 'text', value: marker },
    ...numbers.map((n) => ({ kind: 'number', value: n })),
    { kind: 'true', value: true },
    { kind: 'false', value: false },
    { kind: 'date', value: VALUES.date(1) },
    { kind: 'list', value: 'list' },
    { kind: 'object', value: 'object' },
    { kind: 'nothing', value: null },
  ];
}
const TYPE_OF = { text: 'text', number: 'number', true: 'boolean', false: 'boolean', date: 'date', list: 'list', object: 'object', nothing: 'nothing' };
const truthy = (c) => !['false', 'nothing'].includes(c.kind);
// Whether two renders differ in what the app did: another accessibility
// structure, or app code that differs by more than render noise (a timer
// that fired or not: 2 functions, or 2% of them). Not their text: a value
// the page prints changes it, and where values land is told by markers.
// (Compared exactly, two renders of one world nearly always differed, so
// whichever candidate was first "changed the page", and three Vikunja runs
// typed info.$schema text, boolean and number.)
const NOISE_BLOCKS = 2, NOISE_FRACTION = 0.02;
export function differs(a, b) {
  if (a.signature !== b.signature) return true;
  let apart = 0;
  for (const x of a.blocks) if (!b.blocks.has(x)) apart++;
  for (const x of b.blocks) if (!a.blocks.has(x)) apart++;
  return apart > Math.max(NOISE_BLOCKS, Math.max(a.blocks.size, b.blocks.size) * NOISE_FRACTION);
}

// Counts of each garbage string in the rendered text.
export const garbageCount = (page) => page.evaluate((g) => {
  // Visible text, plus URLs and labels the app built from values
  // (e.g. href="/@undefined" when a field is missing).
  const attrs = [...document.querySelectorAll('[href], [src], [alt], [aria-label], [title]')]
    .flatMap((el) => ['href', 'src', 'alt', 'aria-label', 'title'].map((a) => el.getAttribute(a) ?? ''));
  const t = [document.body.innerText, ...attrs].join('\n');
  // (An unknown printed as JSON shows "{}": garbage only when the render printed one, a page's
  // own "{}", an empty JSON field, being its text.)
  const printed = window.__wrkrState?.jsonUnknown ? { '{}': t.split('{}').length - 1 } : {};
  return { ...Object.fromEntries(g.map((s) => [s, t.split(s).length - 1])), ...printed };
}, GARBAGE).catch(() => ({}));

// results: [{ kind, value, m (final measurement of its world), evidence
// (structures: what read into it, or null), sink (where the text marker
// landed) }], in candidate order. Returns the decision and a trace.
// byCoverage: among values that change the page, the primary is the one that
// runs the most app code (a session's value: the one that opens the app),
// instead of the first in candidate order.
export function decide(results, { byCoverage = false } = {}) {
  // Errors and garbage a candidate is responsible for: what changing this
  // field's value can remove. Whatever every candidate produces comes from
  // somewhere else.
  // (An error the app caught and showed, a toast, is one too: Vue's
  // errorHandler throws nothing. Vikunja's projects' hex_color, typed object
  // because the app read .startsWith on it, every candidate "ok": every
  // page drew "e.hex_color.startsWith is not a function", curve 136.)
  const errorSets = results.map((r) => { const shown = shownError(r.m.screen); return new Set([...(r.m.errors ?? []), ...(shown ? [`shown: ${shown}`] : [])]); });
  const common = new Set([...errorSets[0]].filter((e) => errorSets.every((s) => s.has(e))));
  for (const [i, r] of results.entries()) r.ownErrors = [...errorSets[i]].filter((e) => !common.has(e));
  // Garbage is compared among the candidates that don't crash the page: a
  // page that crashed shows nothing, so its missing garbage proves nothing
  // (as in explore.js complete()).
  const judged = results.filter((r) => !r.ownErrors.length);
  const pool = judged.length ? judged : results;
  const strings = [...new Set(results.flatMap((r) => Object.keys(r.m.garbage)))];
  const least = Object.fromEntries(strings.map((s) => [s, Math.min(...pool.map((r) => r.m.garbage[s] ?? 0))]));
  for (const r of results) {
    r.type = TYPE_OF[r.kind];
    r.ownGarbage = Object.fromEntries(strings.map((s) => [s, (r.m.garbage[s] ?? 0) - least[s]]).filter(([, n]) => n > 0));
    r.structural = r.kind === 'list' || r.kind === 'object';
    r.valid = !r.ownErrors.length && !Object.keys(r.ownGarbage).length && (!r.structural || !!r.evidence);
  }
  const valid = results.filter((r) => r.valid);
  const text = results.find((r) => r.kind === 'text');
  const absent = results.find((r) => r.kind === 'nothing');
  const trace = results.map((r) => `${r.kind}${r.kind === 'number' ? r.value : ''}:${r.valid ? 'ok' : r.structural && !r.evidence ? 'no-reads' : `bad(${[...r.ownErrors.map((e) => e.slice(0, 60)), ...Object.entries(r.ownGarbage).map(([g, n]) => `${n}x ${g}`)].join('; ')})`}`).join(' ');
  // Alternatives: one value per distinct thing the app does with a valid
  // leaf value (code, structure, classes; not just the text a value prints).
  // Structures are explored through their own fields.
  const alternatives = (primary) => {
    const seen = new Set([primary?.m.behaviour]);
    const out = [];
    for (const r of valid) {
      if (r.structural || seen.has(r.m.behaviour)) continue;
      seen.add(r.m.behaviour);
      out.push(r.kind === 'text' ? VALUES.text(1) : r.value);
    }
    return out;
  };
  // equivalent: the kinds of valid leaf values the app treats like the
  // primary one (same code, structure and classes): any of them is as valid,
  // e.g. to keep list elements distinct where the field is their identity.
  const alike = (primary) => [...new Set(valid.filter((r) => !r.structural && r.kind !== 'nothing' && r.m.behaviour === primary?.m.behaviour).map((r) => TYPE_OF[r.kind]))];
  const result = (type, primary, evidence, value) => ({ type, value: value ?? primary?.value ?? null, evidence, alternatives: alternatives(primary), equivalent: alike(primary), trace, winner: primary });

  // 1. A structure something reads into.
  const structure = valid.find((r) => r.structural);
  if (structure) return result(structure.kind, structure, structure.evidence);
  // 2. Where the marker landed.
  if (text.sink) return result(SINK_TYPE[text.sink], text, `marker in ${text.sink}`, VALUES[SINK_TYPE[text.sink]](1));
  // 3. Garbage that only one kind of parsing produces.
  const implied = text.ownGarbage['Invalid Date'] ? 'date' : text.ownGarbage.NaN ? 'number' : null;
  const impliedBy = implied && valid.find((r) => r.type === implied);
  if (impliedBy) return result(implied, impliedBy, `text produced ${implied === 'date' ? 'Invalid Date' : 'NaN'}`);
  // 4. Only truthiness matters: every valid truthy value does one thing,
  // every valid falsy value another.
  const yes = valid.filter(truthy), no = valid.filter((r) => !truthy(r));
  const same = (rs) => rs.every((r) => !differs(r.m, rs[0].m));
  if (yes.length && no.length && same(yes) && same(no) && differs(yes[0].m, no[0].m)) {
    // (Here every truthy kind is treated alike.)
    return { ...result('boolean', yes.find((r) => r.kind === 'true') ?? yes[0], 'truthiness only', true), equivalent: [...new Set(yes.map((r) => TYPE_OF[r.kind]))] };
  }
  // 5. Values that change the page compared with no value.
  const informative = valid.filter((r) => r.kind !== 'nothing' && differs(r.m, absent.m));
  if (byCoverage) informative.sort((a, b) => b.m.blocks.size - a.m.blocks.size);
  if (informative.length) return result(informative[0].type, informative[0], byCoverage ? 'changes the page, runs the most app code' : 'changes the page', informative[0].kind === 'text' ? VALUES.text(1) : undefined);
  // 6. No evidence: the page doesn't depend on it here. Neutral text if text
  // is valid; otherwise the page treats every valid value like no value, so
  // it gets no value.
  if (text.valid || !valid.length) return result('text', text, 'none', VALUES.text(1));
  if (absent.valid) return result('nothing', absent, 'none', null);
  return result(valid[0].type, valid[0], 'none');
}
