// Secrets: nothing of a project goes to an AI before somebody said that it is none.
//
// Everything that goes out is hidden first (texts.js): a reader gets it with a number in the place of each text and says,
// by what a text is used for, which may be shown (judge.js). The questions after that show those, and a word in brackets
// for everything else: `[a password]`, `[a hidden text of 24 characters]`. No answer means that it stays hidden, and
// that nothing is sent. What a provider itself publishes about its keys (formats.json), a private key, the password in an
// address and what a request signs in with are facts: they are hidden without asking.
//
//   sending           fetch, for every client that talks to a model: asks, and sends what may be shown
//   ready(value, ask) asks about the texts in it that nobody has judged; out(value) is the value as it may go out
//   pending(value)    the same questions for an agent that calls us, answer(id, json) what it says to one
//   hide(value)       for people and for the disk: the secrets that are known, with a word in the place of each
//   restore(value)    puts them back, for text that is written to the disk of the person they belong to
//   learn(text, path) remembers the keys and the names of a whole file, so that a piece of it is known too
//   graph(links)      who uses a name in other files: a text given to an exported name is judged with that
//   project(dir)      the project the texts are from: its names, its .env files, and where answers are kept
//   unseen(value)     how many texts it hides there because nobody has judged them yet
//   leaving(value)    the door: a whole answer or message, whichever field a text is in, as it may leave for an AI or an agent
//   ours(text)        lines of our own questions: nobody is asked about them
//   counting(add, fn) what asking costs while fn runs
//   outgoing(body)    what sending would send now, for whoever has to know how long that is
//   keeper()          all of these with a memory of their own, for a server where one process works for many people
//   find(text)        the keys of a published form, as the security engine finds them (crate/src/secrets.rs, cases.json)
//   mayKeep, askKeep  may this be written down or shown to people? clean, hidden, or unknown with a sentence (keep.js)
//   secretsIn(path, text)  what was judged to be a secret in a file, with what it is used for
//
// One secret has one word while the process runs, so a reader can follow it. No line is added or taken away, and what
// stands beside a secret on its line stays. Of a file with local settings (.env) no line is shown. Known words never leave this process: they are not logged or written down.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { library, ofGit } from './files.js';
import { followed } from './elsewhere.js';
import { keeping } from './keep.js';
import { ROOM, answered, asking, heard, isQuestion, QUESTION } from './judge.js';
import { Names, namesIn, namesOf, usesOf } from './names.js';
import { MUCH, blockOf, covered, opened, parted as halves, render, source, textsAt, veil } from './piece.js';
import { vouch } from './report.js';
import { all, isOurs, named as ourName, ours, own, put as putIn, say as sayLine, together } from './said.js';
import { prepare } from './statement.js';
import { NUMBER } from './texts.js';

const LIST = JSON.parse(readFileSync(new URL('./formats.json', import.meta.url), 'utf8'));
const ASKED = hash(QUESTION);
const known = LIST.known.map((k) => ({ ...k, re: new RegExp(k.re, 'gd') }));
const ADDRESS = new RegExp(LIST.address, 'gd'), DOCUMENTED = new Set(LIST.documented.map((pieces) => pieces.join('')));
/** Where our texts say which file follows. */
const FILE = /^(?:FILE |-- |diff --git |\+\+\+ )(\S+)|^(\S+?)(?: before the change)?, lines \d|^([^\s:]+):\d+[: ]/;
const NAMES = /^(?:FILE |-- |diff --git |\+\+\+ )|, lines \d|:\d+[: ]/;
/** What a request signs in with, as the web has it (RFC 6750, 7617): `"Bearer ..."` in quotes, or after the name of the header. */
const SIGNED = /(?:["'`]|authorization["']?\s*[:=]\s*["'`]?)(?:Bearer|Basic)\s+([A-Za-z0-9._~+/-]+=*)(?=["'`]|\s*$)/gid;

/** The value is not written here but named: `${DB_PASSWORD}`, `{{token}}`, `$TOKEN`, `%s`. */
const elsewhere = (v) => /^(\$\{[^}]*\}|\$\{\{[^}]*\}\}|\{\{[^}]*\}\}|\$[A-Za-z_]\w*|%[sdv]|<%=?[^%]*%>)+$/.test(v.trim());

/** The keys of a published form in some text, one for a line: [{ line, column, id, kind, value }]. */
export function find(text) {
  const out = [], lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    for (const k of known) {
      const m = [...l.matchAll(k.re)][0];
      // (the first line of a private key alone is what a program looks for: the key has its block below it, or on the same line)
      if (!m || (k.id === 'private-key' ? !ONELINE.test(l) && ![...keyLines(lines.slice(i))].length : DOCUMENTED.has(m[1]))) continue;
      out.push({ line: i + 1, column: m.indices[1][0] + 1, id: k.id, kind: k.kind, value: m[1] });
      return;
    }
  });
  return out;
}

/** The settings in such a file: [[name, value]], each value as programs read it. (One reader ends it at a `#`, another only where a space stands before it: both.) */
function settingsIn(text) {
  const out = new Map(), add = (name, v) => { if (v && !elsewhere(v)) out.set(`${name}\n${v}`, [name, v]); };
  try { for (const [name, v] of Object.entries(parseEnv(text))) add(name, v); } catch { /* read by its lines */ }
  for (const l of text.split('\n')) { const m = /^\s*(?:export\s+)?([\w.-]+)\s*[=:]\s*(.*)$/.exec(l); if (m) add(m[1], m[2].replace(/(?:^|\s+)#.*$/, '').trim().replace(/^(["'`])(.*)\1$/, '$2')); }
  return [...out.values()];
}

// ---- taking them out
/** Any of these texts, the longest first. */
const anyOf = (l) => new RegExp([...l].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
const A = { 'database URL with password': 'a password', credential: 'a secret' }, named = (kind) => `${/^[AEIOaeio]/.test(kind) || kind.startsWith('npm') ? 'an' : 'a'} ${kind}`;
/** The words we put, and nothing else in brackets: what somebody wrote as `[a password: ...]` is a text like any other. */
const ONES = [...new Set(LIST.known.map((k) => A[k.kind] ?? named(k.kind)).concat(['a secret', 'a password', 'a private key', 'a made-up secret', 'a hidden text']))], GONE = '[a line of a file of settings, which is not shown]', VALUE = '[a value of a file of settings, which is not shown]';
const PUT = new RegExp(`\\[(?:(?:${ONES.join('|')})(?: of \\d+ characters)?(?:, no\\. \\d+)?|${GONE.slice(1, -1)}|${VALUE.slice(1, -1)})\\]`, 'g');
/** Files that hold what a computer is set to. Of one that git has, an example for others, the names of the settings are shown, no value and no comment; of any other nothing. */
const LOCAL = /(^|\/)\.env(\.[^/]*)?$/;
/** A private key as its standard writes it (RFC 7468): a first line, lines of base64 alone, a last line. In code each can stand in quotes, with its end written as `\n`; the older form has lines like `Proc-Type: 4,ENCRYPTED` before it. */
const BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/, END = /-----END [A-Z ]*PRIVATE KEY-----/, ONELINE = /-----BEGIN [A-Z ]*PRIVATE KEY-----((?:\\r|\\n|[A-Za-z0-9+/=\s:,-])*[A-Za-z0-9+/=](?:\\r|\\n)*)-----END/;
const BLOCK = /^([\s"'`+]*)([A-Za-z0-9+/]+=*)(?:\\r|\\n|[\s"'`+,;])*$/, HEAD = /^[\s"'`+]*(?:[A-Za-z][A-Za-z0-9-]*: .*|(?:\\r|\\n|[\s"'`+,;])*)$/;
/** The lines of a private key below its first one, each with the piece of it that is the key: [{ line, from, to }]. */
function* keyLines(lines) {
  for (let i = 0; i < lines.length; i++) {
    if (!BEGIN.test(lines[i]) || END.test(lines[i])) continue;
    for (let k = i + 1; k < lines.length && !END.test(lines[k]); k++) {
      const from = NUMBER.exec(lines[k])?.[0].length ?? 0, m = BLOCK.exec(lines[k].slice(from));
      if (!m) { if (HEAD.test(lines[k].slice(from))) continue; break; }
      yield { line: k, from: from + m[1].length, to: from + m[1].length + m[2].length };
    }
  }
}

/** Every text in a value. One that is itself JSON, as a program sends it, is taken apart first: its lines are not ours
 * otherwise, and the name a text stands under in it is one of a file or a request. `tree(inner, name)`: it is looked at as
 * a whole, so that a reader sees what stands beside a text in it. What stands beside a `path` or a `file`
 * is text of that file. */
const through = (v, fn, path, inside = false, name = '', whole = false, tree = null) => {
  if (typeof v === 'string') { const inner = /^[{[]/.test(v) ? parsed(v) : null; return inner ? JSON.stringify(tree ? tree(inner, name) : through(inner, fn, undefined, true, '', whole)) : fn(v, path, inside ? name : '', name); }
  // (a number in an answer is a text of one word: a code to sign in with can be one)
  if (typeof v === 'number' && (whole || inside)) { const got = fn(v, path, inside ? name : '', name); return typeof got === 'string' && got === String(v) ? v : got; }
  if (Array.isArray(v)) return v.map((x) => through(x, fn, path, inside, name, whole, tree));
  if (!v || typeof v !== 'object') return v;
  const here = typeof v.path === 'string' ? v.path : typeof v.file === 'string' ? v.file : path;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [whole || inside ? fn(k, here, '', '', true) : k, k === 'data' && (v.type === 'base64' || v.type === 'image') && BYTES.test(x) ? x : through(x, fn, here, inside, k, whole, tree)]));
};
/** The data of a picture or a PDF, by its first bytes: PNG, JPEG, GIF, WebP, PDF. */
const BYTES = /^(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR|JVBER)[A-Za-z0-9+/=\s]*$/;
const parsed = (text) => { try { const v = JSON.parse(text); return v && typeof v === 'object' && JSON.stringify(v) === text ? v : null; } catch { return null; } };

function hash(v) { return createHash('sha256').update(v).digest('hex').slice(0, 32); }
const AROUND = 25, MANY = 250, AT_ONCE = 8;   // lines of one of our own answers shown around a text in it, texts of one question (a reader with thousands overlooks the plain ones), questions at a time
/** The file the answers are in: named like every other kept answer, so that it goes where they go (cloud/src/runner). */
const KEPT = `${createHash('sha256').update('which texts may be shown').digest('hex')}.json`, MONTH = 30, today = () => Math.floor(Date.now() / 86_400_000);
const spending = new AsyncLocalStorage();
/** What asking about texts costs while `fn` runs: add({ model, usage }, slip) for each question; before({ model, input, output }) says what it can cost at most and gives a slip, lost(slip) that nothing came back. When `before` throws nothing is asked; unsettled(n) says how many texts stay hidden because a second look at them (`verdict`) was not paid for. */
const unpaid = new WeakSet();   // what `before` threw
export const counting = (pays, fn) => spending.run(typeof pays === 'function' ? { add: pays } : pays, fn);
export { all, its, opened, ours, own, reworded, sealed, shape, together, written } from './said.js';
export { failed, vouch, vouched } from './report.js';

/** What is said to a model in a question, in any of the forms there are: fn(text) for each. What it said itself is not among it: it only knows what it was shown. */
function told(q, fn, other) {
  if (Array.isArray(q.requests)) return { requests: q.requests.map(({ params, ...r }) => ({ ...other(r), params: told(params, fn, other) })) };
  const part = (v) => {
    if (typeof v === 'string') return fn(v);
    if (Array.isArray(v)) return v.map(part);
    if (!v || typeof v !== 'object') return v;
    const { text, output, content, ...rest } = v;
    return { ...other(rest), ...(text === undefined ? {} : { text: part(text) }), ...(output === undefined ? {} : { output: part(output) }), ...(content === undefined ? {} : { content: part(content) }) };
  };
  const { system, messages, input, ...rest } = q, said = Object.fromEntries(Object.entries({ system, messages, input }).filter(([, v]) => v));
  return { ...other(rest), ...Object.fromEntries(Object.entries(said).map(([k, v]) => [k, Array.isArray(v) ? v.map((m) => (m.role === 'assistant' ? m : part(m))) : part(v)])) };
}
/** Fields in which a provider's protocol carries its own names, numbers and pictures, as Anthropic and OpenAI describe their requests. */
const PROTOCOL = new Set(['model', 'type', 'role', 'id', 'tool_use_id', 'call_id', 'custom_id', 'previous_response_id', 'prompt_cache_key', 'media_type', 'data', 'signature', 'encrypted_content', 'max_tokens', 'max_output_tokens', 'max_completion_tokens', 'budget_tokens', 'temperature', 'top_p', 'effort', 'ttl', 'stream', 'store']);
/** The names of its other fields. What stands in them is looked at. */
const SHAPE = new Set([...PROTOCOL, 'system', 'messages', 'input', 'content', 'text', 'source', 'tools', 'tool_choice', 'name', 'description', 'input_schema', 'parameters', 'function', 'strict', 'metadata', 'output', 'output_config', 'response_format', 'format', 'json_schema', 'schema', 'cache_control', 'thinking', 'reasoning', 'requests', 'params', 'image_url', 'url', 'detail', 'stop_sequences', 'stream_options', 'include_usage', 'instructions', 'service_tier', 'prompt_cache_options', 'prompt_cache_breakpoint', 'mode', 'verbosity', 'betas', 'fallbacks']);
all({ fallbacks: 'default' });
const PICTURE = /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]*$/;
const LARGE = 2_000_000;   // characters: of a longer file nobody knows which lines it has, so every word of it counts

/** The sentences of an answer, a line each. One word alone is none: it says nothing about where it stands. */
export const sentencesOf = (answer, into = new Set()) => { through(answer, (t) => { for (const l of String(t).split('\n')) if (/\S\s+\S/.test(l)) into.add(l.trim()); return t; }); return into; };
/** Where they stand in a line, [[from, to]]. */
function spots(heard, line) {
  const out = [];
  for (const s of heard) for (let i = -1; (i = line.indexOf(s, i + 1)) >= 0;) out.push([i, i + s.length]);
  return out;
}

/** One memory of secrets: what has which word, and which texts may be shown. @param writes whether what is judged is kept for the next run and for others: not what somebody says who calls us */
export function keeper({ writes = true } = {}) {
  const words = new Map(), secrets = new Map(), many = new Map();   // a secret -> its word, a word -> its secret, a kind -> how many
  const judged = new Map(), waiting = new Map(), names = new Names(), files = new Set();  // a place -> { says, is }, a place -> the question it is in, the names of the project, its files
  const roots = [], places = new Set(), passed = new Set();   // the folders of the project, the words of the names of its files, and what went through here already
  let all = null, kept = null, reading = null, spaced = null, inner = null;                      // every key of a published form that was seen, longest first; the file of answers; the names being read
  function wordOf(value, kind) {
    let w = words.get(value);
    // (what was only hidden while nobody had judged it gets the word for what it is)
    if (!w || (w.startsWith('[a hidden text') && !kind.startsWith('hidden text'))) {
      const what = A[kind] ?? named(kind), n = (many.get(what) || 0) + 1;
      many.set(what, n);
      w = n === 1 ? `[${what}]` : `[${what}, no. ${n}]`;
      words.set(value, w); secrets.set(w, value);
    }
    return w;
  }
  const NOTHING = new Set();
  const forms = new Set();                                          // keys of a published form and lines of private keys: known also inside another text
  const remember = (value, kind) => { if (!words.has(value)) wordOf(value, kind); if (!forms.has(value)) { forms.add(value); all = null; } };
  const held = new Map();                                           // any other secret -> { kind, said }: known where it is a text or a word by itself
  const hold = (value, kind, said = null) => { if (!held.has(value) || (said?.says === 'real' && held.get(value).said?.says !== 'real')) held.set(value, { kind, said }); };
  const doubted = new Map();                                       // a text that could be a secret at one place -> what was said of it, and the `key` of that place
  /** Is the text that stands at this place a secret at another one, or could be? */
  const elsewhereToo = (key, value) => held.has(value) || (doubted.has(value) && doubted.get(value).key !== key);
  /** What was said of a place. One that was cleared by somebody who did not know that the very same text is a secret elsewhere has not been judged yet. */
  const saidOfPlace = (key, value) => { const j = judged.get(key); return j?.says === 'none' && !j.knew && elsewhereToo(key, value) ? undefined : j; };
  // ---- what a text is known by, and what is known of it
  let epoch = 0, stamp = 0, follow = null;                         // how often a grammar or a graph came since, how often something was judged, the uses in other files (elsewhere.js)
  const need = new Set(), others = new Map(), readAs = new Map();                    // files whose grammar has to be loaded first, a setting -> where the code reads it
  const place = (p) => { const block = blockOf(p.of, p.a, p.b, { follow, need, epoch, others, settings: readAs }); righted(p.of); return block; };
  /** Once the grammar has read a file, its names are what that says: a word between two tags is none. */
  const right = new WeakSet();
  function righted(v) {
    if (!v.told || !v.path || right.has(v)) return;
    right.add(v);
    const its = namesIn(v.plain, v.path, v.told);
    if (v.names) v.names = its;
    names.right(v.path, its);
  }
  /**
   * The name a text of a file or a message has. An answer belongs to one place in one state of one file, so the name is made
   * of just these: the file, all of its text, where in it the text stands, and what a reader is shown for it, with what
   * is hidden there. Two lines that look alike with every text hidden are two places, and a file that was changed is asked
   * about again where it is shown.
   */
  function keyOf(p) { const block = place(p); return hash([ASKED, p.of.path, p.of.name, (p.of.state ??= hash(p.of.text)), `${p.a} ${p.b} ${p.in ?? ''}`, block ? shownOf(block) : 'too long'].join('\n')); }
  /** What a reader is shown at the first look, and what is hidden in it, as one word. (Which number a secret has here is not a part of it.) */
  function shownOf(block) {
    const one = block.base ?? block, now = `${epoch} ${names.no} ${held.size} ${forms.size}`;
    if (one.shownAt === now) return one.shown;
    const text = render(one, (v, from, to) => [...textsOf(v, from, to).map((t) => ({ a: t.a, b: t.b, put: covered(t) })), ...v.facts.filter((c) => c.a >= from && c.b <= to).map((c) => ({ ...c, put: c.put?.replace(/, no\. \d+\]$/, ']') }))].sort((x, y) => x.a - y.a || y.b - x.b));
    one.shownAt = now;
    return (one.shown = hash([text, ...one.segs.map((s) => (typeof s === 'string' ? s : s.of.text.slice(s.from, s.to)))].join('\n')));
  }
  /** Every text of a file or a message that can be shown to a reader, in some of its characters; what is a fact in it is none. */
  function textsOf(v, from, to) {
    opened(v);
    if (v.only) { v.facts ??= facts(v.lines).map((c) => ({ a: v.starts[c.line] + c.from, b: v.starts[c.line] + c.to, put: c.w })); return v.only.filter((p) => p.a >= from && p.b <= to); }
    righted(v);
    const now = `${epoch} ${names.no} ${held.size} ${forms.size}`;
    if (v.now !== now) { v.now = now; v.texts = []; v.facts = facts(v.lines).map((c) => ({ a: v.starts[c.line] + c.from, b: v.starts[c.line] + c.to, put: c.w })); }
    const out = [];
    for (let i = v.starts.findLastIndex((s) => s <= from); i < v.lines.length && v.starts[i] < to; i++) {
      v.texts[i] ??= textsAt(v, i, isName(v.names ?? NOTHING)).flatMap((p) => parted(p, v.facts)).map((p) => ({ ...p, value: v.text.slice(p.a, p.b), key: undefined }));
      for (const p of v.texts[i]) if (p.a >= from && p.b <= to) out.push(p);
    }
    return out;
  }
  /** What stands beside a fact in the same text is a text of its own. */
  function parted(p, cuts) {
    const out = [];
    let a = p.a;
    const put = (b) => { if (p.of.text.slice(a, b).trim()) out.push(a === p.a && b === p.b ? p : { ...p, from: p.from + a - p.a, to: p.from + b - p.a, a, b }); };
    for (const c of cuts) if (c.a < p.b && p.a < c.b) { if (c.a > a) put(c.a); a = Math.max(a, c.b); }
    if (a < p.b) put(p.b);
    return out;
  }
  /** The texts of a piece, each with its number in it, and which of them were cleared. */
  function textsIn(block) {
    const one = block.base ?? block, now = `${epoch} ${names.no} ${held.size} ${forms.size}`;
    if (one.now !== now) { one.now = now; one.at = null; one.list = one.segs.flatMap((s) => (typeof s === 'string' ? [] : textsOf(s.of, s.from, s.to))).map((p, n) => ({ p, n })); for (const { p } of one.list) p.key ??= keyOf(p); }
    return one;
  }
  function clearIn(block) {
    const one = textsIn(block), at = `${stamp} ${doubted.size}`;
    if (one.at !== at) { one.at = at; one.clear = one.list.filter(({ p }) => isClear(p, p.value)); }
    return one.clear;
  }
  /** Was it cleared? When that was said with others beside it shown (`ns`), for as long as those can be read. */
  function isClear(p, value) {
    const j = saidOfPlace(p.key, value);
    if (j?.says !== 'none') return false;
    if (!j.ns?.length) return true;
    const block = place(p), { list } = block ? textsIn(block) : { list: [] };
    return j.ns.every((n) => list[n] && isClear(list[n].p, list[n].p.value));
  }
  /** Is it one that what stands beside it can tell something of? A word of a comment or a sentence is guessed, and what one field holds has its name. */
  const beside = (p) => !!p.of && (!p.word || p.word === 'text') && !p.each;
  const outOf = ([a, b], v) => ({ p }) => !(p.of === v && p.a >= a && p.b <= b);
  /**
   * What is known of a text: undefined when nobody judged it. What a reader cleared is cleared, and what it called a secret
   * is one, for good: nobody is asked about those again. Where it could not tell, because what would tell it was hidden
   * beside it, the text stays hidden, and is asked about once more (`again`: which of the others are shown) when more of
   * them can be read than it was looked at with (`ns`). So nothing is shown to anybody while a question about it is open,
   * and this ends: each look needs a text beside it that was cleared since.
   */
  function verdict(p, value) {
    const said = saidOfPlace(p.key, value), hidden = { says: 'unsure', is: '' };
    if (!said || KIND[said.says] || !p.of || isClear(p, value)) return said;
    const open = said.says === 'none' ? hidden : said, block = beside(p) && place(p);
    if (!block) return open;
    const can = clearIn(block).filter(outOf(block.quote, p.of)), shows = can.map(({ n }) => n);
    if (shows.every((n) => open.ns?.includes(n))) return open;
    // (with them the piece is longer than what is read with care: like any that is, it stays hidden)
    if (veil(block).length + can.reduce((n, { p }) => n + p.b - p.a, 0) > MUCH) return hidden;
    return { ...hidden, again: shows };
  }
  /** For the reader: the very text that stands here is a secret at another place, or could be one. */
  const elsewhereIs = (v, key) => { const h = held.get(v), j = h ? h.said : elsewhereToo(key, v) ? doubted.get(v) : null; return !h && !j ? null : `${j?.says === 'unsure' ? 'could be a secret' : 'is a secret'} at another place${j?.is ? `: ${j.is.replace(/\s+/g, ' ')}` : h ? `: ${h.kind}` : ''}`; };
  /** Such a secret inside a longer text, `root:...`: where in the line it stands. */
  function within(line, p) {
    if (inner?.size !== held.size) { const l = [...held.keys()].filter((v) => /[\p{L}\p{N}]/u.test(v)); inner = { size: held.size, re: l.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${anyOf(l).source})(?![\\p{L}\\p{N}])`, 'gu') : null }; }
    return inner.re ? [...line.slice(p.from, p.to).matchAll(inner.re)].filter((m) => m[0].length < p.to - p.from).map((m) => [p.from + m.index, p.from + m.index + m[0].length]) : [];
  }
  const fileIs = (f) => { if (files.has(f)) return; files.add(f); places.add(f.toLowerCase()); for (const w of f.toLowerCase().split(/[^\p{L}\p{N}]+/u)) places.add(w); };
  const reads = (path) => { for (const dir of roots) try { const p = join(dir, path), s = p.startsWith(dir + sep) && statSync(p); if (s && s.isFile() && s.size <= LARGE) return { at: s.mtimeMs, text: readFileSync(p, 'utf8').replaceAll('\r\n', '\n') }; } catch { /* not in this one */ } return null; };
  /** A line of a file of settings, from the column where it begins: what of it is hidden. In a file that git has the name of a setting is shown (one the whole file has: a value can go on over lines). */
  const setNames = new Map();
  function setting(path, l, from, line) {
    if (!l.slice(from).trim()) return [];
    if (files.has(path) && !setNames.has(path)) { let n = []; try { n = Object.keys(parseEnv(reads(path)?.text ?? '')); } catch { /* then nothing of it is shown */ } setNames.set(path, new Set(n)); }
    const m = /^(\s*(?:export\s+)?([\w.-]+)\s*=\s*)(.*)$/.exec(l.slice(from));
    if (!m || !setNames.get(path)?.has(m[2])) return [{ line, from, to: l.length, w: GONE }];
    return m[3] ? [{ line, from: from + m[1].length, to: l.length, w: VALUE }] : [];
  }
  const readAt = new Map();                                       // a file -> when it was changed last, as it was read
  /** The whole files. One that nobody has read yet, or that was changed since, is read when a piece of it is not known. */
  const whole = library((path) => {
    for (const dir of path ? roots : []) try { const p = join(dir, path), at = p.startsWith(dir + sep) ? statSync(p).mtimeMs : null; if (at !== null && readAt.get(path) !== at) { readAt.set(path, at); const got = reads(path); if (got) { learn(got.text, path); return got.text; } } } catch { /* not in this one */ }
    return null;
  });
  /** What a word that was put into a sentence of ours may be without having been judged: a name of the project or of a file, or a word the other side said first. */
  const mine = (desk) => (w) => { const x = w.toLowerCase(); return !!desk?.said.has(x) || ((names.has(x) || places.has(x)) && !held.has(w)); };
  // (a name that is a secret somewhere as well, in a .env file or in the code, is asked about like any other word)
  // (and in a text of the code or in a command the place says what a word is: `login('gateway')` has a password there, also where something in the project is called so)
  const isName = (here) => (w, ...[, , , kind]) => { const l = w.toLowerCase(); return kind !== 'text' && (names.has(l) || here.has(l)) && !held.has(w); };

  /** What is hidden without asking: [{ line, from, to, w }]. A word that stands for something already is kept as it is (`w` null). */
  function facts(lines, cuts = []) {
    const cut = (line, from, to, w, form = false, what = 'a private key') => { if (!cuts.some((c) => c.line === line && c.from < to && from < c.to)) cuts.push({ line, from, to, w, form, what }); };
    lines.forEach((l, i) => { if (l.includes('[a')) for (const m of l.matchAll(PUT)) cut(i, m.index, m.index + m[0].length, null); });
    for (const k of keyLines(lines)) cut(k.line, k.from, k.to, wordOf(lines[k.line].slice(k.from, k.to), 'private key'));
    lines.forEach((l, i) => {
      if (forms.size) { all ??= anyOf(forms); for (const m of l.matchAll(all)) cut(i, m.index, m.index + m[0].length, words.get(m[0]), true); }
      // a key written on one line, its ends as \n
      const one = ONELINE.exec(l);
      if (one) { const from = one.index + one[0].indexOf(one[1], 10); cut(i, from, from + one[1].length, wordOf(one[1], 'private key')); }
      for (const k of known) if (k.id !== 'private-key') for (const m of l.matchAll(k.re)) cut(i, ...m.indices[1], wordOf(m[1], k.kind), k.id !== 'database-url', k.id === 'database-url' ? 'the password in the address of a database' : `a ${k.kind}`);
      if (l.includes('://')) for (const m of l.matchAll(ADDRESS)) if (!elsewhere(m[1])) cut(i, ...m.indices[1], wordOf(m[1], 'password'), false, 'the password in an address');
      for (const m of l.matchAll(SIGNED)) if (!elsewhere(m[1])) cut(i, ...m.indices[1], wordOf(m[1], 'credential'), false, 'what a request signs in with');
    });
    return cuts;
  }

  /** A name of a file can have spaces in it. Which do, git's list says: in a line that names one they are no end of it. */
  const joined = (l) => {
    if (!NAMES.test(l)) return l;
    if (spaced?.of !== files.size) { const list = [...files].filter((f) => /\s/.test(f)); spaced = { of: files.size, re: list.length ? anyOf(list) : null }; }
    return spaced.re ? l.replace(spaced.re, (f) => f.replace(/\s/g, '\u0001')) : l;
  };
  /** The file such a line names: git writes `a/` and `b/` before it. */
  const theFile = (l, f) => (/^(?:diff --git|\+\+\+) /.test(l) && !files.has(f) ? f.replace(/^[ab]\//, '') : f);
  const apart = (name) => name.replaceAll('\u0001', ' ');

  /** One text taken apart: its lines, what is a fact in them, and every other text with the place it is known by. @param desk what leaves is an answer of ours, not a question about code: lines of a file are read as such, any other as a sentence @param open a file with local settings is looked at, for ourselves @param strict no name clears a word @param heard sentences that whoever it goes to said itself (sentencesOf): no news there, where they stand word for word */
  function look(text, path = '', name = '', { desk = null, open = false, strict = false, heard = null } = {}) {
    const lines = text.split('\n'), list = [], gone = [], one = lines.length === 1;
    const named = (path) => path.replace(/(:\d+)?[,;:]?$/, ''), here = (names) => isName(names);
    // what one line of a text or of a request holds: a line of its file, or the piece of one that a report shows
    const line = one && path && (name || desk) ? whole.find(path, lines)[0] ?? whole.cut(path, text, 0, (l) => held.has(l.trim()) || facts([l]).some((c) => c.form)) : null;
    const before = line && NUMBER.exec(text), digits = before && /\d+/.exec(before[0]);
    if (digits && !(Number(digits[0]) <= whole.rows(path))) list.push({ line: 0, from: digits.index, to: digits.index + digits[0].length, word: 'prose', path, of: source({ path: '', text: before[0] + text.slice(before[0].length).replace(/[\p{L}\p{N}]/gu, '_'), name: 'a number before' }), a: digits.index, b: digits.index + digits[0].length });
    if (line) { if (LOCAL.test(path) && line.v) gone.push(...(line.shift ? [{ line: 0, from: 0, to: text.length, w: GONE }] : setting(path, text, 0, 0))); else { list.push(...whole.pieces(line, text.length, here).map((p) => ({ ...p, line: 0 }))); if (line.v) for (const c of facts([line.v.lines[line.i]])) { const from = Math.max(0, c.from + line.shift), to = Math.min(text.length, c.to + line.shift); if (from < to) gone.push({ ...c, line: 0, from, to }); } } }
    else if (one && name && !desk && !/[^\s:=@][\s:=@]+[^\s:=@]/.test(text.trim())) list.push({ line: 0, from: 0, to: text.length, each: true, path, of: source({ path, text, name, loose: true }), a: 0, b: text.length });
    else {
      // each stretch of one file by itself; a line that names its file (`a.js:12 ...`) is one
      const runs = [];
      let file = one && (name || desk) ? '' : path;
      lines.forEach((l, i) => {
        const m = FILE.exec(joined(l)), at = m?.[3] ? m[0].length : 0;
        if (m) file = at ? file : theFile(l, apart(m[1] ?? m[2]));
        const p = named(at ? apart(m[3]) : m ? '' : file), last = runs.at(-1);
        // (a line of ours: it names a file and what we looked at in it)
        if (last && last.path === p && !at && !last.at && !m && !last.named) last.lines.push(l); else runs.push({ path: p, start: i, at, head: m && !at && (whole.knows(named(file)) || files.has(named(file))) && named(file), named: !!m, lines: [l.slice(at)] });
      });
      for (const r of runs) {
        if (LOCAL.test(r.path) && !open && !desk) { r.lines.forEach((l, i) => gone.push(...setting(r.path, lines[r.start + i], r.at || NUMBER.exec(l)?.[0].length || 0, r.start + i))); continue; }
        if (r.head && ofGit(lines[r.start], r.head)) continue;
        const found = r.path ? whole.find(r.path, r.lines) : [];
        found.forEach((f, i) => { if (f?.v && LOCAL.test(r.path) && !open) gone.push(...setting(r.path, lines[r.start + i], r.at || NUMBER.exec(r.lines[i])?.[0].length || 0, r.start + i)); else if (f) list.push(...whole.pieces(f, r.lines[i].length, here).map((p) => ({ ...p, line: r.start + i, from: p.from + r.at, to: p.to + r.at }))); });
        // What is not in its file (a question of ours, a line that was written just now) says nothing by its form: every word of it counts.
        // (a number before a line is that of the line only where it can be: in a file that has so many)
        // (a reader sees where numbers stand, and nothing else of the lines)
        const numbered = source({ path: '', text: r.lines.map((l) => { const n = NUMBER.exec(l)?.[0].length ?? 0; return l.slice(0, n) + l.slice(n).replace(/[\p{L}\p{N}]/gu, '_'); }).join('\n'), name: 'a number before' });
        r.lines.forEach((l, i) => { const m = NUMBER.exec(l), n = m && /\d+/.exec(m[0]); if (n && !(r.path && Number(n[0]) <= whole.rows(r.path))) list.push({ line: r.start + i, from: r.at + n.index, to: r.at + n.index + n[0].length, word: 'prose', path: r.path, of: numbered, a: opened(numbered).starts[i] + n.index, b: numbered.starts[i] + n.index + n[0].length }); });
        const strange = r.path && !open && (roots.length || whole.has(r.path)), rest = r.lines.map((l, i) => (found[i] ? '' : l)), t = rest.join('\n'), its = desk ? '' : r.path;
        if (!t.trim()) continue;
        const v = opened(source({ path: its, text: t, name, loose: !!strange && !!its }));
        const names = strict && !its ? undefined : r.head || (desk && !its) ? mine(desk) : isName(new Set(strange ? [] : namesIn(v.plain, its, v.told))), known = heard?.size ? (w, l, a, b, kind) => (!held.has(w) && spots(heard, l).some(([x, y]) => x <= a && b <= y)) || !!names?.(w, l, a, b, kind) : names;
        for (const p of v.lines.flatMap((_, i) => textsAt(v, i, known))) list.push({ ...p, line: p.line + r.start, from: p.from + r.at, to: p.to + r.at, path: its });
      }
    }
    const aFile = (l, p) => { if (held.has(l.slice(p.from, p.to))) return false; let { from, to } = p; while (from > 0 && /[^\s"'`(),:;]/.test(l[from - 1])) from--; while (to < l.length && /[^\s"'`(),:;]/.test(l[to])) to++; return files.has(l.slice(from, to).replace(/\.$/, '')); };
    const cuts = facts(lines, gone), rest = [], puts = new Map(), saidOf = (n) => { if (!puts.has(n)) puts.set(n, putIn(lines[n])); return puts.get(n); };
    // (a line that we said ourselves: only what was put into it, `a.js:12` with a name and a number of ours is a name)
    for (const p of list.flatMap((p) => { const said = saidOf(p.line); return !said ? [p] : said.filter(([a, b]) => a < p.to && p.from < b).map(([a, b]) => { const from = Math.max(a, p.from), to = Math.min(b, p.to); return { ...p, from, to, a: p.a + from - p.from, b: p.b - p.to + to }; }); })) {
      // (nor the name of a file of the project in it)
      if (saidOf(p.line) && aFile(lines[p.line], p)) continue;
      let from = p.from;
      const put = (to) => { if (lines[p.line].slice(from, to).trim()) { rest.push({ ...p, from, to, a: p.a + from - p.from, b: p.b - p.to + to }); } };
      for (const c of cuts.filter((c) => c.line === p.line && c.from < p.to && p.from < c.to).sort((a, b) => a.from - b.from)) { if (c.from > from) put(c.from); from = Math.max(from, c.to); }
      if (from < p.to) put(p.to);
    }
    // (of a message only these are hidden: the rest of it is ours, or names of the project)
    for (const [of, l] of Map.groupBy(rest.filter((p) => p.of && !p.of.at), (p) => p.of)) of.only = l.map((p) => ({ ...p, value: p.value ?? lines[p.line].slice(p.from, p.to) })).sort((x, y) => x.a - y.a || y.b - x.b);
    for (const p of rest) p.key = keyOf(p);
    for (const { of } of rest) of?.only?.forEach((p) => { p.key ??= keyOf(p); });
    // A text that is known as a secret elsewhere, inside a longer one that was cleared here, is a place of its own: whoever cleared the whole did not know of it.
    for (const p of [...rest]) if (judged.get(p.key)?.says === 'none') for (const [from, to] of within(lines[p.line], p)) if (!cuts.some((c) => c.line === p.line && c.from < to && from < c.to)) { const q = { ...p, from, to, a: p.a + from - p.from, b: p.a + to - p.from, value: undefined, word: p.word ?? 'text', in: `${from - p.from} ${to - from}` }; rest.push({ ...q, key: keyOf(q) }); }
    return { lines, cuts, list: rest.sort((a, b) => a.line - b.line || a.from - b.from || b.to - a.to) };
  }

  const KIND = { real: 'secret', example: 'made-up secret' };
  /** @param out for an AI: what nobody cleared is hidden as well */
  function hideText(text, path = '', name = '', out = true, how = {}) {
    if (!text.trim()) return text;
    const { lines, cuts, list } = look(text, path, name, how), marks = [...cuts];
    for (const p of list) {
      const value = p.value ?? lines[p.line].slice(p.from, p.to), j = verdict(p, value);
      if (j?.says === 'none') continue;
      const kind = held.get(value)?.kind || KIND[j?.says];
      if (kind || out) marks.push({ ...p, w: wordOf(value, kind ?? `hidden text of ${value.length} characters`) }); else for (const [from, to] of within(lines[p.line], p)) { const v = lines[p.line].slice(from, to); marks.push({ line: p.line, from, to, w: wordOf(v, held.get(v).kind) }); }
    }
    for (const [n, l] of Map.groupBy(marks.filter((m) => m.w), (m) => m.line)) {
      const was = lines[n], put = putIn(was);
      let now = '', at = 0;
      const moved = [];   // (a sentence of ours is still one with a word in the place of what was put in)
      for (const m of l.sort((a, b) => a.from - b.from)) { now += was.slice(at, m.from); moved.push([m, now.length]); now += m.w; at = m.to; }
      now += was.slice(at);
      const to = (x, end) => { let by = 0; for (const [m, where] of moved) { if (m.to <= x) by = where + m.w.length - m.to; else if (m.from < x) return end ? where + m.w.length : where; } return x + by; };
      lines[n] = put ? sayLine(now, put.map(([a, b]) => [to(a, false), to(b, true)])) : now;
    }
    return lines.join('\n');
  }
  const done = (v, out, heard = null) => through(v, (t, path, name) => (PICTURE.test(t) ? t : hideText(String(t), path, name, out, { heard })), undefined, false, '', false, out ? (inner, name) => treeOf(inner, name).value : null);
  /** JSON in a text that goes out: what nobody cleared is hidden, names of fields too. */
  const treeOf = (inner, name) => view(inner, { name, word: (v) => wordOf(v, `hidden text of ${v.length} characters`) }, { clean: new Map(), barred: [] });

  /** For people and for the disk: without the secrets that are known. Pictures stay as they are. */
  const hide = (v) => done(v, false);
  /** For an AI: without everything that nobody said may be shown. @param as the field it is going to stand in, when the door follows @param heard sentencesOf() the one it goes to, what it said itself */
  const out = (v, as = '', heard = null) => { const got = done(v, true, heard); through(got, (t, path, field, name) => pass(t, name), undefined, false, as); return got; };
  const pass = (t, name = '') => { passed.add(went(t, name)); return t; };
  /** What went out as the text of this field. Under another name the same word can be a password. */
  const went = (t, name) => hash(`${name}\n${t}`);
  /** Our own words before a text that goes out, as one message: the "text" of it in the protocol of a coding agent. */
  const say = (head, text, heard = null) => pass(pass(`${head}\n\n${passed.has(went(text, '')) ? text : out(text, '', heard)}`), 'text');
  /** What the other side said itself: its own words are no news to it. */
  function deskFor(said) {
    const words = new Set();
    through(said ?? '', (t) => { for (const w of t.toLowerCase().split(/[\s"'`<>()[\]{},;=:/@]+/)) if (w) words.add(w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')); return t; });
    return { said: words };
  }
  /** Every text of an answer of ours that has to be looked at at the door: fn(text, path, name) gives what is put in its place. Not among them: a field whose value we wrote ourselves, and the names of such fields. */
  const texts = (v, desk, { keep = NOTHING, shape = NOTHING }, fn) => through(v, (t, path, name, field, key) => (keep.has(field) || !String(t).trim() || PICTURE.test(t) || (!key && passed.has(went(t, field))) || (key ? ourName(t) || shape.has(t) : isOurs(field, t)) ? t : fn(t, path, name)), undefined, false, '', true);
  pass(QUESTION);
  /** The door. @param at `keep` and `shape`: fields of the protocol it is sent by, and the names of its fields; `said`: what the other side sent us: its own words */
  function leaving(value, at = {}) { const desk = deskFor(at.said); return texts(value, desk, at, (t, path, name) => hideText(String(t), path, name, true, { desk })); }
  /** How many texts of such an answer are hidden only because nobody has judged them. */
  const unseen = async (value, at) => { await reading; return new Set((await loaded(() => gather(value, { ...at, door: true }))).open).size; };
  /** The secrets put back: only for what stays on this computer. */
  const restore = (v) => through(v, (t) => (secrets.size && t.includes('[a') ? t.replace(PUT, (w) => secrets.get(w) ?? w) : t));

  /** The settings the code asks for by name come first: what stands in them is known everywhere after that. */
  async function first(ask) {
    await reading;
    if (env.length) { await settled(() => gather(env, OPEN), ask); for (const e of env.splice(0)) learnPlaces(e.path, e.content); }
  }
  /** Asks about every text in a value that nobody judged yet. @param ask (text) => { json, model, usage } */
  async function ready(value, ask, at = null) {
    await first(ask);
    // (what is learned meanwhile can make a new text of several words)
    await settled(() => gather(value, at), ask);
  }
  /**
   * Asks until a round has cleared nothing that would show a text beside it in another light: then every answer was given to
   * just what stands there now (`verdict` says why that comes to an end). Whoever pays can stop it before that: then what is
   * not settled stays hidden, and that is said.
   */
  async function settled(see, ask) {
    for (;;) {
      const got = await loaded(see);
      try { if (!await asked(got, ask)) return; } catch (e) {
        if (!unpaid.has(e) || !got.open.every((k) => judged.has(k))) throw e;
        spending.getStore()?.unsettled?.(new Set(got.open).size);
        return;
      }
    }
  }
  /** What there is to ask, once the grammars are there for the files in it. */
  async function loaded(see) {
    // (what somebody looked at without waiting was read without its grammar: that is no way to ask about it)
    if (need.size) epoch++;
    for (;;) {
      need.clear();
      const no = names.no, got = see(), files = [...need].filter((f) => typeof f === 'string'), asked = [...need].filter((f) => f.name);
      need.clear();
      if (!files.length && !asked.length && no === names.no) return got;
      for (const f of files) await prepare(f);
      // (which files have a name in them, all of one graph in one search)
      for (const [by, l] of Map.groupBy(asked, (n) => n.by)) { const found = await by.having([...new Set(l.map((n) => n.name))]).catch(() => null); for (const { name } of l) by.words.set(name, found?.get(name) ?? (found ? new Set() : null)); }
      epoch++;
    }
  }
  /** What there is to ask about a value: `open` places nobody judged, and `sheets` with those nobody is being asked about yet. */
  function gather(value, at = null) {
    const open = [], parts = [], seen = new Set(), desk = at?.door ? deskFor(at.said) : null, how = { desk, open: !!at?.open, heard: at?.heard ?? null };
    const tree = (inner, name = '') => { const got = treeOf(inner, name); partsOf(got, '', name, open, parts); return inner; };
    const every = (fn) => (desk ? texts(value, desk, at, fn) : through(value, (t, path, name) => (String(t).trim() && !PICTURE.test(t) ? fn(t, path, name) : t), undefined, false, '', false, tree));
    every((t, path = '', name = '') => { const got = look(String(t), path, name, how); piecesFor(got, name, open, parts, seen); return t; });
    return { open, sheets: sheetsOf(parts) };
  }
  /** (The name above a text can be a secret itself: it is told when it is ours or a name of the project. Without it nobody can tell what one word under it is.) */
  const nameTold = (name, sure = false) => (sure || !name || ourName(name) || isName(NOTHING)(name) ? name : 'a field');
  /** The pieces of a file or a message that hold something nobody judged, or not with what stands beside it: each once, with a number for every text in it that is asked about. */
  function piecesFor({ lines, list }, name, open, parts, seen, sure = false) {
    const told = nameTold(name, sure), groups = new Map();
    for (const p of list) {
      const value = p.value ?? lines[p.line].slice(p.from, p.to), j = verdict(p, value);
      if (j && !j.again) { j.day = today(); continue; }
      open.push(p.key);
      const block = place(p);
      if (!block || p.wait || (p.each && told !== name) || waiting.has(p.key)) continue;
      const looked = j && { ns: j.again }, one = `${p.key} ${looked?.ns ?? ''}`;
      if (seen.has(one)) continue;
      seen.add(one);
      const id = `${epoch} ${p.of.path} ${block.id}${j ? ` ${block.quote}` : ''}`;
      (groups.get(id) ?? groups.set(id, { block, p, looked, asks: [] }).get(id)).asks.push({ ...p, value });
    }
    for (const { block, p, looked, asks } of groups.values()) for (let n = 0; n < asks.length; n += MANY) {
      const some = asks.slice(n, n + MANY).sort((x, y) => x.a - y.a), numbers = new Map(), part = { path: p.of.path, name: told, asks: [], notes: [] }, shown = new Set(looked ? textsIn(block).list.filter(({ n }) => looked.ns.includes(n)).map(({ p }) => p) : []);
      const [head, body] = halves(block).map((half) => render(half, (v, from, to) => {
        const mine = some.filter((x) => x.of === v && x.a >= from && x.b <= to);
        return [...mine, ...textsOf(v, from, to).filter((x) => !mine.some((y) => y.a < x.b && x.a < y.b)), ...v.facts.filter((c) => c.a >= from && c.b <= to)].map((x) => {
          if (x.put !== undefined) return x;
          if (!mine.includes(x)) return { a: x.a, b: x.b, put: shown.has(x) || (block.shows && x.value === block.shows) ? null : covered(x) };
          // (a word that stands for itself has to be guessed: by its kind a password that somebody noted down looks like any other. In a text of the code its kind decides, and what a field holds is answered for one by one)
          const word = x.each ? '?' : x.word && (x.word === 'text' && x.path ? '?' : '!');
          if (!numbers.has(x)) { const is = elsewhereIs(x.value, x.key); numbers.set(x, part.asks.length); part.asks.push([x.key, x.value, word, x.path || p.of.path, null, is, looked]); if (is) part.notes.push(`(number \u0001${numbers.get(x)}: the very same text ${is})\n`); }
          return { a: x.a, b: x.b, put: `[${word || ''}\u0001${numbers.get(x)}: ${x.b - x.a}]` };
        }).sort((x, y) => x.a - y.a || (x.b - x.a) - (y.b - y.a));
      }));
      part.head = head; part.text = `${body}\n${part.notes.join('')}`;
      if (part.asks.length) parts.push(part);
    }
  }
  /** The stretches of one of our own answers that hold something nobody judged: each piece of `list` is shown, asked about, or has a word (`put`) in its place; `wait`: not yet. @param sure whoever called us chose the name */
  function partsOf(got, path, name, open, parts, sure = false) {
    const told = nameTold(name, sure);
    const { lines, cuts, list } = got, fresh = list.filter((p) => !p.put && !saidOfPlace(p.key, p.value ?? lines[p.line].slice(p.from, p.to)) && (open.push(p.key), !p.wait && !(p.each && told !== name) && !waiting.has(p.key)));
    if (!fresh.length) return;
    const near = new Set(fresh.flatMap((p) => Array.from({ length: 2 * AROUND + 1 }, (_, i) => p.line - AROUND + i))), marks = cuts.filter((c) => c.w).map((c) => ({ ...c, put: c.w }));
    for (const p of list) {
      if (p.put) { marks.push(p); continue; }
      const v = p.value ?? lines[p.line].slice(p.from, p.to), j = saidOfPlace(p.key, v);
      if (j) j.day = today();
      if (j?.says === 'none') continue;
      marks.push(j ? { ...p, put: held.has(v) ? wordOf(v, held.get(v).kind) : `[a ${KIND[j.says] ?? 'hidden text'}]` } : { ...p, ask: fresh.includes(p) });
    }
    // (what a piece is of: the first file in it, when a line of nobody's stands above that)
    const pathFrom = (i) => { let end = i; while (near.has(end + 1)) end++; return list.find((p) => p.line >= i && p.line <= end && p.path)?.path || path; };
    let last = -2, part = null;
    const close = () => { if (part) { part.text += part.notes.join(''); parts.push(part); } part = null; };
    lines.forEach((l, i) => {
      if (!near.has(i)) return;
      if (last !== i - 1 || part.text.length > MUCH / 4 || part.asks.length > MANY / 4) { close(); part = { path: pathFrom(i), name: told, more: last === i - 1, text: '', notes: [], asks: [] }; }
      last = i;
      // (a word that stands for itself has to be guessed: by its kind a password that somebody noted down looks like any other. In a text of the code its kind decides, and what a field holds is answered for one by one)
      let s = '', at = 0;
      for (const m of marks.filter((m) => m.line === i).sort((a, b) => a.from - b.from)) {
        s += l.slice(at, m.from); at = m.to;
        if (m.put) s += m.put; else if (m.ask) { const word = m.each ? '?' : m.word && (m.word === 'text' && (m.path || path) ? '?' : '!'); s += `[${word || ''}\u0001${part.asks.length}: ${m.to - m.from}]`; part.asks.push([m.key, m.value ?? l.slice(m.from, m.to), word, m.path || path, `${parts.length} ${i}`]); } else s += '[a hidden text]';
      }
      part.text += `${s}${l.slice(at)}\n`;
      part.asks.forEach((a, n) => { if (a.length === 5) { const is = elsewhereIs(a[1], a[0]); a.push(is); if (is) part.notes.push(`(number \u0001${n}: the very same text ${is})\n`); } });
    });
    close();
  }
  function sheetsOf(parts) {
    // questions of a size that is read with care, each part once
    const sheets = [];
    for (const p of parts.filter((p) => p.asks.length)) { const long = p.text.length + (p.head?.length ?? 0); if (!sheets.length || sheets.at(-1).size + long > MUCH || sheets.at(-1).keys.length + p.asks.length > MANY) sheets.push({ size: 0, keys: [], values: [], paths: [], lines: [], words: new Set(), noted: new Map(), knew: new Set(), saws: [], text: [] }); const s = sheets.at(-1);  const numbers = new Map(); const number = (n) => { if (numbers.has(n)) return numbers.get(n); s.keys.push(p.asks[n][0]); s.values.push(p.asks[n][1]); s.paths.push(p.asks[n][3]); s.lines.push(p.asks[n][4]); s.saws.push(p.asks[n][6] ?? null); if (p.asks[n][2] === '?') s.words.add(s.keys.length); if (p.asks[n][2] === '!') s.noted.set(s.keys.length, p.asks[n][1]); if (p.asks[n][5]) s.knew.add(s.keys.length); numbers.set(n, s.keys.length); return s.keys.length; };
      // (the numbers are ours, also for whoever looks at the question again: a secret can be `2`)
      const head = ours`## ${p.more ? own('further down in ') : ''}${p.name ? ours`the value of ${p.name}` : p.path || own('a message')}`; const next = !p.more && s.head === head, same = next && !!p.head && s.top === p.head; s.size += same ? p.text.length : long; s.text.push(ours`${next ? own(same ? '-- in the same' : '--') : head}\n${together(`${same ? '' : p.head ?? ''}${p.text}`.split(/(\[[?!]?\u0001\d+: \d+\])/).map((t, i) => { const w = t.replace(/\u0001(\d+)/g, (_, n) => number(n)); return i % 2 ? own(w) : w; }))}`); s.head = head; s.top = p.head; }
    return sheets;
  }
  const again = new Set();   // places that were asked about a second time
  /** What a reader said to a sheet. */
  function take(s, json) {
    const got = answered(json, s.keys.length, s.words, s.noted);
    s.keys.forEach((k, i) => {
      const j = got.get(i + 1), v = s.values[i];
      // (where a secret was found is kept, so that the next run finds its value there again: the value itself is not)
      const could = j.says === 'unsure' && !j.left && !s.noted.has(i + 1), was = judged.get(k);
      // (in a long list of texts of one length many stand at the same place, as far as a place can be told: what hides one hides all)
      const looked = s.saws[i];
      if (!looked && j.says === 'none' && was && was.says !== 'none') return;
      const knew = s.knew.has(i + 1), where = KIND[j.says] || could ? { path: s.paths[i] } : {};
      // (of a text that is in no file, and of a file with local settings, the name is made of little more than the text: it stays in this process)
      judged.set(k, { ...j, ...(looked ?? {}), ...where, ...(knew ? { knew } : {}), ...(!s.paths[i] || LOCAL.test(s.paths[i]) ? { here: true } : {}) });
      if (j.says === 'none' && doubted.get(v)?.key === k) doubted.delete(v);
      if (KIND[j.says]) hold(v, KIND[j.says], j); else if (could) doubted.set(v, { ...j, key: k });
    });
    // (in an answer of ours: what beside it would tell what a text is can have been hidden too, `{ "user": "[1: 5]", "is": "[2: 6]" }`. Once that is shown, it is asked about again)
    const shows = new Set(s.keys.flatMap((k, i) => (s.lines[i] && judged.get(k)?.says === 'none' ? [s.lines[i]] : [])));
    s.keys.forEach((k, i) => { if (s.lines[i] && judged.get(k)?.says === 'unsure' && !s.noted.has(i + 1) && shows.has(s.lines[i]) && !again.has(k)) { again.add(k); judged.delete(k); } });
    stamp++;
    store();
  }
  async function asked({ open, sheets }, ask) {
    const line = [];
    let busy = 0;
    const turn = async (fn) => { if (busy >= AT_ONCE) await new Promise((go) => line.push(go)); else busy++; try { return await fn(); } finally { if (line.length) line.shift()(); else busy--; } };
    for (const s of sheets) {
      const work = turn(async () => {
        const r = await ask(pass(s.text.join('\n')));
        if (!r?.json) throw new Error('nobody said which texts of the code are no secrets, so nothing was sent');
        take(s, r.json);
      }).finally(() => { for (const k of s.keys) waiting.delete(k); });
      for (const k of s.keys) waiting.set(k, work);
    }
    const work = [...new Set(open.map((k) => waiting.get(k)).filter(Boolean))];
    await Promise.all(work);
    return work.length > 0;
  }

  // For an agent that calls us and reads with a model of its own: it is asked in our answer, and says it in its next call.
  const sheetsOut = new Map();   // what a question is called -> the sheet
  /** The questions about a value that nobody has answered: [{ id, text }]. */
  async function pending(value, at = null) {
    await reading;
    const from = env.length ? (await loaded(() => gather(env, OPEN))).sheets : [];
    if (env.length && !from.length) for (const e of env.splice(0)) learnPlaces(e.path, e.content);
    return (from.length ? from : (await loaded(() => gather(value, at))).sheets).map((s) => { const text = pass(pass(s.text.join('\n')), 'text'), id = hash(text).slice(0, 12); sheetsOut.set(id, s); return vouch({ id, text }); });
  }
  /** Its answer to one of them; false when there is no such question. That nothing in it is a secret can be so, but a range over everything is what somebody writes who did not look. */
  function answer(id, json) {
    const s = sheetsOut.get(id);
    if (!s) return false;
    const left = new Set(s.keys.keys().map((i) => i + 1).filter((n) => !s.words.has(n) && !s.noted.has(n))), all = left.size;
    for (const m of String(json?.clear ?? '').matchAll(/(\d+)\s*-\s*(\d+)/g)) for (const n of left) if (n >= Number(m[1]) && n <= Number(m[2])) left.delete(n);
    if (all > 1 && !left.size) throw new Error('every number of a question was cleared in ranges. Look at each place, and name the numbers you clear one by one');
    take(s, json); sheetsOut.delete(id); return true;
  }

  /** What was judged to be a secret, or could be one, in a file, and the keys whose form says it: [{ line, column, value, says, is, prose }], `is` what it is used for. Only for whoever reports it: the value is in it. */
  const secretsIn = (path, text) => {
    const { lines, cuts, list } = look(text, path, '', OPEN), at = (p, said) => ({ line: p.line + 1, column: p.from + 1, value: lines[p.line].slice(p.from, p.to), says: said.says, is: said.is, prose: p.word === 'prose' });
    // (a private key is told once, at the first line of its block)
    const block = new Set([...keyLines(lines)].map((k) => k.line));
    const told = cuts.filter((c) => c.w && !(block.has(c.line) && block.has(c.line - 1))).map((c) => at(c, { says: 'real', is: c.what }));
    return [...told, ...list.flatMap((p) => {
      const v = lines[p.line].slice(p.from, p.to), raw = judged.get(p.key), j = isClear(p, v) ? { says: 'none' } : raw?.says === 'none' ? undefined : raw, h = held.get(v)?.said;
      return KIND[j?.says] ? [at(p, j)] : j?.says === 'none' ? [] : h?.says === 'real' ? [at(p, h)] : j?.says === 'unsure' ? [at(p, j)] : h?.says === 'unsure' ? [at(p, h)] : [];
    })].sort((a, b) => a.line - b.line);
  };
  /** The secrets a reader found in a file, and what could be one, by the kept answers: known wherever they stand. */
  function learnPlaces(path, text) {
    const { lines, list } = look(text, path, '', OPEN);
    for (const p of list) { const j = judged.get(p.key), v = lines[p.line].slice(p.from, p.to); if (KIND[j?.says]) hold(v, KIND[j.says], j); else if (j?.says === 'unsure' && j.path && !isClear(p, v)) doubted.set(v, { ...j, key: p.key }); }
  }

  /** What was said of each place is kept beside the other answers (reading/memory.js), without a text in it. What nobody needed for a month makes room. */
  function store() {
    if (!kept || !writes) return;
    try { mkdirSync(join(kept, '..'), { recursive: true }); writeFileSync(kept, JSON.stringify({ places: Object.fromEntries([...judged].filter(([, j]) => !j.left && !j.here).map(([k, j]) => [k, [j.says, j.is.replace(/\s+/g, ' ').slice(0, 120), j.day ?? today(), ...(j.path || j.knew || j.ns ? [j.path ?? '', j.knew ? 1 : 0, j.ns ?? []] : [])]])) })); } catch { /* a read-only folder */ }
  }

  /** What the whole of a file says about its keys, for when only a piece of it is shown, and the names in it. */
  function learn(text, path = '') {
    if (!text) return;
    const lines = text.split('\n');
    // (the last line of a private key is what is left over, and can be two letters)
    const key = [...keyLines(lines)];
    key.forEach((k, i) => (key[i + 1]?.line === k.line + 1 ? remember : hold)(lines[k.line].slice(k.from, k.to), 'private key'));
    for (const c of facts(lines)) if (c.w && !key.some((k) => k.line === c.line)) (c.form ? remember : hold)(lines[c.line].slice(c.from, c.to), 'credential');
    if (path) { fileIs(path); whole.add(path, text); }
    if (!whole.righted(path, text, right)) for (const n of namesIn(text, path)) names.add(n, path || null);
  }

  /** Whoever has the graph of the code open says who uses a name in other files (elsewhere.js). */
  const graph = (links) => { follow = followed(links); follow.having = links.having; follow.words = new Map(); };

  const env = [], OPEN = { open: true };
  let keptAt = 0;
  /** The answers of earlier runs, and of others since it was read last. */
  function answers() {
    let at = 0;
    try { at = statSync(kept).mtimeMs; } catch { return; }
    if (at === keptAt) return;
    keptAt = at;
    try { for (const [k, [says, is, day, path, knew, ns]] of Object.entries(JSON.parse(readFileSync(kept, 'utf8')).places)) if (today() - day < MONTH && !judged.has(k)) judged.set(k, { says, is, day, ...(path ? { path } : {}), ...(knew ? { knew: true } : {}), ...(Array.isArray(ns) && ns.length ? { ns } : {}) }); } catch { return; }
    // where a secret was found before, its value is looked up again
    const found = [...new Set([...judged.values()].map((j) => j.path).filter((p) => p && !LOCAL.test(p)))].map((path) => [path, reads(path)?.text]).filter(([, text]) => text);
    for (const [path, text] of found) learn(text, path);
    // (by the statement each stands in: the grammars of these files have to be there)
    reading = Promise.all([reading, (async () => { for (const [path] of found) await prepare(path); epoch++; for (const [path, text] of found) learnPlaces(path, text); })()]);
  }
  function project(folder) {
    const dir = resolve(folder);
    if (roots.includes(dir)) { answers(); return; }
    roots.push(dir);
    kept = join(dir, '.wrkr', 'readings', KEPT); keptAt = 0;
    answers(); if (keptAt) store();   // (what is too old goes)
    // A file with local settings never leaves, nor do its comments. What the code asks for by name can be read there
    // anyway: those names are asked about, each beside the code that uses it. Any other setting is hidden without asking.
    const settings = async (l) => {
      const set = [...new Set(['', ...l.flatMap((f) => { const at = f.split('/').slice(0, -1); return at.map((_, i) => at.slice(0, i + 1).join('/')); })])].flatMap((d) => { try { return readdirSync(join(dir, d)).filter((f) => LOCAL.test(f)).map((f) => (d ? `${d}/${f}` : f)); } catch { return []; } })
        .flatMap((f) => settingsIn(reads(f)?.text ?? '').map(([name, value]) => [f, name, value]));
      if (!set.length) return;
      const uses = await usesOf(dir, set.map(([, name]) => name));
      for (const [f, name, value] of set) if (uses.has(name) && !value.includes('\n')) { readAs.set(name, uses.get(name)); env.push({ path: f, content: `${name}=${value}` }); } else for (const v of value.split('\n')) if (/[\p{L}\p{N}]/u.test(v)) hold(v.trim(), 'secret', { says: 'unsure', is: 'a setting that no code here asks for by its name' });
    };
    reading = Promise.all([reading, namesOf(dir).then((l) => { for (const [n, f] of l.names.from) names.add(n, f); for (const f of l.files) fileIs(f); for (const w of dir.toLowerCase().split(/[^\p{L}\p{N}]+/u)) places.add(w); return settings(l.files); })]);
  }

  /** What a model said itself holds no text it was not shown, but a key it made up looks like one. */
  const hideAnswers = (q) => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, Array.isArray(v) ? v.map((m) => (m?.role === 'assistant' ? hide(m) : m)) : v]));
  const LINE = { door: true, keep: PROTOCOL, shape: SHAPE };
  /** A question to a model as it goes out. */
  const outgoing = (body) => JSON.stringify(noted(told(hideAnswers(JSON.parse(body)), out, (rest) => leaving(rest, LINE))));
  /** fetch for a client of a model. Bodies are JSON; one that is not is not sent. */
  async function sending(url, init = {}, request = fetch) {
    if (init.body == null) return request(url, init);
    if (typeof init.body !== 'string') throw new Error('only text goes to a model');
    const headers = new Headers(init.headers), q = JSON.parse(init.body), first = q.requests?.[0]?.params ?? q;
    headers.delete('content-length');
    // (one of these questions, asked by somebody else: the texts are out of it already, by this memory)
    if (isQuestion(q.system)) return request(url, { ...init, headers, body: JSON.stringify(told(q, (t) => (passed.has(went(t, '')) || isQuestion(t) ? t : out(t)), (rest) => leaving(rest, LINE))) });
    const ask = async (text) => {
      for (let n = 0; ; n++) {
        const body = JSON.stringify(asking(first, text)), pays = spending.getStore(), slip = await (async () => pays?.before?.({ model: JSON.parse(body).model, input: Buffer.byteLength(body), output: ROOM }))().catch((e) => { if (e && typeof e === 'object') unpaid.add(e); throw e; });
        let r = null, got = null;
        try { r = await request(String(url).replace(/\/(batches|count_tokens|input_tokens)\b.*$/, ''), { ...init, headers, body }); if (r.ok) got = heard(await r.json()); } finally { if (!got) await pays?.lost?.(slip); }
        if (got) { await pays?.add?.({ id: got.id, model: got.model, usage: got.usage }, slip); return got; }
        if (n === 2 || !(r.status === 429 || r.status >= 500)) throw Object.assign(new Error(`nobody said which texts of the code are no secrets (${r.status}), so nothing was sent`), { refused: r.ok || r.status === 429 || r.status >= 500 ? null : r });
        await new Promise((go) => setTimeout(go, 1000 * 2 ** n));
      }
    };
    const said = [], more = [];
    told(q, (text) => { said.push(text); return text; }, (rest) => { more.push(rest); return rest; });
    // (a key that is not taken, a model that is not there: the refusal itself is the answer, in the words of who refused, to each one who waited for this question)
    try { await ready(said, ask); await ready(more, ask, LINE); } catch (e) { if (e.refused) return e.refused.clone(); throw e; }
    return request(url, { ...init, headers, body: outgoing(init.body) });
  }
  const { mayKeep, askKeep, view } = keeping({ look, learn, within, held, wordOf, hash, ASKED, KIND, saidOf: (p, v) => (p.of ? verdict(p, v) : saidOfPlace(p.key, v)), judged: (p) => judged.has(p.key), isName: (w) => { const x = w.toLowerCase(); return !held.has(w) && (names.has(x) || places.has(x) || ourName(w)); },
    async asked(see, ask) { await first(ask); await settled(() => { const got = see(), open = [], parts = [], name = got.name && hideText(got.name, '', '', true, { desk: deskFor('') }); if (got.path) piecesFor(got, name, open, parts, new Set(), true); else partsOf(got, got.path, name, open, parts, true); return { open, sheets: sheetsOf(parts) }; }, ask); } });
  return { hide, restore, learn, graph, project, ready, out, say, leaving, unseen, outgoing, sending, secretsIn, pending, answer, mayKeep, askKeep };
}
ours(QUESTION);
/** Known words live as long as the process: right for a program that works for one person, or one company. */
export const { hide, restore, learn, graph, project, ready, out, say, leaving, unseen, outgoing, sending, secretsIn, pending, answer, mayKeep, askKeep } = keeper();

/** Told with every question: what the words are. Without it a reader takes them for the text of the file, and calls that a mistake. */
export const NOTE = 'Texts were taken out of the code before you got it, so that no secret leaves the project. Where you read something like [a secret], [a password], [a GitHub token] or [a made-up secret, no. 2], the file has a value there that you are not shown; [a hidden text of 24 characters] is one that may be a secret or not, nobody could tell. The same words stand for the same value everywhere. Take such a place for what it says it is, never for the text in the brackets: that a real secret is written in the code may be a mistake; that it reads "[a secret]" is none.';
ours(NOTE);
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
