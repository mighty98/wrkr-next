// Measuring only: what a check is doing and what it waits for, written at once, so that one that is stopped still tells where it was.
//   T <seconds> > what      a step begins      T <seconds> < what (ms)    it is over, `!` when it failed
//   T <seconds> . open: ... every two seconds: each question to the browser that has had no answer for a second, how old it is,
//                           and (Linux) the memory of the pages' processes. No such line for long: the program itself is busy.
import { readFileSync, readdirSync, writeSync } from 'node:fs';

const t0 = Date.now(), open = new Map(), steps = new Map();
let n = 0;
export const say = (s) => { try { writeSync(2, `T ${((Date.now() - t0) / 1000).toFixed(1)} ${s}\n`); } catch { /* nobody reads it */ } };
const short = (s) => String(s).replace(/\s+/g, ' ').slice(0, 90);

/** A step, from its start to its end. */
export async function step(what, run) {
  const id = ++n, at = Date.now(), name = `#${id} ${short(what)}`;
  steps.set(id, name); say(`> ${name}`);
  let bad = '';
  try { return await run(); } catch (e) { bad = ` ! ${short(e.message)}`; throw e; } finally { steps.delete(id); say(`< ${name} (${Date.now() - at} ms)${bad}`); }
}

/** Every question this program puts to a browser, by the one way they all go. */
export function trace(browser) {
  const c = browser._connection;
  if (!c || c.traced) return browser;
  c.traced = true;
  const send = c.sendMessageToServer.bind(c);
  c.sendMessageToServer = async (object, method, params, options) => {
    if (method === '__waitInfo__') return send(object, method, params, options);
    const id = ++n;
    open.set(id, { at: Date.now(), what: `${object._type}.${method}${params?.method ? ` ${params.method}` : ''}${params?.expression ? ` ${short(params.expression)}` : ''}${params?.params?.expression ? ` ${short(params.params.expression)}` : ''} ${object._guid?.slice(-6) ?? ''}` });
    try { return await send(object, method, params, options); } finally { open.delete(id); }
  };
  browser.on('disconnected', () => say('the browser is gone'));
  let last = Date.now();
  setInterval(() => {
    const now = Date.now(), late = now - last - 2000; last = now;
    const l = [...open.values()].filter((x) => now - x.at > 1000);
    say(`. open: ${l.map((x) => `${x.what} ${((now - x.at) / 1000).toFixed(1)} s`).join(' | ') || 'nothing'}; in ${[...steps.values()].join(' | ') || 'no step'}${late > 500 ? `; this program was busy ${late} ms` : ''}${memory()}`);
  }, 2000).unref();
  return browser;
}

function memory() {
  if (process.platform !== 'linux') return '';
  try {
    const all = readdirSync('/proc').filter((p) => /^\d+$/.test(p)).flatMap((p) => { try { return /--type=renderer/.test(readFileSync(`/proc/${p}/cmdline`, 'utf8')) ? [Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p}/status`, 'utf8'))?.[1] ?? 0) / 1024] : []; } catch { return []; } }).sort((a, b) => b - a);
    return `; pages ${all.map((x) => x.toFixed(0)).slice(0, 8).join(' ')} MB, free ${(Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0) / 1024).toFixed(0)} MB`;
  } catch { return ''; }
}
