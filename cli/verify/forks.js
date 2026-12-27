// Which way a condition went, by what the browser counted while the app ran.
//
// The browser counts how often every block of a script ran. A condition that decides what runs next came out one way when
// that block ran. The other way often has no block of its own (an `if` without an `else`): so often as it was asked, less the
// times the block ran, less the times it was left on the way because something failed, it came out the other way. Nothing
// that the numbers do not prove is said to have happened, and what no number can prove is known beforehand (`tells`).
//
// A question to the page (questions.js) has no part in this: it only says where to go next.
import { keyOf } from './wish.js';

const FUNCTIONS = new Set(['function_declaration', 'function_expression', 'function', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration']);
// What a build may write for a test when it turns it round.
const OPPOSITE = { and: ['||'], or: ['&&'], '===': ['!==', '!='], '==': ['!==', '!='], '!==': ['===', '=='], '!=': ['===', '=='], '<': ['>='], '<=': ['>'], '>': ['<='], '>=': ['<'] };
/** Why a condition cannot be told, in words, by what it is in the script. */
export const DARK = {
  value: 'it only gives a value there, and decides nothing the browser counts',
  waits: 'it hangs on something that is waited for, and the browser does not count how that ended',
  joined: 'the script asks it together with something else',
  absent: 'it was not found in what the browser ran',
};

const field = (n, k) => n.childForFieldName(k), sign = (n) => field(n, 'operator')?.text, bare = (n) => { let x = n; while (x?.type === 'parenthesized_expression') x = x.namedChildren[0]; return x; };
/** One condition of the source, whatever it is asked for: what is known of it goes by this name. */
export const forkOf = ({ of, test }) => `${of ?? 'if'} ${keyOf(test)}`;

/** Is the test in the script the opposite of the one in the source? */
export function turned(p, node) {
  const n = bare(node), not = n.type === 'unary_expression' && n.child(0).text === '!';
  if (p.op === 'not' && p.of?.[0]) return not ? turned(p.of[0], n.namedChildren[0]) : !turned(p.of[0], n);
  return not ? !turned(p, n.namedChildren[0]) : !!OPPOSITE[p.op]?.includes(sign(n));
}

/** Does one that runs into the end of this not go on behind it? */
const leaves = (n) => !!n && (/^(return|throw|break|continue)_statement$/.test(n.type) || (/^(statement_block|switch_case|switch_default)$/.test(n.type) && leaves(n.namedChildren.at(-1))));
const JUMPS = /^(return|throw|break|continue)_statement$/, WAITS = /^(await|yield)_expression$/;
/** Statements behind which the browser counts anew, when what stands in them may have left. */
const PARTS = /^(statement_block|(if|for|for_in|while|do|switch|try|labeled|return|throw|break|continue)_statement)$/;
const some = (n, is) => is.test(n.type) || (!FUNCTIONS.has(n.type) && n.namedChildren.some((c) => some(c, is)));
const LOOPS = /^(for|for_in|while|do)_statement$/;
/** The loops that end where this ends: this one, and those it ends with. */
const loops = (n) => [...(LOOPS.test(n.type) ? [n] : []), ...n.namedChildren.filter((c) => c.endIndex === n.endIndex && !FUNCTIONS.has(c.type)).flatMap(loops)];
/** The last place in here from which on the browser counts anew, or null: behind what may have left, and where something waited for has come. */
function anew(n) {
  if (FUNCTIONS.has(n.type)) return null;
  if (PARTS.test(n.type)) return some(n, JUMPS) || some(n, WAITS) ? place(n) : null;
  if (WAITS.test(n.type)) return { at: n.endIndex };
  for (const c of n.namedChildren.toReversed()) { const at = anew(c); if (at !== null) return at; }
  return null;
}
/** Has this a count of its own, as a part of what it stands in? */
const own = (c, p) => { const is = (k) => field(p, k)?.startIndex === c.startIndex && field(p, k)?.endIndex === c.endIndex; return FUNCTIONS.has(p.type) || /^(else|catch|finally)_clause$/.test(p.type) || (/^(if_statement|ternary_expression)$/.test(p.type) && !is('condition')) || (LOOPS.test(p.type) && is('body')) || (p.type === 'binary_expression' && ['&&', '||', '??'].includes(sign(p)) && is('right')); };
/**
 * A place that is counted as often as this one is come to. Not every place is: behind an expression that parts (`a ? b : c`) the
 * browser goes on with the count of the block around it, also where some have left that block before. So it is where the counting
 * last began anew, from which on everything goes straight on to here: { at, bodies, from }. Where a loop ends its body ends too, and the
 * browser may give the higher count of the two (measured: when a function stands in the loop). So its bodies are named, and
 * where it is come to (`often`).
 */
const counted = (n) => anew(n) ?? before(n);
function before(n) {
  for (let c = n, p = n.parent; p; c = p, p = p.parent) {
    if (own(c, p)) return { at: c.startIndex };
    for (const b of p.namedChildren.filter((x) => x.endIndex <= c.startIndex).reverse()) { const at = anew(b); if (at !== null) return at; }
    if (/^switch_(case|default)$/.test(p.type)) return { at: p.startIndex };
  }
  return { at: n.startIndex };
}
/** Behind a statement. */
function place(n) { const l = loops(n); return { at: n.endIndex, ...(l.length ? { bodies: l.map((x) => field(x, 'body').startIndex), from: before(n) } : {}) }; }
/**
 * How often a place was come to at least. Behind a loop there stands what is more: how often it was gone on from there, or how often its
 * body came to its end. Each time the loop was left on the way, by a `return` or because something failed, its body was begun once more than it came to its end.
 */
function often({ at, bodies, from }, count) {
  const n = count(at); if (!bodies) return n;
  const most = Math.max(...bodies.map(count)); if (n > most) return n;
  return bodies.length > 1 ? 0 : Math.max(0, n - Math.max(0, most - often(from, count)));
}

/**
 * Where to look in the script for how it came out: { at, block, is, less } or { why }. at: a place that is counted each time it is asked (`counted`);
 * block: one that runs when, and only when, it came out as `is`; less: that is so of every time it is asked, so the rest went
 * the other way. n: its node in the script; p: the condition as the source has it (`of`: what kind, engine/graph/reaches).
 */
export function shapeOf(n, p) {
  const kind = p.kind, given = (args) => args?.namedChildren.map(bare).find((x) => FUNCTIONS.has(x.type));
  let x = n; const up = () => x.parent, right = (p) => p?.type === 'assignment_expression' && field(p, 'right').startIndex === x.startIndex, out = () => { while (x.parent?.type === 'parenthesized_expression' || right(x.parent)) x = x.parent; };   // `(ok = n > 3)` is n > 3
  out();
  if (kind === 'throws') {
    for (let t = x; t.parent && !FUNCTIONS.has(t.type); t = t.parent) if (t.parent.type === 'try_statement' && field(t.parent, 'body').startIndex === t.startIndex && field(t.parent, 'handler')) return { at: counted(t), block: field(field(t.parent, 'handler'), 'body').startIndex, is: true, less: true };
    const call = up()?.type === 'member_expression' ? up().parent : null, f = call?.type === 'call_expression' && given(field(call, 'arguments'));
    return f ? { at: counted(n), block: field(f, 'body').startIndex, is: true, less: false } : { why: 'waits' };
  }
  if (kind === 'list') {
    const { parent } = x;
    if (parent?.type === 'for_in_statement' && field(parent, 'right').startIndex === x.startIndex) return { at: counted(n), block: field(parent, 'body').startIndex, is: true, less: true };
    const call = parent?.type === 'arguments' ? parent.parent : parent?.type === 'member_expression' && field(parent, 'object').startIndex === x.startIndex ? parent.parent : null, f = call?.type === 'call_expression' && given(field(call, 'arguments'));
    return f ? { at: counted(n), block: field(f, 'body').startIndex, is: true, less: true } : { why: 'value' };
  }
  let no = kind !== 'missing' && turned(p, n);
  if (kind === 'missing') {
    const { parent } = x, first = parent?.namedChildren[0]?.startIndex === x.startIndex, goes = parent?.children.find((c) => c.type === 'optional_chain' || c.type === '?.'), op = parent?.type === 'binary_expression' && sign(parent);
    if (first && goes) return { at: counted(n), block: goes.startIndex, is: false, less: true };
    if (first && op === '??') return { at: counted(n), block: field(parent, 'right').startIndex, is: true, less: true };
    // (A build for older browsers writes `n == null ? ... : ...` for both.)
    if (!first || !/^[!=]=$/.test(op || '') || !/^(null|undefined|void 0)$/.test(field(parent, 'right').text)) return { why: 'value' };
    no = op === '!='; x = parent; out();
  }
  // `case 'paid':` is held against what the switch asks. One that is run into from the one before says nothing by itself.
  if (up()?.type === 'switch_case' && field(up(), 'value').startIndex === x.startIndex) {
    const c = up(), all = c.parent.namedChildren.filter((y) => y.type.startsWith('switch_')), i = all.findIndex((y) => y.startIndex === c.startIndex), into = i > 0 && !leaves(all[i - 1]), first = c.namedChildren[1];
    return into || !first ? { why: 'joined' } : { at: counted(field(c.parent.parent, 'value')), block: first.startIndex, is: true, less: true };
  }
  if (p.joined) return { why: 'joined' };
  let yes = true, not = true;   // yes, not: is it known, of a whole that is true, or false, how this one came out?
  const shape = (block, whole) => (block && (whole ? yes : not) ? { at: counted(n), block: block.startIndex, is: whole !== no, less: true } : null);
  for (; ; x = up(), out()) {
    if (up()?.type === 'expression_statement' && up().parent?.type === 'for_statement') x = up();
    const { parent } = x; if (!parent) return { why: 'value' };
    const is = (k) => field(parent, k)?.startIndex === x.startIndex && field(parent, k)?.endIndex === x.endIndex, op = sign(parent);
    if (parent.type === 'unary_expression' && parent.child(0).text === '!') { no = !no; [yes, not] = [not, yes]; continue; }
    if (parent.type === 'sequence_expression' && x.endIndex === parent.endIndex) continue;   // `(a(), b)` is b
    if (parent.type === 'binary_expression' && (op === '&&' || op === '||')) {
      if (is('left')) { const s = shape(field(parent, 'right'), op === '&&'); if (s) return s; }
      if (op === '&&') not = false; else yes = false;
      if (yes || not) continue;
      return { why: 'joined' };
    }
    if ((parent.type === 'if_statement' || parent.type === 'ternary_expression') && is('condition')) { const other = field(parent, 'alternative'); return shape(field(parent, 'consequence'), true) ?? shape(other?.type === 'else_clause' ? other.namedChildren[0] : other, false) ?? { why: 'joined' }; }
    if ((parent.type === 'while_statement' || parent.type === 'for_statement') && is('condition')) return shape(field(parent, 'body'), true) ?? { why: 'joined' };
    return { why: 'value' };
  }
}
/** Which ways of it the numbers can prove: [when it is true, when it is not]. */
export const tells = (s) => (s.why ? [] : s.less ? [true, false] : [s.is]);

/** What was counted in several readings, as one: a script stood still in the middle of a function is read twice. */
export function summed(scripts) {
  const by = Map.groupBy(scripts, (s) => s.scriptId);
  return [...by.values()].map((l) => (l.length < 2 ? l[0] : { ...l[0], functions: [...Map.groupBy(l.flatMap((s) => s.functions), (f) => `${f.ranges[0].startOffset}-${f.ranges[0].endOffset} ${f.functionName}`).values()].map(sum) }));
}
function sum(l) {
  if (l.length < 2) return l[0];
  const [{ startOffset, endOffset }] = l[0].ranges, ends = [...new Set(l.flatMap((f) => f.ranges.flatMap((r) => [r.startOffset, r.endOffset])))].sort((a, b) => a - b), whole = l.reduce((n, f) => n + f.ranges[0].count, 0), parts = [];
  for (const [i, a] of ends.slice(0, -1).entries()) { const count = l.reduce((n, f) => n + inner(f.ranges, a).count, 0), last = parts.at(-1); if (last?.count === count) last.endOffset = ends[i + 1]; else parts.push({ startOffset: a, endOffset: ends[i + 1], count }); }
  return { ...l[0], isBlockCoverage: l.every((f) => f.isBlockCoverage), ranges: [{ startOffset, endOffset, count: whole }, ...parts.filter((r) => r.count !== whole)] };
}
const holds = (r, at) => r.startOffset <= at && at < r.endOffset, size = (r) => r.endOffset - r.startOffset;
/** The narrowest that holds the place. (Of two alike the later one: it lies within the other.) */
const inner = (ranges, at) => ranges.reduce((b, r) => (holds(r, at) && (!b || size(r) <= size(b)) ? r : b), null);

/**
 * How it came out in this time: [true or false, ...], as far as it is proven. functions: of the script, as the browser counted
 * them; fell: places in it where something failed, one for each function that was left or may have been, or null when nobody knows.
 */
export function came(s, functions, fell) {
  if (s.why) return [];
  const f = functions.reduce((b, x) => (holds(x.ranges[0], s.at.at) && (!b || size(x.ranges[0]) <= size(b.ranges[0])) ? x : b), null);
  if (!f?.isBlockCoverage) return [];
  const count = (at) => { const g = functions.reduce((b, x) => (holds(x.ranges[0], at) && (!b || size(x.ranges[0]) <= size(b.ranges[0])) ? x : b), null); return g ? inner(g.ranges, at).count : 0; };
  const block = count(s.block), rest = fell && s.less ? often(s.at, count) - block - fell.filter((at) => holds(f.ranges[0], at)).length : 0;
  return [...(block > 0 ? [s.is] : []), ...(rest > 0 ? [!s.is] : [])];
}

const FALLS = 50;   // so many times between two readings the page stands still where something fails; then it goes on, and nobody knows of the rest
/**
 * What the app ran in one window, and nothing else. take: reads what the browser counted since the last time, and has it begin anew.
 * What a question to the page runs is counted like everything else: so it is read before and after, and what came in between is no
 * part of it. And the page stands still where something fails, only to say where: a condition may have been asked there and not come out at all.
 */
export class Count {
  constructor(cdp, take) { this.cdp = cdp; this.take = () => take().catch(() => []); this.begin(false); }
  /** From here on, with nothing read. falls: is anybody to know where something fails? */
  async begin(falls) { this.before = []; this.fell = []; this.falls = 0; this.known = this.looks = falls; await this.look(falls); }
  look(on) { return this.cdp?.send('Debugger.setPauseOnExceptions', { state: on ? 'all' : 'none' }).catch(() => {}); }
  /** Read now, and keep it for whoever asks next. */
  async keep() { const l = this.take(); this.before.push(l); await l; }
  /** What ran since the last time. */
  async read() { return summed((await Promise.all([...this.before.splice(0), this.take()])).flat()); }
  /** Ask the page something while it stands still. */
  async aside(ask) { const at = [performance.now()], m = globalThis.__slow, tick = (k, ms) => { if (m) { const x = m.get(k) ?? m.set(k, [0, 0]).get(k); x[0]++; x[1] += ms; } }; await this.keep(); at.push(performance.now()); try { return await ask(); } finally { at.push(performance.now()); await this.take(); tick('part: count read before', at[1] - at[0]); tick('part: asking', at[2] - at[1]); tick('part: count read after', performance.now() - at[2]); } }
  /** The page stands still where something failed, or where it is about to be left: the functions that stand there may not go on. */
  async failed({ callFrames }) { this.stands({ callFrames }); if (++this.falls === FALLS + 1) { this.known = false; await this.look(false); } }
  stands({ callFrames }) { this.fell.push(...callFrames.map((f) => f.location)); }
  /** Where that was since the last time: [{ scriptId, lineNumber, columnNumber }], or null when nobody knows. */
  fallen() { const l = this.known ? this.fell : null; this.fell = []; this.falls = 0; if (this.looks && !this.known) { this.known = true; this.look(true); } return l; }
}
export const failing = (e) => e.reason === 'exception' || e.reason === 'promiseRejection';
