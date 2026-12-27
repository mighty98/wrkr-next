// What a question to the page costs: as the condition of a breakpoint, and at a pause with throwOnSideEffect; and which
// expressions that change something V8 lets through there. Run: node cli/verify/bench/asked.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), { chromium } = require('playwright');
const { launchOptions } = await import('../../../engine/browser.js');
const b = await chromium.launch(launchOptions({ headless: true })), p = await b.newPage(), c = await p.context().newCDPSession(p);
await p.setContent(`<button>x</button><script>
const bank=[], k={};const up=(n)=>{k[n]=(k[n]||0)+1;return k[n]};
class Priv{#n=0;next(){return ++this.#n}get peek(){return ++this.#n}}
const cart={get n(){return up('getter')}}, map=new Map([['a',1],['b',2]]), it=map.values(), arr=[3,1,2], ait=arr[Symbol.iterator](), gen=(function*(){yield 1;yield 2})();
const str={toString(){up('toString');return 'x'}}, prim={[Symbol.toPrimitive](){up('toPrimitive');return 1}}, val={valueOf(){up('valueOf');return 1}}, js={toJSON(){up('toJSON');return 1}};
const g=/a/g, y=/a/y, plain=/a/, priv=new Priv(), prox=new Proxy({},{get(){up('proxy');return 1},has(){up('has');return true}}), itr={[Symbol.iterator](){up('iterator');return [1][Symbol.iterator]()}}, date=new Date(5), set=new Set([1]), weak=new WeakMap(), sb={s:'a-b'};
const kept=()=>JSON.stringify({k,bank:bank.length,arr,map:map.size,set:set.size,g:g.lastIndex,y:y.lastIndex,date:+date,priv:'',scroll:scrollY,title:document.title,kids:document.body.children.length,ls:localStorage_()});
function localStorage_(){try{return localStorage.length}catch{return 'none'}}
const left=()=>{const r={it:[...it].length,ait:[...ait].length,gen:[...gen].length,priv:priv.next()};return JSON.stringify(r)};
function f(l,card){
 if (l.length > 3) return 1;
 return 2; }
function pure(l){ return l.length > 3 }
window.run=(n)=>{for(let i=0;i<n;i++)f([1,2],(x)=>bank.push(x))}</script>`);
const N = 200, time = async (what) => { const t = Date.now(); await p.evaluate((n) => window.run(n), N); const ms = (Date.now() - t) / N; console.log(what, ms.toFixed(2), 'ms for each time the line runs'); return ms; };
let where; const scripts = []; c.on('Debugger.scriptParsed', (s) => scripts.push(s)); await c.send('Debugger.enable');
for (const s of scripts) { const t = (await c.send('Debugger.getScriptSource', { scriptId: s.scriptId })).scriptSource; const i = t.split('\n').findIndex((r) => r.startsWith('function f(l,card)')); if (i >= 0) where = { scriptId: s.scriptId, lineNumber: s.startLine + i + 1, columnNumber: 1 }; }
await time('nothing asked');
let { breakpointId: id } = await c.send('Debugger.setBreakpoint', { location: where, condition: '(bank.x=(l.length > 3),false)' });
await time('as a condition'); await c.send('Debugger.removeBreakpoint', { breakpointId: id });
const harmless = ['l.length > 3', 'pure(l)', 'l.map((x) => x + 1).length', '[...l].length', '`${l}`', '/a/.test("abc")', 'plain.test("abc")', '"a-b".replace(/-/g, "")', 'sb.s.split("-")', 'new Date(5).getTime()', 'JSON.stringify(l)', 'l.toString()', 'map.get("a")', '[...map.values()].length', 'arr.slice().sort()', 'Object.keys(sb)', 'document.querySelector("button").textContent', 'document.querySelector("button").disabled', 'getComputedStyle(document.body).color', 'location.pathname'];
const changing = ['l.every(card)', 'cart.n > 2', '[...it].length', 'it.next()', '[...ait].length', 'Array.from(ait)', 'gen.next()', '`${str}`', 'str + ""', 'String(str)', 'prim > 0', 'val > 0', 'JSON.stringify(js)', 'JSON.stringify({ a: js })', 'g.test("aa")', 'g.exec("aa")', 'y.test("aa")', '"aa".match(y)', '"aa".replace(y, "")', '"aa".search(g)', '"aa".matchAll(g)', 'priv.next()', 'priv.peek', 'prox.x', '"x" in prox', '[...itr].length', 'arr.sort()', 'arr.reverse()', 'arr.push(1)', 'date.setTime(9)', 'set.add(2)', 'map.set("c", 3)', 'map.delete("a")', 'sb.s = 1', 'Object.assign(sb, { s: 2 })', 'document.title = "z"', 'document.body.append("z")', 'scrollTo(0, 9)', 'Math.random()', 'crypto.randomUUID()', 'fetch("/x")', 'new Promise((r) => r(up("promise")))', 'setTimeout(() => up("timer"), 0)', 'l.length > 3 && up("call")', 'eval("up(1)")', 'Reflect.get(cart, "n")', 'structuredClone(l)', 'new Audio()', 'document.querySelector("button").getBoundingClientRect().top'];
let now = harmless.slice(0, 1), once = null; const said = new Map(), each = async (cf, x) => c.send('Debugger.evaluateOnCallFrame', { callFrameId: cf, expression: x, throwOnSideEffect: true, returnByValue: true, silent: true });
const text = (r) => (r.exceptionDetails ? 'REFUSED ' + String(r.exceptionDetails.exception?.description).split('\n')[0] : JSON.stringify(r.result.value));
c.on('Debugger.paused', async (e) => {
  const cf = e.callFrames[0].callFrameId, raw = async (x) => (await c.send('Debugger.evaluateOnCallFrame', { callFrameId: cf, expression: x, returnByValue: true })).result.value;
  if (once) { for (const x of once) { const was = await raw('kept()'), r = await each(cf, x), is = await raw('kept()'); said.set(x, `${text(r)}${was === is ? '' : `   CHANGED ${was} -> ${is}`}`); } said.set('what is left of the iterators, and the private count + 1 (2, 3, 2, 1 when nothing was changed)', await raw('left()')); once = null; now = []; }
  else for (const x of now) await each(cf, x);
  await c.send('Debugger.resume');
});
({ breakpointId: id } = await c.send('Debugger.setBreakpoint', { location: where }));
now = []; const bare = await time('at a pause, nothing asked'); now = harmless.slice(0, 1); await time('at a pause, one question'); now = harmless; const all = await time(`at a pause, ${harmless.length} questions`); console.log('one question costs', ((all - bare) / harmless.length).toFixed(3), 'ms');
once = [...harmless, '//', ...changing].filter((x) => x !== '//'); await p.evaluate(() => window.run(1));
for (const [x, y] of said) console.log(changing.includes(x) ? '  ! ' : '    ', x, '->', y);
await b.close();
