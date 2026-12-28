// Is what the browser's count says of a condition true? (forks.js) Programs made by chance run in the engine that is asked,
// which counts what ran and stands still where something fails; what is said from that is held against what really came
// out, for the same program is run once more with every condition writing it down. Never more may be said than there was.
//
//   node cli/verify/bench/forks.mjs [programs, 2000]     in the Chromium that is installed, half of them waiting for something
//
// To be asked again of every new Chromium. The number of programs is all that was looked at: what none of them has, nobody knows of.
import { Script } from 'node:vm';
import { Session } from 'node:inspector';
import { pathToFileURL } from 'node:url';
import { grammar } from '../../../engine/graph/parse.mjs';
import { came, failing, shapeOf, summed, tells } from '../forks.js';

/** Gives run(text, calls, split) => { functions, fell }: what a program ran, places as offsets in `(text)`. evaluate(code, url, keep): runs a script and waits for what it gives; keep: that is the program. */
async function counting({ post, on, evaluate, resume = () => {} }) {
  const ids = new Map(); let fell = [], parts = null, made = 0;
  on('Debugger.scriptParsed', (e) => ids.set(e.url, e.scriptId));
  on('Debugger.paused', (e) => { if (failing(e)) fell.push(...e.callFrames.map((c) => c.location)); else if (parts) parts.push(post('Profiler.takePreciseCoverage')); resume(); });
  await post('Debugger.enable'); await post('Profiler.enable'); await post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  return async (text, calls, split) => {
    const url = `http://localhost/fork-${++made}.js`, source = `(${text})`, starts = [0]; for (let i = 0; i < source.length; i++) if (source[i] === '\n') starts.push(i + 1);
    await evaluate(source, url, true);
    await post('Profiler.takePreciseCoverage'); fell = []; parts = split ? [] : null;
    // (Only while the program runs: an engine's own code fails here and there, at times when nobody may look.)
    await post('Debugger.setPauseOnExceptions', { state: 'all' });
    try { await evaluate(calls); } finally { await post('Debugger.setPauseOnExceptions', { state: 'none' }); }
    const id = ids.get(url), l = [...await Promise.all(parts ?? []), await post('Profiler.takePreciseCoverage')].flatMap((r) => r.result).filter((s) => s.scriptId === id);
    return { functions: summed(l)[0]?.functions ?? [], fell: fell.filter((x) => x.scriptId === id).map((x) => starts[x.lineNumber] + x.columnNumber) };
  };
}
const CALLS = (calls) => `(async () => { for (const make of [${calls.map((c) => `() => (${c})`).join(', ')}]) try { await globalThis.f_(make()); } catch { /* as it does */ } })()`;

/** Node's own engine, in this thread. */
export async function here() {
  const s = new Session(); s.connect();
  const post = (m, p) => new Promise((ok, no) => { s.post(m, p, (e, r) => (e ? no(new Error(e.message)) : ok(r))); });
  const run = await counting({ post, on: (name, f) => s.on(name, ({ params }) => f(params)), evaluate: (code, filename, keep) => { const v = new Script(code, filename ? { filename } : {}).runInThisContext(); if (keep) globalThis.f_ = v; return v; } });
  return { run, close: async () => { await post('Debugger.disable'); await post('Profiler.disable'); s.disconnect(); delete globalThis.f_; } };
}
/** A page of a browser. */
async function there(cdp) {
  const evaluate = async (code, url, keep) => { const r = await cdp.send('Runtime.evaluate', { expression: url ? `${code}\n//# sourceURL=${url}` : code, awaitPromise: !keep }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); if (keep) await cdp.send('Runtime.callFunctionOn', { objectId: r.result.objectId, functionDeclaration: 'function () { globalThis.f_ = this; }' }); };
  return { run: await counting({ post: (m, p) => cdp.send(m, p), on: (name, f) => cdp.on(name, f), evaluate, resume: () => { cdp.send('Debugger.resume').catch(() => {}); } }) };
}

/** What is said of each condition of a program, and what it was: [{ code, said, truth, shape }]. conds: [its text, what kind]. calls: what it is given, each as code. */
async function held(run, { text, conds, calls }) {
  const read = await grammar('javascript'), whole = `(${text})`, shapes = new Map(), truth = new Map(conds.map(([c]) => [c, new Set()]));
  read(whole, (root) => { for (const [c, kind] of conds) { const a = whole.indexOf(c); if (a < 0) throw new Error(`${c} is not in ${text}`); let n = root.descendantForIndex(a, a + c.length); while (n.endIndex < a + c.length || n.startIndex > a) n = n.parent; shapes.set(c, shapeOf(n, { kind })); } });
  const { functions, fell } = await run(text, CALLS(calls), true);
  // (`$` says what came of it, or that nothing did.)
  let told = text; for (const [c] of conds) told = told.replaceAll(c, () => `$(${JSON.stringify(c)}, ${/^await/.test(c) ? `await (async () => ${c})()` : c})`);
  const kinds = new Map(conds), $ = (c, v) => { const k = kinds.get(c); truth.get(c).add(k === 'list' ? [...v].length > 0 : k === 'missing' ? v === null || v === undefined : !!v); return v; };
  const g = new Function('$', `return (${told})`)($); for (const c of calls) try { await g(new Function(`return (${c})`)()); } catch { /* as it does */ }   // eslint-disable-line no-new-func
  return conds.map(([c]) => ({ code: c, said: new Set(came(shapes.get(c), functions, fell)), truth: truth.get(c), shape: shapes.get(c) }));
}

/** A program made by chance, and what to call it with. late: it waits for some of its values. */
function program(seed, late) {
  let x = seed * 7919; const rnd = (n) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor(x / 65536) % n; };
  const conds = [], cond = (kind) => { const c = `${late && !kind && !rnd(4) ? 'await ' : ''}${['x', 'x', 'x.sub'][rnd(3)]}.c${conds.length}_${kind === 'list' ? 'l' : ''}${kind ? '' : ['', ' > 1', ' === 1'][rnd(3)]}`; conds.push([c, kind]); return c; };
  const test_ = (deep = 0) => (deep > 1 || rnd(3) ? cond() : [() => `!(${cond()})`, () => `(${test_(deep + 1)} && ${test_(deep + 1)})`, () => `(${test_(deep + 1)} || ${test_(deep + 1)})`, () => `(out.push(1), ${test_(deep + 1)})`, () => `(kept = ${cond()})`][rnd(5)]());
  const say = () => `out.push(${rnd(9)});`, many = (deep, loop) => Array.from({ length: 1 + rnd(2) }, () => line(deep + 1, loop)).join(' '), block = (...a) => `{ ${many(...a)} }`, rest = () => (late && rnd(2) ? 'await 0;' : rnd(3) ? '' : 'debugger;');
  const line = (deep, loop = false) => (deep > 3 ? say() : [say, () => `if (${test_()}) ${block(deep, loop)}`, () => `if (${test_()}) ${block(deep, loop)} else ${block(deep, loop)}`, () => `if (${test_()}) return ${rnd(9)};`, () => `out.push(${test_()} ? 1 : 2);`, () => `${test_()} && out.push(3);`,
    () => `for (const y of ${cond('list')}) ${block(deep, true)}`, () => `out.push(${cond('missing')} ?? 4);`, () => `out.push(${cond('missing')}?.sub.no);`, () => `out.push(${cond('missing')} ${['==', '!='][rnd(2)]} null ? 7 : 8);`, () => `kept ??= ${cond()};`,
    () => `try ${block(deep, loop)} catch ${block(deep, loop)}`, () => (loop ? `if (${test_()}) ${['break', 'continue'][rnd(2)]};` : say()), () => `${cond('list')}.map((y) => { out.push(${test_().replaceAll('await ', '')} ? 5 : 6); });`, () => `if (${rnd(9)} === 4) throw new Error('no');`,
    () => `switch (${rnd(3)}) { case 0: ${many(deep, loop)} break; case 1: ${many(deep, loop)} default: ${many(deep, loop)} }`, () => `for (let i = 0; i < ${rnd(3)}; i++) ${block(deep, true)}`, rest, () => `try ${block(deep, loop)} finally ${block(deep, loop)}`, () => `{ ${many(deep, loop)} }`][rnd(20)]());
  const text = `${late ? 'async ' : ''}function (x) { const out = []; let kept = null; ${Array.from({ length: 3 }, () => line(0)).join(' ')} return out; }`, real = conds.map(([c, kind]) => (text.includes(c) ? [c, kind] : [c.replace('await ', ''), kind]));
  const one = () => { const v = `{ ${conds.map(([c, kind]) => `${/c\d+_l?/.exec(c)[0]}: ${kind === 'list' ? `[${Array.from({ length: rnd(3) }, () => 1)}]` : kind === 'missing' ? ['null', 'undefined', '0', '5', '{ sub: 1 }'][rnd(5)] : rnd(3)}`).join(', ')} }`; return rnd(4) ? `{ ...${v}, sub: ${v} }` : v; };
  return { text, conds: real, calls: Array.from({ length: 1 + rnd(3) }, one) };
}

/** Run so many programs: { said, all }, how much of what could be said was. Fails with the first that says what was not. */
export async function chance(run, programs, late) {
  let all = 0, some = 0;
  for (let seed = 1; seed <= programs; seed++) {
    const p = program(seed, late); if (!p.conds.length) continue;
    for (const { code, said, truth, shape } of await held(run, p)) {
      for (const is of said) if (!truth.has(is) || !tells(shape).includes(is)) throw new Error(`program ${seed}: ${code} was never ${is}\n${p.text}\n${JSON.stringify([shape, p.calls])}`);
      all += [...truth].filter((is) => tells(shape).includes(is)).length; some += said.size;
    }
  }
  return { said: some, all };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [{ chromium }, { launchOptions }] = await Promise.all([import('playwright'), import('../../../engine/browser.js')]), browser = await chromium.launch(launchOptions({ headless: true })), n = Math.ceil(Number(process.argv[2] ?? 2000) / 2);
  try {
    console.log(`Chromium ${browser.version()}`);
    for (const late of [false, true]) { const page = await browser.newPage(), { said, all } = await chance((await there(await page.context().newCDPSession(page))).run, n, late); console.log(`${n} programs${late ? ' that wait' : ''}: nothing was said that was not so; ${said} of ${all} that could be known were said`); await page.close(); }
  } catch (e) { console.error(e.message); process.exitCode = 1; } finally { await browser.close(); }
}
