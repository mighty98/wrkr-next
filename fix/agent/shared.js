// A colour with a name serves many places, so what becomes of it is one decision about all of them: which of them take a name
// the project has, which a new one, and which one name does for. Asked place by place, the same new name came back with four
// values. Here a model is asked once, with every place, what is behind it and every value the names have elsewhere. It says the
// names. The values are arithmetic (the nearest that can be read at every place that takes it), and so is the edit: another
// name in the line the browser takes the colour from.
import { moved, nearestPassing, luminance, parseColor, ratio, seenOn, stepLost, toHex } from '../color.js';
import { isLarge, visibleText } from '../fixers.js';
import { lineOf } from '../source.js';
import { aroundText } from './colours.js';

const text = { type: 'string' }, number = { type: 'integer', description: 'the number of a line' };
export const SHARED_SCHEMA = { type: 'object', additionalProperties: false, required: ['names', 'steps', 'apart'], properties: {
  names: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'value', 'lines', 'why'], properties: { name: { ...text, description: 'the name of the colour, with its two dashes: one the project has, or a new one' }, value: { type: 'string', enum: ['as it is', 'new value', 'new name'], description: '"new value": a name the project has, whose value changes for everything that takes it' }, lines: { type: 'array', items: number }, why: { ...text, description: 'one short sentence: why it belongs to these texts and, when it is one of several new names, why one does not do for all' } } } },
  steps: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['names', 'why'], properties: { names: { type: 'array', items: { ...text, description: 'a name the project has' } }, why: { ...text, description: 'one short sentence: what the step between them says' } } } },
  apart: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['line', 'why'], properties: { line: number, why: { ...text, description: 'one short sentence: what this line needs instead of another name' } } } },
} };

const SYSTEM = `Some texts of a web app are too close in colour to what is behind them: many people cannot read them. Their colours have names in the project's styles. You decide once, for all of them together, which name each line takes from now on. The lines are numbered; each is one line of the styles, and gives its colour to every text listed under it.

- "as it is": a name the project has already, with the value it has, when it can be read there and is meant for this kind of text: its name, what it is used for and what stands around the text show it. A date that steps back beside a title still has to step back; a link still has to look like the links around it.
- "new value": a name the project has already gets another value. Everything that takes the name changes with it: what that is besides these lines stands beside each name, and it can be fills, borders, or texts that can be read well today. This is right when all of that is one thing to somebody who sees the page and is meant to change together.
- "new name": a name the project does not have yet, made the way it makes its names, for these lines only. One new name for all texts of the same kind, however many lines they are written in, also when their colours have different names today and would come to the same value. A second new name only where they are different things to somebody who sees the page, or where one value cannot serve both; say which.
- "steps": names that get a new value and have to stay apart from each other: a text that steps back further than another, the colour a button takes under the pointer. Alone, each gets the nearest value that can be read, and names that are different today can come to the same one; which would is said below. Named together under "steps" they all move by the same measure: the one that is hardest to read gets the nearest value that can be read, and the others stay as much darker or lighter than it as they are today. A name that no line takes (the colour under the pointer) can stand there too, and moves with them. Where nobody who sees the page would miss the step, leave it out: [] when there is none to keep.
- You never give a value. A new one is the nearest to the old colour that can be read at every line that takes it.
- A line changes for every element it gives its colour to. Where only some of these should change, or the text should keep its colour and something else change (what is behind it, its size or weight), put the line under "apart" and say what.
- Every line stands in exactly one place of your answer.`;

const NAMED = /^var\(\s*(--[\w-]+)\s*\)\s*(!important)?$/;
const lineAt = (x) => lineOf(x.sheet.text, x.decl.start).line, block = (x) => `${x.sheet.rel}:${x.rule.selStart}`;

/** The lines that give a text its colour by a name and by nothing else: [{ tasks, name, sheet, rule, decl, places: [{ f, name, own, bg, need, from }] }]. from: where the name has the value it has there. */
export function linesOf(tasks, ctx) {
  const by = new Map();
  for (const t of tasks) {
    if (t.family !== 'contrast') continue;
    const c = ctx.colour?.(t.findings[0]), name = NAMED.exec(c?.decl?.value ?? '')?.[1];
    if (!name) continue;
    const places = t.findings.map((f) => { const x = ctx.colour(f), st = f.evidence?.styles ?? {}; return { f, name, own: parseColor(st.color), bg: ctx.probe(f)?.bg, need: isLarge(st) ? 3 : 4.5, from: x?.tokens?.[name], other: !!x?.inline || parseFloat(st.opacity ?? '1') < 1 }; });
    if (!places.every((p) => p.own && p.bg && p.from?.decl && !p.other)) continue;
    const k = `${c.sheet.rel}:${c.decl.start}`, l = by.get(k) ?? { tasks: [], name, sheet: c.sheet, rule: c.rule, decl: c.decl, places: [] };
    l.tasks.push(t); l.places.push(...places);
    by.set(k, l);
  }
  return [...by.values()];
}

/** The nearest to what these places have now that can be read at every one of them, or null. */
export function valueFor(places) {
  const all = places.map((p) => ({ ...p, own: seenOn(p.own, p.bg) })), far = (c) => all.reduce((n, p) => n + Math.abs(luminance(c) - luminance(p.own)), 0);
  const can = all.map((p) => nearestPassing(p.own, p.bg, p.need)?.color).filter((c) => c && all.every((p) => ratio(c, p.bg) >= p.need));
  return can.sort((a, b) => far(a) - far(b))[0] ?? null;
}

/** Every place a name gets a value at, in the order of the files. */
const given = (ctx, name) => ctx.sheets.flatMap((sheet) => sheet.rules.flatMap((rule) => rule.decls.filter((d) => d.prop === name).map((decl) => ({ sheet, rule, decl }))));
const behind = (places) => [...Map.groupBy(places, (p) => `${toHex(p.bg)} ${p.need}`).values()].map((l) => `${toHex(l[0].bg)} (needs ${l[0].need}:1)`).join(', ');

/** What takes a name in the styles, besides these lines: `selector { property }`. */
const besides = (ctx, name, lines) => [...new Set(ctx.sheets.flatMap((sh) => sh.rules.flatMap((r) => r.decls.filter((d) => new RegExp(`var\\(\\s*${name}\\s*[,)]`).test(d.value) && !lines.some((l) => l.decl === d)).map((d) => `${r.selector.replace(/\s+/g, ' ')} { ${d.prop} }`))))];

/** What a name becomes in another state of the same thing: `.btn { background: var(--a) }` and `.btn:hover { background: var(--b) }`. [{ name, selector, prop }] */
const TOUCHED = /:(hover|active|focus-visible|focus-within|focus)(?![\w-])/g;
function touched(ctx, name) {
  const all = ctx.sheets.flatMap((sh) => sh.rules.flatMap((r) => r.decls.flatMap((d) => { const n = NAMED.exec(d.value)?.[1]; return n ? r.selector.split(',').map((s) => ({ name: n, selector: s.replace(/\s+/g, ' ').trim(), prop: d.prop })) : []; })));
  const rest = new Set(all.filter((x) => x.name === name).map((x) => `${x.selector} ${x.prop}`));
  return [...new Map(all.filter((x) => x.name !== name && x.selector.search(TOUCHED) >= 0 && rest.has(`${x.selector.replace(TOUCHED, '')} ${x.prop}`)).reverse().map((x) => [x.name, x])).values()];
}

/**
 * New values for names that keep the steps between them. l: [{ name, colour, places: [{ bg, need }] }], those of one block. As
 * W3C measures contrast, one colour is so many times darker than another; the name hardest to read says how many times darker (on a
 * dark ground: lighter) all of them become. Map name -> colour, or { why }.
 */
export function stepped(l) {
  const places = l.flatMap((x) => x.places.map((p) => ({ ...p, colour: x.colour }))), dark = new Set(places.map((p) => luminance(p.colour) < luminance(p.bg)));
  if (dark.size !== 1) return { why: 'some of their texts are darker than what is behind them and some lighter' };
  const times = Math.max(1, ...places.map((p) => p.need / ratio(p.colour, p.bg))), out = new Map(l.map((x) => [x.name, moved(x.colour, times, [...dark][0])])), none = l.find((x) => !out.get(x.name));
  return none ? { why: `\`${none.name}\` cannot get that much ${[...dark][0] ? 'darker' : 'lighter'}` } : out;
}

/** The question about all lines, and right(answer) -> { why } what is wrong with it, or { of: Map line -> { name, why, how, besides, values: Map place -> colour } | { apart }, gives: Map name -> [{ at, value }] }. */
export function sharedRequest(lines, ctx) {
  const names = [...new Set(lines.map((l) => l.name))], known = new Set(ctx.sheets.flatMap((sh) => sh.rules.flatMap((r) => r.decls.filter((d) => d.prop.startsWith('--')).map((d) => d.prop))));
  const is = (x) => `${x.decl.value} in \`${x.rule.selector.replace(/\s+/g, ' ')}\` (${x.sheet.rel}:${lineAt(x)})`;
  // What would become the same, or lose what tells it from another state, is arithmetic, and said: whether it matters is the reader's.
  const plain = (n) => { const at = given(ctx, n), c = at.length && parseColor(at[0].decl.value); return c && (c.a ?? 1) === 1 ? { at: at[0], c } : null; };
  const now = names.flatMap((n) => { const x = plain(n), mine = lines.filter((l) => l.name === n).flatMap((l) => l.places), v = x && valueFor(mine); return v ? [{ name: n, colour: x.c, v, block: block(x.at), places: mine }] : []; });
  const alike = [...Map.groupBy(now, (x) => `${x.block} ${toHex(x.v)}`).values()].filter((l) => new Set(l.map((x) => toHex(x.colour))).size > 1);
  const left = now.flatMap((x) => touched(ctx, x.name).flatMap((t) => { const m = plain(t.name); return m && !names.includes(t.name) && block(m.at) === x.block && stepLost([x.colour, m.c], [x.v, m.c]) ? [{ ...x, of: t, is: m.c }] : []; }));
  const kept = (l) => { const s = stepped(l); return s.why ? `The steps between them cannot be kept: ${s.why}` : `With the steps between them kept: ${l.map((x) => `\`${x.name}\` ${toHex(s.get(x.name))}`).join(', ')}`; };
  const facts = [
    ...alike.map((l) => `- ${l.map((x) => `\`${x.name}\` (${toHex(x.colour)})`).join(' and ')} are different today and would all become ${toHex(l[0].v)}. ${kept(l)}.`),
    ...left.map((x) => `- \`${x.of.name}\` (${toHex(x.is)}) is what \`${x.name}\` (${toHex(x.colour)}) becomes in \`${x.of.selector} { ${x.of.prop} }\`. With \`${x.name}\` at ${toHex(x.v)} it would ${toHex(x.v) === toHex(x.is) ? 'be the same' : `be ${luminance(x.is) > luminance(x.v) ? 'lighter' : 'darker'} than it instead of ${luminance(x.is) > luminance(x.v) ? 'darker' : 'lighter'}, and by less`}. ${kept([x, { name: x.of.name, colour: x.is, places: [] }])}.`),
  ];
  const others = new Map();
  for (const l of lines) for (const p of l.places) for (const o of ctx.colours(p.f)) if (!names.includes(o.name)) { const x = others.get(o.name) ?? { can: new Set(), values: new Set() }; x.values.add(o.original); if (ratio(seenOn(o.color, p.bg), p.bg) >= p.need) x.can.add(l); others.set(o.name, x); }
  const user = [
    `The names these lines take their colour from:`,
    ...names.map((n) => {
      const mine = lines.filter((l) => l.name === n), v = valueFor(mine.flatMap((l) => l.places)), more = besides(ctx, n, mine);
      return `- \`${n}\`: ${given(ctx, n).map(is).join('; ')}. Taken by line ${mine.map((l) => lines.indexOf(l) + 1).join(', ')} below, and besides them in the styles by ${more.join(', ') || 'nothing'}. A new value that can be read at all its lines: ${v ? toHex(v) : 'there is none'}.`;
    }),
    ...(facts.length ? ['\nWhat new values, each for itself, would do to the steps between names:', ...facts] : []),
    `\nThe other colours the project has a name for, with the lines below at which they can be read:`,
    ...[...others].map(([n, x]) => `- \`${n}\`: ${[...x.values].join(' or ')}, ${x.can.size ? `at ${x.can.size === lines.length ? 'every line' : `line ${lines.flatMap((l, i) => (x.can.has(l) ? [i + 1] : [])).join(', ')}`}` : 'at none'}; used for ${ctx.where(n).join(', ') || 'nothing yet'}`),
    `\nThe lines:`,
    ...lines.map((l, i) => { const v = valueFor(l.places), near = aroundText(l.tasks[0].live?.around); return `${i + 1}. \`${l.rule.selector.replace(/\s+/g, ' ')}\` { color: ${l.decl.value} } at ${l.sheet.rel}:${lineAt(l)}. Now ${[...new Set(l.places.map((p) => toHex(p.own)))].join(', ')} on ${behind(l.places)}; the nearest that can be read: ${v ? toHex(v) : 'none for all of them'}.\n   Its texts: ${[...new Set(l.places.map((p) => `"${visibleText(p.f.evidence?.excerpt).slice(0, 80)}"`))].join(', ')} on ${[...new Set(l.tasks.flatMap((t) => t.pages))].join(', ')}.${near ? `\n   ${near}` : ''}`; }),
    '\nWhich name does each line take?',
  ].join('\n');
  return {
    request: { system: SYSTEM, user, schema: SHARED_SCHEMA, maxTokens: 6000, effort: 'medium', images: [] },
    right(answer) {
      const of = new Map(), gives = new Map(), said = [...(answer?.names ?? []).flatMap((n) => n.lines), ...(answer?.apart ?? []).map((a) => a.line)];
      const missing = lines.map((_, i) => i + 1).filter((n) => said.filter((x) => x === n).length !== 1), strange = said.find((n) => !lines[n - 1]);
      if (strange !== undefined) return { why: `there is no line ${strange}` };
      if (missing.length) return { why: `line ${missing.join(', ')} does not stand in exactly one place` };
      for (const a of answer.apart) of.set(lines[a.line - 1], { apart: a.why });
      // (A name in no step stands for itself; each block of a theme has values, and steps, of its own.)
      const steps = (answer.steps ?? []).map((s) => [...new Set(s.names)]).filter((l) => l.length > 1), inSteps = steps.flat(), renews = (n) => (answer.names ?? []).filter((x) => x.name === n).some((x) => x.value === 'new value');
      const twice = inSteps.find((n, i) => inSteps.indexOf(n) !== i), gone = inSteps.find((n) => !known.has(n)), stays = inSteps.find((n) => (answer.names ?? []).some((x) => x.name === n) && !renews(n)), alone = steps.find((l) => !l.some(renews));
      if (twice) return { why: `\`${twice}\` stands in two steps` };
      if (gone) return { why: `the project has no \`${gone}\`, so it cannot stand in "steps"` };
      if (stays) return { why: `\`${stays}\` stands in "steps", where every name gets a new value, and is not given as "new value"` };
      if (alone) return { why: `no name in the step ${alone.map((n) => `\`${n}\``).join(', ')} is given as "new value", so there is nothing to keep it to` };
      // (Where the value stands that a text has through a name: its own, or that of the name it takes instead.)
      const home = (name, p) => { const l = given(ctx, name), is = ctx.colours(p.f).find((o) => o.name === name)?.original, at = p.name === name ? [p.from] : l.length > 1 ? l.filter((x) => x.decl.value === is) : is ? l : []; return at.length === 1 ? at[0] : null; };
      const moves = new Map(), withSteps = (l, k) => {
        const id = `${l.join()} ${k}`;
        if (!moves.has(id)) moves.set(id, (() => {
          const at = l.flatMap((name) => { const x = given(ctx, name).find((y) => block(y) === k); return x ? [{ name, colour: parseColor(x.decl.value), places: answer.names.filter((n) => n.name === name).flatMap((n) => n.lines).flatMap((i) => lines[i - 1].places).filter((p) => { const h = home(name, p); return h && block(h) === k; }) }] : []; });
          const no = at.find((x) => !x.colour || (x.colour.a ?? 1) !== 1) ?? (at.length < l.length ? { name: l.find((n) => !at.some((x) => x.name === n)) } : null);
          return no ? { why: `\`${no.name}\` has no plain colour in \`${k.slice(0, k.lastIndexOf(':'))}\` where the others have theirs` } : stepped(at);
        })());
        return moves.get(id);
      };
      for (const [name, l] of Map.groupBy(answer.names, (n) => n.name)) {
        const mine = l.flatMap((n) => n.lines.map((k) => lines[k - 1])), places = mine.flatMap((x) => x.places), why = l.map((n) => n.why).join(' '), how = [...new Set(l.map((n) => n.value))], fresh = how[0] === 'new name', renewed = how[0] === 'new value';
        if (!mine.length) continue;
        if (!/^--[\w-]+$/.test(name)) return { why: `"${name}" is not a name of a custom property` };
        if (how.length > 1) return { why: `\`${name}\` is given as ${how.map((x) => `"${x}"`).join(' and ')}: it can be only one of them` };
        if (fresh === known.has(name)) return { why: fresh ? `the project has \`${name}\` already (${given(ctx, name).map(is).join('; ')}), so it is no new name` : `the project has no \`${name}\`, so it cannot be "${how[0]}"` };
        if (!fresh && !renewed) {
          const values = new Map(places.map((p) => [p, ctx.colours(p.f).find((o) => o.name === name)?.color])), no = places.find((p) => { const c = values.get(p); return !c || ratio(seenOn(c, p.bg), p.bg) < p.need; });
          if (no) return { why: `\`${name}\` ${values.get(no) ? `is ${toHex(seenOn(values.get(no), no.bg))} at line ${lines.findIndex((x) => x.places.includes(no)) + 1}, which cannot be read on ${toHex(no.bg)}: "as it is" leaves the finding there` : `has no plain colour at line ${lines.findIndex((x) => x.places.includes(no)) + 1}`}` };
          for (const x of mine) of.set(x, { name, why, how: how[0], values });
          continue;
        }
        // A new name stands wherever one it is taken instead of gets a value: where texts were found that cannot be read, with the
        // value for these; anywhere else with the value the old one has there, so that nothing changes that nobody measured.
        // A name that gets a new value gets it where these texts have theirs from, and keeps the one it has anywhere else.
        // (It stands beside the first of them. A text that takes another one gets it from the block the first has its value there from.)
        const old = renewed ? [name] : [...new Set(mine.map((x) => x.name))], values = new Map(), list = [], here = new Map(), step = renewed ? steps.find((s) => s.includes(name)) : null;
        for (const p of places) {
          const at = home(old[0], p);
          if (!at) return { why: `which value \`${old[0]}\` has at line ${lines.findIndex((x) => x.places.includes(p)) + 1} could not be told, so ${renewed ? 'it cannot get a new one there' : `one new name for ${old.map((n) => `\`${n}\``).join(' and ')} cannot be placed`}` };
          here.set(block(at), [...here.get(block(at)) ?? [], p]);
        }
        for (const [k, l2] of Map.groupBy(old.flatMap((n) => given(ctx, n)), block)) {
          const at = l2.find((x) => x.decl.prop === old[0]), mineHere = here.get(k);
          if (mineHere) {
            const all = step && withSteps(step, k);
            if (all?.why) return { why: `the steps between ${step.map((n) => `\`${n}\``).join(', ')} cannot be kept: ${all.why}` };
            const v = all ? all.get(name) : valueFor(mineHere);
            // (Those that move with it and that no line takes: written with it.)
            for (const n of step ?? []) if (!renews(n)) { const x = given(ctx, n).find((y) => block(y) === k), had = gives.get(n) ?? Object.assign([], { renewed: true }); if (!had.some((y) => y.at.decl === x.decl)) had.push({ at: x, value: toHex(all.get(n)) }); gives.set(n, had); }
            if (!v) return { why: `no one value for \`${name}\` can be read at all of its lines (${mine.map((x) => lines.indexOf(x) + 1).join(', ')}): they stand on ${behind(mineHere)}` };
            for (const p of mineHere) values.set(p, v);
            list.push({ at, value: toHex(v) });
          } else if (renewed) continue;
          else if (at && l2.length >= old.length && new Set(l2.map((x) => x.decl.value)).size === 1) list.push({ at, value: at.decl.value });
          else if (at || !places.some((p) => block(p.from) === k)) return { why: `in \`${l2[0].rule.selector}\` (${l2[0].sheet.rel}:${lineAt(l2[0])}) ${old.map((n) => `\`${n}\``).join(' and ')} are not the same colour, so one new name cannot stand for both there` };
        }
        for (const x of mine) of.set(x, { name, why, how: how[0], besides: renewed ? besides(ctx, name, mine) : [], values, ...(step && { along: step.filter((n) => n !== name) }) });
        gives.set(name, Object.assign(list, { renewed }));
      }
      return { of, gives };
    },
    /** What an answer that can be done would take away without saying so: a step between names that today says something. null when nothing. */
    lost(answer) {
      const steps = (answer?.steps ?? []).map((s) => s.names), news = new Set((answer?.names ?? []).filter((n) => n.value === 'new value').map((n) => n.name)), apartNow = (a, b) => steps.some((s) => s.includes(a) && s.includes(b));
      const l = [...alike.flatMap((x) => { const m = x.filter((y) => news.has(y.name)); return m.some((a) => m.some((b) => toHex(a.colour) !== toHex(b.colour) && !apartNow(a.name, b.name))) ? [`${m.map((y) => `\`${y.name}\``).join(' and ')} all become ${toHex(m[0].v)}`] : []; }),
        ...left.filter((x) => news.has(x.name) && !apartNow(x.name, x.of.name)).map((x) => `\`${x.of.name}\`, which \`${x.name}\` becomes in \`${x.of.selector}\`, is ${toHex(x.v) === toHex(x.is) ? 'the same colour then' : 'no step the way it was any more'}`)];
      return l.length ? l.join('; ') : null;
    },
  };
}

/** What is written for it: Map line -> its edits. A new name stands beside the old one it is made after; that edit, and a new value of a name the project has, is shared by every line that takes it. */
export function sharedEdits({ of, gives }) {
  const spots = new Map(), edits = new Map(), brings = new Map();
  for (const [name, list] of gives) {
    if (list.renewed) { brings.set(name, list.map(({ at: { sheet, decl }, value }) => ({ file: sheet.file, rel: sheet.rel, start: decl.vStart, end: decl.vEnd, text: `${value}${/!important/i.test(decl.value) ? ' !important' : ''}`, line: lineOf(sheet.text, decl.start).line }))); continue; }
    for (const { at, value } of list) { const k = `${at.sheet.rel}:${at.decl.start}`, s = spots.get(k) ?? { at, names: [] }; s.names.push([name, value]); spots.set(k, s); }
  }
  for (const s of spots.values()) {
    const { sheet: { file, rel, text: t }, decl: d } = s.at, start = t.lastIndexOf('\n', d.start - 1) + 1, before = t.slice(start, d.start), own = !before.trim(), nl = t.includes('\r\n') ? '\r\n' : '\n';
    // (`end` is where the declaration ends: at its semicolon, or before the bracket when it has none.)
    const semi = t[d.end] === ';', at = semi ? d.end + 1 : d.vEnd;
    s.edit = { file, rel, start: at, end: at, text: `${semi ? '' : ';'}${s.names.map(([n, v]) => `${own ? nl + before : ' '}${n}: ${v};`).join('')}`, line: lineOf(t, d.start).line };
  }
  for (const [l, x] of of) {
    if (x.apart) continue;
    const at = l.decl.vStart + l.decl.value.indexOf(l.name), use = { file: l.sheet.file, rel: l.sheet.rel, start: at, end: at + l.name.length, text: x.name, line: lineAt(l) };
    edits.set(l, [...[x.name, ...x.along ?? []].flatMap((n) => brings.get(n) ?? []), ...[...spots.values()].filter((s) => s.names.some(([n]) => n === x.name)).map((s) => s.edit), ...(x.name === l.name ? [] : [use])]);
  }
  return edits;
}
