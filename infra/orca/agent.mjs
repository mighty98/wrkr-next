// In-container agent: drives Chromium + Orca for the host over JSON lines on
// stdin/stdout. Keystrokes go into the X session with xdotool, as a user's
// keyboard would; speech is what Orca sends to speech-dispatcher (see the
// speech section below for the two records kept).
// Chromium's DevTools endpoint is used only to read state (where the caret
// and focus are, the DOM, Chromium's accessibility tree), never to move focus.
//
// Requests:  {"id":1,"op":"open","url":"...","allow":["http://127.0.0.1:4101"]}
//            {"id":2,"op":"press","keys":"h","settle":{...}}
//            {"id":3,"op":"eval","expr":"document.title"}
//            {"id":4,"op":"axtree"}   {"id":5,"op":"quit"}
// Replies:   {"id":1,"ok":true,...} or {"id":1,"ok":false,"error":"..."}
import { spawn, execFileSync } from 'node:child_process';
import { openSync, readSync, fstatSync, closeSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

// Ports and display come from the host (orca.js): with --network host, every
// container shares the host's loopback and abstract X socket namespace.
const CDP_PORT = Number(process.env.SR_CDP_PORT || 9222);
const PAGE_PORT = Number(process.env.SR_PAGE_PORT || 8100);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const log = (...a) => process.stderr.write(`[agent] ${a.join(' ')}\n`);

// ---- speech -------------------------------------------------------------
// Two records of every utterance:
//  * speech-dispatcher's capture module writes what reached the synthesiser to
//    /tmp/sr/speech.log (epoch-seconds<TAB>text): the independent recording.
//  * Orca's debug log has each message it sends to speech-dispatcher
//    ("SPEECH DISPATCHER: Speaking '<speak>...</speak>'") in the same ordered
//    stream as the key events it processes ("vvvvv PROCESS
//    ATSPI_KEY_PRESSED_EVENT: 'h'"). Transcripts are cut from this stream, so
//    each utterance is attributed to the key that caused it by order, not by
//    timing: Orca's latency varies from 100 ms to seconds under load, while
//    speech-dispatcher adds its own queueing on top.
const ORCA_LOG = '/tmp/sr/orca-debug.log';
let orcaLogPos = 0;
let partial = '';
let pendingSpeak = null;
const unescape = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
function stamp(hms) {
  const [h, m, sec] = hms.split(':');
  const d = new Date();
  d.setHours(Number(h), Number(m), 0, 0);
  return d.getTime() / 1000 + Number(sec);
}
function speechEvent(t, ssml) {
  const text = unescape(ssml.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return text ? { kind: 'speech', t, text } : null;
}
/** New events from Orca's log, in order: {kind:'speech',t,text} | {kind:'key',name,phase,done}. */
function readEvents() {
  if (!existsSync(ORCA_LOG)) return [];
  const fd = openSync(ORCA_LOG, 'r');
  let chunk = '';
  try {
    const size = fstatSync(fd).size;
    if (size > orcaLogPos) {
      const buf = Buffer.alloc(size - orcaLogPos);
      readSync(fd, buf, 0, buf.length, orcaLogPos);
      orcaLogPos = size;
      chunk = buf.toString('utf8');
    }
  } finally { closeSync(fd); }
  const lines = (partial + chunk).split('\n');
  partial = lines.pop();
  const events = [];
  for (const line of lines) {
    if (pendingSpeak) {
      pendingSpeak.ssml += ' ' + line;
      if (line.includes("</speak>'")) {
        const e = speechEvent(pendingSpeak.t, pendingSpeak.ssml.slice(0, pendingSpeak.ssml.lastIndexOf('</speak>')));
        if (e) events.push(e);
        pendingSpeak = null;
      }
      continue;
    }
    let m = /^(\d\d:\d\d:\d\d\.\d+) - SPEECH DISPATCHER: Speaking '<speak>(.*)$/.exec(line);
    if (m) {
      const end = m[2].lastIndexOf("</speak>'");
      if (end >= 0) { const e = speechEvent(stamp(m[1]), m[2].slice(0, end)); if (e) events.push(e); }
      else pendingSpeak = { t: stamp(m[1]), ssml: m[2] };
      continue;
    }
    m = /^(vvvvv|\^\^\^\^\^) PROCESS ATSPI_KEY_(PRESSED|RELEASED)_EVENT: '([^']*)'/.exec(line);
    if (m) { events.push({ kind: 'key', name: m[3], phase: m[2].toLowerCase(), done: m[1] !== 'vvvvv' }); continue; }
    m = / - KEYBOARD EVENT: Handler is (.*)$/.exec(line);
    if (m) events.push({ kind: 'handler', name: m[1] });
  }
  return events;
}
const readSpeech = () => readEvents().filter((e) => e.kind === 'speech').map(({ t, text }) => ({ t, text }));

// Collect speech until it has been quiet for `quiet` ms (at least `min`, at
// most `max`). With `first`, the quiet window starts at the first utterance;
// with `after`, once an utterance matches `after` (Orca's "Finished loading").
async function collect({ min = 250, quiet = 600, max = 6000, first = false, after, until } = {}) {
  const start = Date.now();
  const got = [];
  let last = start;
  let spoke = !first && !after;
  for (;;) {
    const fresh = readSpeech();
    if (fresh.length) {
      got.push(...fresh);
      last = Date.now();
      if (fresh.some((u) => (after ? after.test(u.text) : true))) spoke = true;
    }
    const now = Date.now();
    if (until && got.some((u) => until.test(u.text))) break;
    if (now - start >= max) break;
    if (spoke && now - start >= min && now - last >= quiet) break;
    await sleep(30);
  }
  return got;
}

// ---- X input --------------------------------------------------------------
// keys: xdotool key syntax, space separated, e.g. "h", "shift+Tab", "KP_Add",
// "Insert+F7" (Orca modifier held), "Down Down".
function xkeys(keys) {
  for (const k of keys.split(/\s+/).filter(Boolean)) {
    // Orca's modifier (Insert) is not an X modifier, so hold it explicitly.
    const m = /^(Insert|KP_Insert)\+(.+)$/.exec(k);
    if (m) execFileSync('xdotool', ['keydown', m[1], 'key', '--clearmodifiers', m[2], 'keyup', m[1]]);
    else execFileSync('xdotool', ['key', '--clearmodifiers', k]);
  }
}

// ---- step boundary ----------------------------------------------------------
// Orca processes a key event, then runs its command ("KEYBOARD EVENT: Handler
// is Go to next heading") from the main loop afterwards, and speaks from
// inside that handler. So a step: press the command's keys; wait until Orca
// has dispatched the handler (or processed the key release, for keys with no
// Orca command such as Tab, which go to the page); then press XF86Launch5 (Orca
// logs it as 'Launch5'), a key in the default X keymap that Chromium ignores
// and Orca has no command for. Orca reaches the sentinel only after the
// handler has returned, so once the log closes the sentinel's release event
// the command is over. A quiet window after that catches speech from
// accessibility events Orca handles asynchronously (focus changes after Tab,
// state changes after Space). Speech logged before the command's first key
// event belongs to the previous step (stray).
const SENTINEL = 'XF86Launch5';
const SENTINEL_NAME = 'Launch5';

async function step(keys, { mode = 'sentinel', quiet = 400, max = 15000, min = 0, first = false } = {}) {
  const stray = readSpeech();
  const start = Date.now();
  const events = [];
  let last = start;
  const drain = () => {
    const fresh = readEvents();
    if (fresh.some((e) => e.kind === 'speech')) last = Date.now();
    events.push(...fresh);
  };
  if (keys) {
    xkeys(keys);
    let releasedAt = null;
    while (Date.now() - start < max) {
      drain();
      const rel = events.findIndex((e) => e.kind === 'key' && e.done && e.phase === 'released' && e.name !== SENTINEL_NAME);
      if (rel >= 0 && !releasedAt) releasedAt = Date.now();
      if (rel >= 0 && events.slice(rel).some((e) => e.kind === 'handler')) break;
      if (releasedAt && Date.now() - releasedAt > 300) break; // no Orca command for this key
      await sleep(20);
    }
  }
  let done = mode === 'quiet';
  if (!done) xkeys(SENTINEL);
  for (;;) {
    drain();
    if (!done && events.some((e) => e.kind === 'key' && e.done && e.phase === 'released' && e.name === SENTINEL_NAME)) {
      done = true;
      last = Math.max(last, Date.now());
    }
    const now = Date.now();
    const spoke = events.some((e) => e.kind === 'speech');
    if (now - start >= max) break;
    if (done && now - start >= min && now - last >= quiet && (spoke || !first || now - start >= 1500)) break;
    await sleep(30);
  }
  // Speech before this command's first key event was caused by something earlier.
  const firstKey = keys ? events.findIndex((e) => e.kind === 'key' && e.name !== SENTINEL_NAME) : -1;
  const speech = (e) => (e.kind === 'speech' ? [{ t: e.t, text: e.text }] : []);
  const before = firstKey < 0 ? [] : events.slice(0, firstKey).flatMap(speech);
  const own = (firstKey < 0 ? events : events.slice(firstKey)).flatMap(speech);
  return { speech: own, stray: [...stray, ...before] };
}

// Wait for Orca to finish what it is doing (no keys involved): used after a
// page load or a programmatic focus change.
async function sync({ quiet = 800, max = 15000 } = {}) {
  return (await step('', { quiet, max })).speech;
}

// ---- Chromium + CDP -------------------------------------------------------
let chrome = null;
const consoleLog = [];
let ws = null;
let msgId = 0;
const pending = new Map();

async function cdpTargets() {
  const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
  return r.json();
}

async function connect() {
  for (let i = 0; i < 600; i++) {
    try {
      const page = (await cdpTargets()).find((t) => t.type === 'page');
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id && pending.has(m.id)) {
            const { res, rej } = pending.get(m.id);
            pending.delete(m.id);
            m.error ? rej(new Error(m.error.message)) : res(m.result);
          }
          // Page errors and console output, for diagnosing pages that fail to render.
          if (m.method === 'Runtime.exceptionThrown') consoleLog.push({ type: 'exception', text: m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text });
          if (m.method === 'Runtime.consoleAPICalled') consoleLog.push({ type: m.params.type, text: m.params.args.map((a) => a.value ?? a.description ?? '').join(' ') });
          if (consoleLog.length > 200) consoleLog.shift();
        };
        return;
      }
    } catch {}
    await sleep(100);
  }
  throw new Error('Chromium DevTools endpoint did not come up');
}

function cdpRaw(method, params = {}, timeout = 30000) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => {
    pending.set(id, { res, rej });
    setTimeout(() => { if (pending.delete(id)) rej(new Error(`${method} timed out`)); }, timeout);
  });
}

// Chromium can swap the page's target (a new renderer after some reloads);
// the old session then answers "Not attached to an active page". Reattach to
// the current page target and retry once.
async function reattach() {
  try { ws?.close(); } catch {}
  await connect();
  await cdpRaw('Page.enable');
  await cdpRaw('Runtime.enable');
}

async function cdp(method, params = {}, timeout = 30000) {
  try { return await cdpRaw(method, params, timeout); }
  catch (e) {
    if (!/not attached|target closed|no session|session with given id/i.test(e.message)) throw e;
    await reattach();
    return cdpRaw(method, params, timeout);
  }
}

async function evaluate(expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}

// Network policy: Chromium sends every request to a dead proxy except the
// allowed origins, so the page can only reach its own origin. `<-loopback>`
// removes Chromium's implicit proxy bypass for localhost.
function launchChrome(allow, url = 'about:blank') {
  const hosts = allow.map((o) => new URL(o).host);
  const args = [
    '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', '--password-store=basic', '--disable-features=Translate,MediaRouter',
    '--force-renderer-accessibility', '--kiosk', '--window-position=0,0', '--window-size=1280,1024',
    `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*', '--user-data-dir=/tmp/chrome',
    '--proxy-server=http://127.0.0.1:9', `--proxy-bypass-list=<-loopback>;${hosts.join(';')}`,
    url,
  ];
  chrome = spawn('chromium', args, { stdio: ['ignore', 'ignore', openSync('/tmp/sr/chrome.log', 'a')] });
}

// Describe the element Orca is on: the DOM selection (Orca's browse-mode
// caret is the document caret, which Chromium mirrors into the selection) and
// document.activeElement (keyboard focus).
const PATH_FN = `(el) => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 12; e = e.parentElement) {
      let s = e.localName;
      if (e.id) { parts.unshift(s + '#' + CSS.escape(e.id)); break; }
      const sib = e.parentElement ? [...e.parentElement.children].filter((c) => c.localName === e.localName) : [];
      if (sib.length > 1) s += ':nth-of-type(' + (sib.indexOf(e) + 1) + ')';
      parts.unshift(s);
    }
    return parts.join(' > ');
  }`;
const ELEMENT_FACTS = `(el) => {
  const path = ${PATH_FN};
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return {
    path: path(el), tag: el.localName, roleAttr: el.getAttribute('role'), type: el.getAttribute('type'),
    href: el.hasAttribute('href'), tabindex: el.getAttribute('tabindex'),
    visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden',
    text: (el.innerText || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 120),
  };
}`;
const DESCRIBE = `(() => {
  const path = ${PATH_FN};
  const info = (el) => el && el.nodeType === 1 ? {
    path: path(el), tag: el.localName, role: el.getAttribute('role'),
    text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 120),
  } : null;
  const sel = document.getSelection();
  let caret = sel && sel.anchorNode;
  if (caret && caret.nodeType !== 1) caret = caret.parentElement;
  const a = document.activeElement;
  return { caret: info(caret), focus: a && a !== document.body ? info(a) : null, url: location.href };
})()`;

// ---- offline page server ---------------------------------------------------
// http://127.0.0.1:PAGE_PORT serves, without any network:
//   /__fx/<file>  local fixtures (bench/sr-fixtures, mounted at /fixtures)
//   anything else from the ACT cache (bench/act/cache, mounted at /act), keyed
//   by sha1 of the original URL, so `cacheOrigin` + path maps back to it.
let cacheOrigin = null;
createServer((req, res) => {
  if (req.url.startsWith('/__fx/')) {
    const name = decodeURIComponent(req.url.slice(6).split('?')[0]).replace(/\.\./g, '');
    const file = `/fixtures/${name}`;
    if (!existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
    return res.end(readFileSync(file));
  }
  const file = cacheOrigin && `/act/${createHash('sha1').update(cacheOrigin + req.url).digest('hex')}`;
  if (!file || !existsSync(file)) { res.writeHead(404); return res.end(); }
  const { status, headers, body } = JSON.parse(readFileSync(file, 'utf8'));
  res.writeHead(status, headers);
  res.end(Buffer.from(body, 'base64'));
}).listen(PAGE_PORT, '127.0.0.1');

// ---- requests --------------------------------------------------------------
let orcaReady = false;
async function waitOrca() {
  if (orcaReady) return;
  for (let i = 0; i < 300; i++) {
    try { execFileSync('pgrep', ['-f', 'orca']); orcaReady = true; break; } catch {}
    await sleep(100);
  }
  // Orca announces itself ("Screen reader on") once it is ready.
  await collect({ min: 500, quiet: 1500, max: 15000, until: /screen reader on/i });
}

const handlers = {
  async open({ url, allow = [], origin }) {
    cacheOrigin = origin ?? null;
    await waitOrca();
    const allowKey = allow.join(' ');
    if (chrome && chrome.allowKey !== allowKey) {
      // The origin allowlist is a launch flag: a new origin needs a new browser.
      chrome.kill();
      await new Promise((r) => chrome.once('exit', r));
      chrome = null;
      ws?.close();
    }
    const t0 = Date.now();
    if (!chrome) {
      // The first page is opened by the browser itself, as a user launching it
      // would: Orca then meets the browser with the document focused. (Starting
      // on about:blank leaves focus in the browser frame, and Orca keeps its
      // browse-mode commands suspended.)
      readSpeech();
      launchChrome([...allow, `http://127.0.0.1:${PAGE_PORT}`], url);
      chrome.allowKey = allowKey;
      await connect();
      await cdp('Page.enable');
      await cdp('Runtime.enable');
      for (let i = 0; i < 400; i++) {
        if ((await evaluate('document.readyState').catch(() => '')) === 'complete') break;
        await sleep(50);
      }
      // Orca sometimes meets the window before its document ("Untitled -
      // Chromium frame") and never picks the document up; one reload, which
      // Orca follows like any page load, makes the first page as reliable as
      // the rest.
      await collect({ first: true, min: 500, quiet: 1500, max: 20000 });
    }
    readSpeech();
    const loaded = new Promise((res) => {
      const prev = ws.onmessage;
      ws.onmessage = (ev) => {
        prev(ev);
        if (JSON.parse(ev.data).method === 'Page.loadEventFired') { ws.onmessage = prev; res(); }
      };
      setTimeout(res, 20000);
    });
    // A navigation that only changes the fragment loads nothing, and Orca then
    // stays on the old document (it went silent on rw-vue's #/login); load it.
    const here = await evaluate('location.href').catch(() => '');
    const sameDoc = here.split('#')[0] === url.split('#')[0];
    if (here !== url) await cdp('Page.navigate', { url }, 60000);
    if (sameDoc) {
      // Reload only once the fragment change has committed, or the old URL reloads.
      for (let i = 0; i < 100 && (await evaluate('location.href').catch(() => '')) !== url; i++) await sleep(50);
      await cdp('Page.reload', { ignoreCache: false }, 60000);
    }
    await loaded;
    // Orca announces the load ("Finished loading <title>.", a page summary) and
    // starts reading the page; the sentinel cuts that reading short.
    const speech = [...await collect({ after: /finished loading/i, min: 500, quiet: 1500, max: 10000 }), ...await sync({ quiet: 800 })];
    return { speech, loadMs: Date.now() - t0, where: await evaluate(DESCRIBE).catch(() => null) };
  },
  // settle.mode 'sentinel' (default): speech up to the F20 echo plus a quiet
  // window; 'quiet': until speech goes quiet (say-all, which any key stops).
  // `stray` is speech that arrived between steps (late async events).
  // settle.mode 'sentinel' (default) or 'quiet' (say-all, which any key
  // press would stop); `stray` is speech caused before this command.
  async press({ keys, settle = {} }) {
    const before = await evaluate(DESCRIBE).catch(() => null);
    const r = await step(keys, settle);
    const where = await evaluate(DESCRIBE).catch(() => null);
    return { speech: r.speech, stray: r.stray, before, where };
  },
  async eval({ expr }) { return { value: await evaluate(expr) }; },
  async console() { return { messages: consoleLog.splice(0) }; },
  async axtree() { return { nodes: (await cdp('Accessibility.getFullAXTree')).nodes }; },
  // Chromium's accessibility tree, reduced to the nodes the cross-checks use,
  // each tied to its DOM element (path), the element's authored role, and
  // whether it has click/key listeners (DOMDebugger, includes inline handlers).
  async facts({ roles }) {
    const { nodes } = await cdp('Accessibility.getFullAXTree');
    const want = new Set(roles);
    const prop = (n, k) => n.properties?.find((p) => p.name === k)?.value?.value;
    const picked = nodes.filter((n) => !n.ignored && n.backendDOMNodeId &&
      (want.has(n.role?.value) || prop(n, 'focusable')));
    const out = [];
    for (const n of picked.slice(0, 600)) {
      try {
        const { object } = await cdp('DOM.resolveNode', { backendNodeId: n.backendDOMNodeId });
        const el = await cdp('Runtime.callFunctionOn', {
          objectId: object.objectId, returnByValue: true,
          functionDeclaration: `function () { return (${ELEMENT_FACTS})(this); }`,
        });
        const { listeners } = await cdp('DOMDebugger.getEventListeners', { objectId: object.objectId });
        await cdp('Runtime.releaseObject', { objectId: object.objectId });
        out.push({
          role: n.role?.value, name: n.name?.value ?? '', level: prop(n, 'level'),
          focusable: !!prop(n, 'focusable'), expanded: prop(n, 'expanded'), checked: prop(n, 'checked'),
          pressed: prop(n, 'pressed'), selected: prop(n, 'selected'), modal: prop(n, 'modal'),
          handlers: [...new Set(listeners.map((l) => l.type))].filter((t) => /^(click|keydown|keyup|keypress|mousedown|mouseup|pointerdown|pointerup)$/.test(t)),
          ...el.result.value,
        });
      } catch {}
    }
    return { nodes: out, total: picked.length };
  },
  async speech({ min = 0, quiet = 300, max = 2000 }) { return { speech: await collect({ min, quiet, max }) }; },
  // Tail of a log under /tmp/sr (orca-debug.log, chrome.log, speech-dispatcher.log, ...).
  async log({ name, bytes = 20000, grep }) {
    const f = `/tmp/sr/${String(name).replace(/[^\w.-]/g, '')}`;
    let text = existsSync(f) ? readFileSync(f, 'utf8') : '';
    if (grep) text = text.split('\n').filter((l) => new RegExp(grep, 'i').test(l)).join('\n');
    return { text: text.slice(-bytes) };
  },
  async quit() { try { chrome?.kill(); } catch {} setTimeout(() => process.exit(0), 50); return {}; },
};

out({ ready: true });
const rl = createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on('line', (line) => {
  chain = chain.then(async () => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    try { out({ id: req.id, ok: true, ...(await handlers[req.op](req)) }); }
    catch (e) { out({ id: req.id, ok: false, error: String(e?.stack ?? e) }); }
  });
});
rl.on('close', () => { chain.then(() => { try { chrome?.kill(); } catch {} process.exit(0); }); });
