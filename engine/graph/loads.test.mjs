// Which of Node's own functions load a file, or run a text, in the program that calls them? Node is asked itself: each function of
// its modules is called with the address of a file and with a text, in a process that is thrown away, and both say when they are
// run. What is found has to be known to the reader (understood/ecma/tools.mjs), so a new Node with a new way turns this red.
//
// Where it ends: a way that wants more than an address or a text, or a second step that is not a plain call; what starts another
// program or speaks to the network is not called here. What only a browser has (a script tag, `setTimeout` with a text, an
// attribute like `onclick`) cannot be asked this way.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openGraph } from './index.mjs';

/** What starts another program, or speaks to the network: neither is called. */
const APART = ['child_process', 'cluster', 'dns', 'dns/promises', 'http', 'https', 'http2', 'net', 'tls', 'dgram', 'worker_threads'];
/** How long the process may take for all that it has started to come to an end, and how long it may be silent, in milliseconds. */
const SETTLE = 1500, SILENT = 20000;

const ASK = `
const fs = require('node:fs'), { join } = require('node:path'), { builtinModules } = require('node:module');
if (process.env.PROBE) process.exit(0);
process.env.PROBE = '1';
const [dir, first, apart, settle] = [process.argv[1], Number(process.argv[2]), JSON.parse(process.argv[3]), Number(process.argv[4])], log = fs.openSync(join(dir, 'log'), 'a'), { writeSync, writeFileSync } = fs, say = (t) => writeSync(log, t + '\\n');
process.chdir(dir);
process.on('uncaughtException', () => {}); process.on('unhandledRejection', () => {});
const all = [];
for (const m of [...new Set(builtinModules.map((x) => x.replace(/^node:/, '')))].filter((x) => !apart.includes(x.replace(/^_/, '').split('_')[0]) && !apart.includes(x))) {
  let x; try { x = require('node:' + m); } catch { try { x = require(m); } catch { continue; } }
  const own = (o) => { const out = []; for (const k of o ? Object.getOwnPropertyNames(o) : []) { let v; try { v = o[k]; } catch { continue; } out.push([k, v]); } return out; };
  for (const [k, v] of own(x)) {
    if (typeof v === 'function') { all.push([m, k, v, x]); }
    else if (v && typeof v === 'object' && !Array.isArray(v) && m !== 'process') for (const [k2, v2] of own(v)) if (typeof v2 === 'function') all.push([m, k + '.' + k2, v2, v]);
  }
}
globalThis.probe = (i) => say('ran ' + i + ' ' + all[i][0] + ' ' + all[i][1]);
for (let i = first; i < all.length; i++) {
  const [m, k, f, of] = all[i], file = join(dir, 'p' + i + '.cjs'), text = 'globalThis.probe?.(' + i + ')';
  say('at ' + i);
  writeFileSync(file, text);
  for (const args of [[file], [text], [text, file], [{ filename: file, path: file, _compile(t) { (0, eval)(String(t)); } }, file]]) for (const made of [false, true]) {
    let got; try { got = made ? new f(...args) : f.apply(of, args); } catch { continue; }
    // (a second step: what it gives is called, or one of its methods)
    if (typeof got === 'function' && got !== f) for (const a of [[], [file], [text]]) try { got(...a); } catch { /* it wanted something else */ }
    else if (got && typeof got === 'object' && /^(vm|module|repl|inspector)/.test(m)) for (let o = got; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const n of Object.getOwnPropertyNames(o)) { if (n === 'constructor') continue; for (const a of [[], [file], [text, file]]) try { if (typeof got[n] === 'function') got[n](...a); } catch { /* the same */ } }
  }
}
say('at ' + all.length); say('end');
setTimeout(() => process.exit(0), settle);
`;

/** [module, function] of all that made the file or the text run. */
function found() {
  const dir = mkdtempSync(join(tmpdir(), 'loads-')), died = [];
  try {
    writeFileSync(join(dir, 'log'), '');
    for (let first = 0; ;) {
      spawnSync(process.execPath, ['-e', ASK, dir, String(first), JSON.stringify(APART), String(SETTLE)], { timeout: SILENT, stdio: 'ignore', cwd: dir });
      const log = readFileSync(join(dir, 'log'), 'utf8').split('\n');
      if (log.includes('end')) return { ran: [...new Set(log.filter((l) => l.startsWith('ran ')).map((l) => l.split(' ').slice(2).join(' ')))].sort(), died };
      const at = Number(log.findLast((l) => l.startsWith('at '))?.slice(3) ?? -1);
      assert.ok(at >= first, 'the process that asks Node did not start');
      died.push(at); first = at + 1;   // (this one ended the process, or never came back)
    }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

/** Can the reader tell that this file loads or runs something it does not know? */
async function seen(text) {
  const g = await openGraph([{ path: 'load.cjs', text }]), u = g.resolver.understood;
  u.ask('ecma', 'absent', 'load.cjs', 1, 'nothing');   // (opens the reader)
  return u.readers.get('ecma').globals.tools.loads({ path: 'load.cjs' }, null).some((l) => l.ways.some((way) => way.includes(null)));
}
/** Asks the reader about each `module function`: taken by its name, or, where it has no plain one, with the whole module. */
async function known(ways) {
  const missed = [];
  for (const way of ways) {
    const [m, k] = way.split(' '), text = /^\w+$/.test(k) ? `const { ${k} } = require('node:${m}');\n${k}(process.argv[2]);\n` : `const it = require('node:${m}');\nit.${k.replace('..', '[".')}${k.includes('..') ? '"]' : ''}(process.argv[2]);\n`;
    if (!await seen(text)) missed.push(way);
  }
  return missed;
}

/** What Node 22.23 answered. */
const ANSWERED = ['module Module', 'module _extensions..js', 'module _load', 'module createRequire', 'module prototype.constructor', 'module prototype.require', 'module runMain', 'vm Script', 'vm compileFunction', 'vm createScript', 'vm runInThisContext'];

test('the reader knows every way of Node to load or to run something', async () => {
  assert.deepEqual(await known(ANSWERED), []);
  // (from the manual: they run what they are told in another way than by an argument)
  for (const text of ["require('repl').start();", "import { Session } from 'node:inspector';\nnew Session();", "import { createRequire as make } from 'node:module';\nmake(process.argv[2])(process.argv[3]);", "import { run } from 'node:test';\nrun({ files: [process.argv[2]], isolation: 'none' });"]) assert.ok(await seen(text), text);
  for (const text of ["import test from 'node:test';\ntest('one', () => {});", "import { isBuiltin } from 'node:module';\nisBuiltin('fs');", "const { createRequire } = require('module');\nconst require2 = 1;"]) assert.ok(!await seen(text), text);
});

// (among the functions that are called are some that delete, end programs or change rights: only on a machine that is thrown away)
test('and this Node has no other', { skip: process.env.CI ? false : 'only on a machine of its own (CI)' }, async () => {
  const { ran, died } = found();
  console.log(`ran: ${ran.join(', ')}; ended the process or never came back: ${died.join(', ')}`);
  assert.ok(ran.includes('vm runInThisContext') && ran.includes('module _load'), 'Node was not really asked');
  assert.deepEqual(await known(ran), []);
});
