// Secrets: what counts as one (formats.json, the same list the security engine is built with), and how they are taken
// out of everything that goes to an AI.
//
//   find(text)      the secrets in some text, as the security engine finds them (crate/src/secrets.rs, cases.json)
//   hide(value)     the same text, or anything with text in it, with a word in the place of each secret: `[a GitHub token]`
//   learn(text)     remembers the secrets of a whole file, so that a piece of it, or the bare value elsewhere, is known too
//   learnEnv(dir)   the same for the .env files in a folder
//   restore(value)  puts the secrets back, for text that is written to the disk of the person they belong to
//   sending         fetch, for every client that talks to a model: what goes out goes through hide()
//   outgoing(body)  what it sends, for whoever has to know how long that is
//   keeper()        all of these with a memory of their own, for a server where one process works for many people
//
// One secret has one word while the process runs, so a reader can follow it. No line is added or taken away, and what
// stands beside a secret on its line stays. Known words never leave this process: they are not logged or written down.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const LIST = JSON.parse(readFileSync(new URL('./formats.json', import.meta.url), 'utf8'));
const known = LIST.known.map((k) => ({ ...k, re: new RegExp(k.re, 'gd') }));
const ADDRESS = new RegExp(LIST.address, 'gd'), ASSIGNED = new RegExp(LIST.assigned, 'gid'), DEFAULTS = LIST.defaults.map((d) => new RegExp(d, 'gd'));
/** A number of a line as our texts write it, before the line itself: `  12+`, `     -`, `+`. */
const NUMBER = /^(?:\s*\d{1,7}[+ ]|\s{5}-|[+-])/;
/** Where our texts say which file follows. In a file of settings a value stands as it is, without quotes; in a .env file the name alone says enough. */
const FILE = /^(?:FILE |-- |diff --git |\+\+\+ )(\S+)|^(\S+?)(?: before the change)?, lines \d|^([^\s:]+):\d+[: ]/;
const ENV = /(^|\/)\.env(\.[\w-]+)?$/, SETTINGS = /\.(ya?ml|properties|ini|conf|cfg|toml|tfvars)$|(^|\/)\.env/i;
/** A text given to a name, in code: `signingKey: 'x'`, `const token = "x"`. */
const NAMED = /\b([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?:[:=]|:=|=>)\s*(["'`])([^"'`\s,;?(){}]{12,200})\2/gd;
const VALUE = /^(\s*(?:-\s+|export\s+|ENV\s+)?["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*["']?)([^"'\s#][^"'\s]{3,})["']?\s*$/;

// ---- the same judgement as crate/src/secrets.rs
export function entropy(v) {
  const bytes = Buffer.from(v), n = new Map();
  for (const b of bytes) n.set(b, (n.get(b) || 0) + 1);
  return [...n.values()].reduce((s, c) => s - (c / bytes.length) * Math.log2(c / bytes.length), 0);
}
const placeholder = (v) => { const l = v.toLowerCase(); return LIST.placeholders.some((p) => l.includes(p)) || [...v].every((c) => c === v[0]) || l === 'password' || l.startsWith('akiaiosfodnn7'); };
/** Random enough to be made by a machine, or by somebody who wanted it hard to guess. */
const random = (v) => entropy(v) >= LIST.random.entropy && [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length >= LIST.random.classes && Buffer.byteLength(v) >= LIST.random.length && !v.includes(' ');
/** "password" or "key" when the name of a setting says that it holds one. */
export function setting(name) {
  const n = name.toUpperCase().replaceAll('.', '_'), s = LIST.setting;
  if (s.not.some((x) => n.includes(x))) return null;
  if (s.password.some((x) => n.endsWith(x) || n.includes(`${x}_`))) return 'password';
  return s.key.some((x) => n.includes(x)) ? 'key' : null;
}
/** Text that repeats the name it is given to is a label, not a secret. */
function label(name, value) {
  const letters = (s) => s.replace(/[^A-Za-z0-9]/g, '').toLowerCase(), n = letters(name), v = letters(value), last = letters(value.split(/[/.:]/).at(-1));
  let cut = 0;
  for (let i = name.length - 1; i > 0; i--) if (name[i] === '_' || (/[A-Z]/.test(name[i]) && /[a-z]/.test(name[i - 1]))) { cut = i; break; }
  const stem = letters(name.slice(0, cut));
  return n.includes(v) || (!!last && !/^\d+$/.test(last) && n.includes(last)) || (!!stem && v.includes(stem) && stem.length * 2 > v.length);
}
const body = (s) => s.trim().replace(/^(\\r)+/, '').replace(/^(\\n)+/, '').replace(/^["'+ ]+/, '').match(/^[A-Za-z0-9+/=\-:,]*/)[0].length >= 16;
const secretly = (name, v) => { const l = name.toLowerCase(); return !(label(name, v) || v.startsWith('$') || v.includes(').') || placeholder(v) || LIST.labels.some((w) => l.includes(w)) || l.endsWith('_name') || (l.includes('url') && !v.includes('@'))) && random(v); };

/** The secrets in some text, one for a line: [{ line, column, id, kind, value }]. `id` is '' where only the name and the look of it say so. */
export function find(text) {
  const out = [], lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    if (Buffer.byteLength(l) > 2000) return;
    for (const k of known) {
      const m = [...l.matchAll(k.re)][0];
      if (!m || (k.id === 'private-key' ? !body(l.slice(m.indices[1][1])) && !body(lines[i + 1] ?? '') : placeholder(m[1]))) continue;
      out.push({ line: i + 1, column: m.indices[1][0] + 1, id: k.id, kind: k.kind, value: m[1] });
      return;
    }
    const m = [...l.matchAll(ASSIGNED)][0];
    if (m && secretly(m[1], m[2])) out.push({ line: i + 1, column: m.indices[2][0] + 1, id: '', kind: 'credential', value: m[2] });
  });
  return out;
}

/** Something named, not the thing itself: `AWS_SECRET_NAME`, `window.api_token`, `/run/secrets/db.pem`, `login-password-field`. The security check may ask about it; a reader has to see it. */
const refers = (v) => /^[a-z]+([-_][a-z]+)+$/.test(v) || /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(v) || /^[a-z_$][\w$]{0,24}(\.[a-z_$][\w$]{0,24})+$/i.test(v) || /^(\.{0,2}\/|[A-Z]:\\)[\w.\\/-]+$/i.test(v) && /\.\w{1,5}$/.test(v);

// ---- taking them out
const A = { 'database URL with password': 'a password', credential: 'a secret' };
/** The lines of a private key below its first one, each with the piece of it that is the key: [{ line, from, to }]. */
function* keyLines(lines) {
  for (let i = 0; i < lines.length; i++) {
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(lines[i]) || /-----BEGIN [A-Z ]*PRIVATE KEY-----.*-----END/.test(lines[i])) continue;
    for (let k = i + 1; k < lines.length && !/-----END [A-Z ]*PRIVATE KEY-----/.test(lines[k]); k++) {
      const from = NUMBER.exec(lines[k])?.[0].length ?? 0, m = /[A-Za-z0-9+/=]+(?=(?:\\[rn]|[^A-Za-z0-9+/=])*$)/.exec(lines[k].slice(from));
      if (/^[\s"'`]*[A-Za-z][A-Za-z0-9-]*: /.test(lines[k].slice(from)) || !lines[k].slice(from).trim()) continue;   // `Proc-Type: 4,ENCRYPTED`
      if (!m || (m[0].length < 16 && !lines.slice(k + 1, k + 2).some((x) => x.includes('-----END')))) break;
      yield { line: k, from: from + m.index, to: from + m.index + m[0].length };
    }
  }
}

/** Every text in a value. One that is itself JSON, as a program sends it, is taken apart first: its lines are not ours
 * otherwise. What stands beside a `path` or a `file` is text of that file. */
const through = (v, fn, path) => {
  if (typeof v === 'string') { const inner = /^[{[]/.test(v) ? parsed(v) : null; return inner ? JSON.stringify(through(inner, fn)) : fn(v, path); }
  if (Array.isArray(v)) return v.map((x) => through(x, fn, path));
  if (!v || typeof v !== 'object') return v;
  const here = typeof v.path === 'string' ? v.path : typeof v.file === 'string' ? v.file : path;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'data' && v.type === 'base64' ? x : through(x, fn, here)]));
};
const parsed = (text) => { try { const v = JSON.parse(text); return v && typeof v === 'object' && JSON.stringify(v) === text ? v : null; } catch { return null; } };

/** One memory of secrets: what has which word. */
export function keeper() {
  const words = new Map(), secrets = new Map(), many = new Map();   // a secret -> its word, a word -> its secret, a kind -> how many
  let all = null;                                                   // every secret known by its bare value, longest first
  function wordOf(value, kind) {
    let w = words.get(value);
    if (!w) {
      const what = A[kind] ?? `${/^[AEIOaeio]/.test(kind) || kind.startsWith('npm') ? 'an' : 'a'} ${kind}`, n = (many.get(what) || 0) + 1;
      many.set(what, n);
      w = n === 1 ? `[${what}]` : `[${what}, no. ${n}]`;
      words.set(value, w); secrets.set(w, value);
    }
    return w;
  }
  const bare = new Set();
  const remember = (value, kind) => { if (!words.has(value)) wordOf(value, kind); if (!bare.has(value)) { bare.add(value); all = null; } };

  function hideText(text, path = '') {
    if (text.length < 8) return text;
    if (bare.size) { all ??= new RegExp([...bare].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g'); text = text.replace(all, (v) => words.get(v)); }
    const lines = text.split('\n'), cuts = new Map(), cut = (i, from, to, w) => { if (!cuts.has(i)) cuts.set(i, []); const l = cuts.get(i); if (!l.some((c) => c.from < to && from < c.to)) l.push({ from, to, w }); };
    for (const k of keyLines(lines)) cut(k.line, k.from, k.to, wordOf(lines[k.line].slice(k.from, k.to), 'private key'));
    let file = path;
    lines.forEach((l, i) => {
      const named = FILE.exec(l), here = named?.[3] ?? '';
      if (named && !here) file = named[1] ?? named[2];
      // a key written on one line, its ends as \n
      for (const m of l.matchAll(/-----BEGIN [A-Z ]*PRIVATE KEY-----(.+?)(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gd)) if (body(m[1])) cut(i, ...m.indices[1], wordOf(m[1], 'private key'));
      for (const k of known) if (k.id !== 'private-key') for (const m of l.matchAll(k.re)) if (!placeholder(m[1])) cut(i, ...m.indices[1], wordOf(m[1], k.kind));
      if (l.includes('://')) for (const m of l.matchAll(ADDRESS)) if (!placeholder(m[1]) && /[^a-z]/.test(m[1].replace(/%[0-9A-F]{2}/gi, ''))) cut(i, ...m.indices[1], wordOf(m[1], 'password'));   // (`user:pass@` is a way to write it)
      for (const m of l.matchAll(ASSIGNED)) if (secretly(m[1], m[2]) && !refers(m[2])) cut(i, ...m.indices[2], wordOf(m[2], setting(m[1]) === 'password' ? 'password' : 'credential'));
      // a name that says key, token or password, with a value nobody would write by hand
      for (const m of l.matchAll(NAMED)) if (!/^(\w*_)?key$/i.test(m[1]) && setting(m[1]) && secretly(m[1], m[3]) && /\d/.test(m[3]) && !refers(m[3])) cut(i, ...m.indices[3], wordOf(m[3], setting(m[1]) === 'password' ? 'password' : 'credential'));
      for (const re of DEFAULTS) for (const m of l.matchAll(re)) if (setting(m[1] || m[2] || '') && random(m[4]) && !placeholder(m[4]) && !refers(m[4])) cut(i, ...m.indices[4], wordOf(m[4], 'credential'));
      const at = here ? named[0].length : NUMBER.exec(l)?.[0].length ?? 0, rest = l.slice(at), v = VALUE.exec(rest), path = (here || file).replace(/[,;:]$/, '');
      // NAME=value, as a shell or a container is given it, is plain in any file
      const plain = SETTINGS.test(path) || (v && /^\s*(-\s+|export\s+|ENV\s+)?[A-Z][A-Z0-9_]*=/.test(rest));
      if (v && plain && setting(v[2]) && !placeholder(v[3]) && !label(v[2], v[3]) && !refers(v[3]) && !/^[$!&*]|[(){}]/.test(v[3]) && (ENV.test(path) || (random(v[3]) && /\d/.test(v[3])))) cut(i, at + v[1].length, at + v[1].length + v[3].length, wordOf(v[3], setting(v[2]) === 'password' ? 'password' : 'credential'));
    });
    if (!cuts.size) return text;
    // the same value once more, where nothing beside it says what it is: a test that looks for it, a comment. (Not a plain word: `postgres` is one too.)
    const again = new Set();
    for (const [i, l] of cuts) for (const c of l) { const v = lines[i].slice(c.from, c.to); if (v.length >= 8 && /[^a-z]/.test(v)) again.add(v); if (random(v)) remember(v); }
    for (const [i, l] of cuts) for (const c of l.sort((a, b) => b.from - a.from)) lines[i] = lines[i].slice(0, c.from) + c.w + lines[i].slice(c.to);
    let out = lines.join('\n');
    for (const v of again) out = out.replaceAll(v, words.get(v));
    return out;
  }

  /** Text without its secrets; a list or an object with every text in it done. Pictures stay as they are. */
  const hide = (v) => through(v, (t, path) => (t.startsWith('data:image/') ? t : hideText(t, path)));
  /** The secrets put back: only for what stays on this computer. */
  const restore = (v) => through(v, (t) => (secrets.size && t.includes('[a') ? t.replace(/\[an? [^\]\n]{3,60}\]/g, (w) => secrets.get(w) ?? w) : t));

  /** What the whole of a file says about its secrets, for when only a piece of it is shown, or one of them stands elsewhere. */
  function learn(text) {
    if (!text) return;
    const lines = text.split('\n');
    for (const k of keyLines(lines)) { const v = lines[k.line].slice(k.from, k.to); if (v.length >= 16) remember(v, 'private key'); }
    for (const f of find(text)) if (f.id !== 'private-key') remember(f.value, f.kind);
  }

  const seen = new Set();
  /** The settings in the .env files of a folder: their secrets are taken out wherever they stand. An example file has none. */
  function learnEnv(dir) {
    if (seen.has(dir)) return;
    seen.add(dir);
    let files = [];
    try { files = readdirSync(dir).filter((f) => /^\.env(\.[\w-]+)*$/.test(f) && !/example|sample|template|dist$/.test(f)); } catch { return; }
    for (const f of files) try {
      for (const l of readFileSync(join(dir, f), 'utf8').split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(["']?)(.*?)\2\s*$/.exec(l);
        if (!m) continue;
        const pass = [...m[3].matchAll(ADDRESS)][0]?.[1], what = setting(m[1]);
        if (pass && random(pass)) remember(pass, 'password');
        if (what && random(m[3]) && !placeholder(m[3])) remember(m[3], what === 'password' ? 'password' : 'credential');
      }
    } catch { /* unreadable: nothing of it is shown either */ }
  }

  /** A question to a model as it goes out. */
  const outgoing = (body) => JSON.stringify(noted(hide(JSON.parse(body))));
  /** fetch for a client of a model. Bodies are JSON; one that is not is not sent. */
  async function sending(url, init = {}, request = fetch) {
    if (init.body == null) return request(url, init);
    if (typeof init.body !== 'string') throw new Error('only text goes to a model');
    const headers = new Headers(init.headers);
    headers.delete('content-length');
    return request(url, { ...init, headers, body: outgoing(init.body) });
  }
  return { hide, restore, learn, learnEnv, outgoing, sending };
}
/** Known words live as long as the process: right for a program that works for one person, or one company. */
export const { hide, restore, learn, learnEnv, outgoing, sending } = keeper();

/** Told with every question: what the words are. Without it a reader takes them for the text of the file, and calls that a mistake. */
export const NOTE = 'Real secrets were taken out of the code before you got it. Where you read something like [a password], [a GitHub token] or [a secret, no. 2], the file has a real value there that you are not shown; the same words stand for the same value everywhere. Take such a place for what it says it is: a real secret written there, never the text in the brackets. That a value is written in the code may be a mistake; that it reads "[a password]" is none.';
const noted = (q) => {
  if (!q || typeof q !== 'object') return q;
  if (Array.isArray(q.requests)) return { ...q, requests: q.requests.map((r) => ({ ...r, params: noted(r.params) })) };
  if (typeof q.system === 'string') return { ...q, system: `${q.system}\n\n${NOTE}` };
  if (Array.isArray(q.system) && q.system.length) return { ...q, system: q.system.map((s, i) => (i === q.system.length - 1 ? { ...s, text: `${s.text}\n\n${NOTE}` } : s)) };
  if (q.input?.[0]?.role === 'developer' && q.input[0].content?.[0]?.text) { const [first, ...rest] = q.input, [said, ...more] = first.content; return { ...q, input: [{ ...first, content: [{ ...said, text: `${said.text}\n\n${NOTE}` }, ...more] }, ...rest] }; }
  if (typeof q.messages?.[0]?.content === 'string' && q.messages[0].role === 'system') return { ...q, messages: [{ ...q.messages[0], content: `${q.messages[0].content}\n\n${NOTE}` }, ...q.messages.slice(1)] };
  return q;
};
/** A test somebody wrote with a word in it runs with the secret itself (a sign-in with the password from the seed), and comes back as it was written. */
export const proving = (prove) => prove && (async (list) => { const got = await prove(list.map((s) => (s.test ? { ...s, test: restore(s.test) } : s))); return got.map((s, i) => (s.test && list[i] ? { ...s, test: list[i].test } : s)); });
