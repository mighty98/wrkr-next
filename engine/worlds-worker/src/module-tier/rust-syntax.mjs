/**
 * A lexer and an item-level parser for Rust source, enough to prove module
 * boundaries lexically: items (modules, uses, functions, structs, enums,
 * traits, impls, type aliases, macros), signatures and types. Expressions
 * are not parsed; callers scan function bodies token by token.
 *
 * Every token keeps its byte offset and line, so an installer can patch the
 * source text at exact positions without moving any line.
 */

const PUNCT3 = ['..=', '...'];
const PUNCT2 = ['::', '->', '=>', '..'];
const identStart = /[A-Za-z_\u0080-\u{10ffff}]/u;
const identPart = /[A-Za-z0-9_\u0080-\u{10ffff}]/u;

/** Tokens of Rust source: {t: 'id'|'lt'|'num'|'str'|'p', v, s, e, l, el}; comments and whitespace dropped. */
export function lex(text) {
  const tokens = [];
  let at = 0, line = 1;
  const advance = to => { for (let index = at; index < to; index += 1) if (text.charCodeAt(index) === 10) line += 1; at = to; };
  const push = (t, v, start, startLine) => tokens.push({t, v, s: start, e: at, l: startLine, el: line});
  while (at < text.length) {
    const c = text[at], n = text[at + 1];
    if (/\s/u.test(c)) { advance(at + 1); continue; }
    if (c === '/' && n === '/') { const end = text.indexOf('\n', at); advance(end < 0 ? text.length : end); continue; }
    if (c === '/' && n === '*') {
      let depth = 1, index = at + 2;
      while (index < text.length && depth) {
        if (text.startsWith('/*', index)) { depth += 1; index += 2; } else if (text.startsWith('*/', index)) { depth -= 1; index += 2; } else index += 1;
      }
      advance(index);
      continue;
    }
    const start = at, startLine = line;
    // Raw strings r"..", r#".."#, br#".."#, cr#".."#.
    const raw = /^(?:b|c)?r(#*)"/u.exec(text.slice(at, at + 260));
    if (raw && (at === 0 || !identPart.test(text[at - 1]))) {
      const close = '"' + raw[1];
      const end = text.indexOf(close, at + raw[0].length);
      advance(end < 0 ? text.length : end + close.length);
      push('str', text.slice(start, at), start, startLine);
      continue;
    }
    if (c === '"' || ((c === 'b' || c === 'c') && n === '"')) {
      let index = at + (c === '"' ? 1 : 2);
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
      advance(Math.min(index + 1, text.length));
      push('str', text.slice(start, at), start, startLine);
      continue;
    }
    if (c === "'" || (c === 'b' && n === "'")) {
      const from = c === 'b' ? at + 2 : at + 1;
      // A char literal: '\..' or one character then a quote. Otherwise a lifetime or label.
      if (text[from] === '\\') {
        let index = from + 1;
        while (index < text.length && text[index] !== "'") index += 1;
        advance(index + 1);
        push('str', text.slice(start, at), start, startLine);
        continue;
      }
      const codePoint = text.codePointAt(from);
      const width = codePoint > 0xffff ? 2 : 1;
      if (text[from + width] === "'") { advance(from + width + 1); push('str', text.slice(start, at), start, startLine); continue; }
      if (c === "'") {
        let index = at + 1;
        if (text.startsWith('r#', index)) index += 2;
        while (index < text.length && identPart.test(text[index])) index += 1;
        advance(index);
        push('lt', text.slice(start, at), start, startLine);
        continue;
      }
    }
    if (/[0-9]/u.test(c)) {
      let index = at + 1;
      const hex = c === '0' && /[xob]/u.test(n ?? '');
      while (index < text.length) {
        const ch = text[index];
        if (/[0-9A-Za-z_]/u.test(ch)) { if (!hex && (ch === 'e' || ch === 'E') && /[+-]/u.test(text[index + 1] ?? '')) index += 1; index += 1; continue; }
        if (ch === '.' && !hex && /[0-9]/u.test(text[index + 1] ?? '') && !text.slice(start, index).includes('.')) { index += 1; continue; }
        break;
      }
      advance(index);
      push('num', text.slice(start, at), start, startLine);
      continue;
    }
    if (c === 'r' && n === '#' && identStart.test(text[at + 2] ?? '')) {
      let index = at + 2;
      while (index < text.length && identPart.test(text[index])) index += 1;
      advance(index);
      push('id', text.slice(start + 2, at), start, startLine);
      tokens.at(-1).raw = true;
      continue;
    }
    if (identStart.test(c)) {
      let index = at + 1;
      while (index < text.length && identPart.test(text[index])) index += 1;
      advance(index);
      push('id', text.slice(start, at), start, startLine);
      continue;
    }
    const three = text.slice(at, at + 3), two = text.slice(at, at + 2);
    const punct = PUNCT3.includes(three) ? three : PUNCT2.includes(two) ? two : c;
    advance(at + punct.length);
    push('p', punct, start, startLine);
  }
  return tokens;
}

const OPEN = {'(': ')', '[': ']', '{': '}'};
/** Index of the token closing the delimiter at `index`. */
export function matching(tokens, index) {
  const open = tokens[index].v, close = OPEN[open];
  let depth = 0;
  for (let at = index; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.t !== 'p') continue;
    if (token.v === open) depth += 1;
    else if (token.v === close) { depth -= 1; if (!depth) return at; }
  }
  return tokens.length - 1;
}
/** Index of the `>` closing the `<` at `index` (types only: `->` and `=>` are their own tokens). */
export function matchingAngle(tokens, index) {
  let depth = 0;
  for (let at = index; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.t !== 'p') continue;
    if (token.v === '<') depth += 1;
    else if (token.v === '>') { depth -= 1; if (!depth) return at; }
    else if (OPEN[token.v]) at = matching(tokens, at);
    else if (token.v === ';' || token.v === '{') return at - 1;
  }
  return tokens.length - 1;
}
const is = (token, value) => Boolean(token) && token.t !== 'str' && token.v === value;

// ---------------------------------------------------------------------------
// Items.

const KEYWORDS = new Set(['as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'yield']);
export function isKeyword(token) { return token?.t === 'id' && !token.raw && KEYWORDS.has(token.v); }

/**
 * Parses the items between token indexes [from, to). Returns a list of items:
 * {kind, name, attrs, vis, start (first token of the item after its
 * attributes), end (last token), ...kind-specific fields}.
 */
export function parseItems(tokens, from = 0, to = tokens.length) {
  const items = [];
  let at = from;
  while (at < to) {
    const attrs = [];
    while (at < to && is(tokens[at], '#')) {
      const inner = is(tokens[at + 1], '!');
      const open = at + (inner ? 2 : 1);
      if (!is(tokens[open], '[')) break;
      const close = matching(tokens, open);
      if (!inner) attrs.push(attribute(tokens, open + 1, close));
      at = close + 1;
    }
    if (at >= to) break;
    const start = at;
    let vis = null;
    if (is(tokens[at], 'pub')) {
      vis = 'pub';
      at += 1;
      if (is(tokens[at], '(') && /^(?:crate|super|self|in)$/u.test(tokens[at + 1]?.v ?? '')) { vis = 'pub-restricted'; at = matching(tokens, at) + 1; }
    }
    const item = parseItem(tokens, at, to);
    if (!item) { at = Math.max(at + 1, skipItem(tokens, at, to) + 1); continue; }
    items.push({...item, attrs, vis, start});
    at = item.end + 1;
  }
  return items;
}

function skipItem(tokens, at, to) {
  for (let index = at; index < to; index += 1) {
    if (is(tokens[index], ';')) return index;
    if (is(tokens[index], '{')) return matching(tokens, index);
    if (is(tokens[index], '(') || is(tokens[index], '[')) index = matching(tokens, index);
  }
  return to - 1;
}

function attribute(tokens, from, to) {
  const path = [];
  let at = from;
  while (at < to && (tokens[at].t === 'id' || is(tokens[at], '::'))) { if (tokens[at].t === 'id') path.push(tokens[at].v); at += 1; }
  return {path: path.join('::'), from, to, tokens: tokens.slice(from, to)};
}

function parseItem(tokens, at, to) {
  const token = tokens[at];
  if (!token) return null;
  const word = token.t === 'id' && !token.raw ? token.v : null;
  if (word === 'use') { const end = skipItem(tokens, at, to); return {kind: 'use', tree: useTree(tokens, at + 1, end), end, keyword: at}; }
  if (word === 'mod') {
    const name = tokens[at + 1]?.v;
    if (is(tokens[at + 2], ';')) return {kind: 'mod', name, end: at + 2, inline: null};
    if (is(tokens[at + 2], '{')) { const close = matching(tokens, at + 2); return {kind: 'mod', name, end: close, inline: {open: at + 2, close}}; }
    return null;
  }
  if (word === 'extern' && tokens[at + 1]?.v === 'crate') { const end = skipItem(tokens, at, to); return {kind: 'extern-crate', name: tokens[at + 2]?.v, alias: is(tokens[at + 3], 'as') ? tokens[at + 4]?.v : null, end}; }
  if (word === 'macro_rules' && is(tokens[at + 1], '!')) {
    const open = at + 3;
    const close = OPEN[tokens[open]?.v] ? matching(tokens, open) : open;
    return {kind: 'macro', name: tokens[at + 2]?.v, end: is(tokens[close + 1], ';') ? close + 1 : close, body: {open, close}};
  }
  // Qualifiers of fn, trait and impl items.
  let index = at;
  const qualifiers = {};
  while (tokens[index]?.t === 'id' && ['const', 'async', 'unsafe', 'extern', 'default', 'auto', 'safe'].includes(tokens[index].v)) {
    if (tokens[index].v === 'const' && !['fn', 'unsafe', 'async', 'extern'].includes(tokens[index + 1]?.v)) break;
    if (tokens[index].v === 'default' && !['fn', 'unsafe', 'async', 'const', 'impl', 'type'].includes(tokens[index + 1]?.v)) break;
    qualifiers[tokens[index].v] = true;
    index += 1;
    if (tokens[index - 1].v === 'extern' && tokens[index]?.t === 'str') { qualifiers.abi = tokens[index].v; index += 1; }
  }
  const keyword = tokens[index]?.t === 'id' ? tokens[index].v : null;
  if (keyword === 'fn') return {...parseFn(tokens, index, to), qualifiers};
  if (keyword === 'trait') return {...parseTrait(tokens, index, to), qualifiers};
  if (keyword === 'impl') return {...parseImpl(tokens, index, to), qualifiers};
  if (qualifiers.extern && is(tokens[index], '{')) return {kind: 'extern-block', end: matching(tokens, index)};
  if (Object.keys(qualifiers).length) return null;
  if (word === 'struct' || word === 'union') return parseStruct(tokens, at, to);
  if (word === 'enum') return parseEnum(tokens, at, to);
  if (word === 'type') {
    const name = tokens[at + 1]?.v;
    let cursor = at + 2;
    const generics = is(tokens[cursor], '<') ? genericParams(tokens, cursor, matchingAngle(tokens, cursor)) : [];
    if (is(tokens[cursor], '<')) cursor = matchingAngle(tokens, cursor) + 1;
    const end = skipItem(tokens, at, to);
    const equals = tokens.findIndex((item, position) => position >= cursor && position < end && is(item, '='));
    return {kind: 'type', name, generics, type: equals > 0 ? parseType(tokens, equals + 1, end) : null, end};
  }
  if (word === 'const' || word === 'static') return {kind: word, name: tokens[at + 1]?.v === 'mut' ? tokens[at + 2]?.v : tokens[at + 1]?.v, end: skipItem(tokens, at, to)};
  // A macro invocation in item position: path! (...) or path! {...}.
  if (token.t === 'id') {
    let cursor = at;
    while (tokens[cursor]?.t === 'id' && is(tokens[cursor + 1], '::')) cursor += 2;
    if (tokens[cursor]?.t === 'id' && is(tokens[cursor + 1], '!') && OPEN[tokens[cursor + 2]?.v]) {
      const close = matching(tokens, cursor + 2);
      return {kind: 'macro-call', name: tokens[cursor].v, path: tokens.slice(at, cursor + 1).filter(item => item.t === 'id').map(item => item.v), end: is(tokens[close + 1], ';') ? close + 1 : close, body: {open: cursor + 2, close}};
    }
  }
  return null;
}

/** A use tree as a list of {path: [...segments], alias, glob, line}. */
function useTree(tokens, from, to) {
  const out = [];
  const walk = (at, end, prefix) => {
    let path = [...prefix];
    for (let index = at; index < end; index += 1) {
      const token = tokens[index];
      if (token.t === 'id' && token.v !== 'as') path.push(token.v);
      else if (is(token, '*')) { out.push({path, alias: null, glob: true, line: token.l}); path = [...prefix]; }
      else if (is(token, 'as')) { out.push({path, alias: tokens[index + 1]?.v, glob: false, line: token.l}); index += 1; path = [...prefix]; }
      else if (is(token, '{')) { const close = matching(tokens, index); walk(index + 1, close, path); index = close; path = [...prefix]; }
      else if (is(token, ',')) { if (path.length > prefix.length) out.push({path, alias: null, glob: false, line: token.l}); path = [...prefix]; }
    }
    if (path.length > prefix.length) out.push({path, alias: null, glob: false, line: tokens[Math.max(at, end - 1)]?.l});
  };
  walk(from, to, []);
  return out.filter(item => item.path.length).map(item => item.path.at(-1) === 'self' ? {...item, path: item.path.slice(0, -1)} : item);
}

/** Generic parameters between `<` at `open` and `>` at `close`: [{kind: 'lifetime'|'type'|'const', name, bounds}] */
export function genericParams(tokens, open, close) {
  const out = [];
  for (const [from, to] of splitTop(tokens, open + 1, close)) {
    const first = tokens[from];
    if (!first) continue;
    if (first.t === 'lt') out.push({kind: 'lifetime', name: first.v});
    else if (is(first, 'const')) out.push({kind: 'const', name: tokens[from + 1]?.v});
    else {
      const colon = indexOfTop(tokens, from, to, ':');
      const equals = indexOfTop(tokens, from, to, '=');
      out.push({kind: 'type', name: first.v, bounds: colon > 0 ? parseBounds(tokens, colon + 1, equals > 0 ? equals : to) : []});
    }
  }
  return out;
}

/** Comma-separated ranges at nesting depth zero. */
export function splitTop(tokens, from, to) {
  const out = [];
  let start = from, angle = 0;
  for (let index = from; index < to; index += 1) {
    const token = tokens[index];
    if (token.t !== 'p') continue;
    if (OPEN[token.v]) { index = matching(tokens, index); continue; }
    if (token.v === '<') angle += 1;
    else if (token.v === '>') angle -= 1;
    else if (token.v === ',' && angle === 0) { if (index > start) out.push([start, index]); start = index + 1; }
  }
  if (to > start) out.push([start, to]);
  return out;
}
function indexOfTop(tokens, from, to, value) {
  let angle = 0;
  for (let index = from; index < to; index += 1) {
    const token = tokens[index];
    if (token.t !== 'p') continue;
    if (OPEN[token.v]) { index = matching(tokens, index); continue; }
    if (token.v === '<') angle += 1;
    else if (token.v === '>') angle -= 1;
    else if (token.v === value && angle === 0) return index;
  }
  return -1;
}

/** Where clause predicates between [from, to): [{type, bounds}] */
function whereClause(tokens, from, to) {
  return splitTop(tokens, from, to).map(([start, end]) => {
    const colon = indexOfTop(tokens, start, end, ':');
    return colon > 0 ? {type: parseType(tokens, start, colon), bounds: parseBounds(tokens, colon + 1, end)} : null;
  }).filter(Boolean);
}

function parseFn(tokens, at, to) {
  const name = tokens[at + 1]?.v;
  let cursor = at + 2;
  let generics = [];
  if (is(tokens[cursor], '<')) { const close = matchingAngle(tokens, cursor); generics = genericParams(tokens, cursor, close); cursor = close + 1; }
  if (!is(tokens[cursor], '(')) return {kind: 'fn', name, generics, params: [], ret: null, where: [], body: null, fnToken: at, end: skipItem(tokens, at, to), malformed: true};
  const paramsClose = matching(tokens, cursor);
  const params = splitTop(tokens, cursor + 1, paramsClose).map(([from, end]) => param(tokens, from, end));
  cursor = paramsClose + 1;
  let ret = null;
  let stop = cursor;
  while (stop < to && !is(tokens[stop], '{') && !is(tokens[stop], ';') && !is(tokens[stop], 'where')) stop += 1;
  if (is(tokens[cursor], '->')) ret = {from: cursor + 1, to: stop, type: parseType(tokens, cursor + 1, stop)};
  let where = [];
  if (is(tokens[stop], 'where')) {
    let end = stop + 1;
    while (end < to && !is(tokens[end], '{') && !is(tokens[end], ';')) { if (OPEN[tokens[end].v] && tokens[end].t === 'p' && tokens[end].v !== '{') end = matching(tokens, end); end += 1; }
    where = whereClause(tokens, stop + 1, end);
    stop = end;
  }
  if (is(tokens[stop], '{')) { const close = matching(tokens, stop); return {kind: 'fn', name, generics, params, ret, where, body: {open: stop, close}, fnToken: at, end: close}; }
  return {kind: 'fn', name, generics, params, ret, where, body: null, fnToken: at, end: stop};
}

function param(tokens, from, to) {
  let at = from;
  const attrs = [];
  while (is(tokens[at], '#') && is(tokens[at + 1], '[')) { const close = matching(tokens, at + 1); attrs.push(attribute(tokens, at + 2, close)); at = close + 1; }
  // Receivers: self, mut self, &self, &'a mut self, self: Type.
  let cursor = at;
  if (is(tokens[cursor], '&')) { cursor += 1; if (tokens[cursor]?.t === 'lt') cursor += 1; }
  if (is(tokens[cursor], 'mut')) cursor += 1;
  if (is(tokens[cursor], 'self')) return {self: true, from: at, to, borrowed: is(tokens[at], '&'), mutable: tokens.slice(at, cursor).some(token => is(token, 'mut'))};
  const colon = indexOfTop(tokens, at, to, ':');
  if (colon < 0) return {self: false, pattern: null, type: null, from: at, to};
  const patternTokens = tokens.slice(at, colon);
  const simple = patternTokens.length === 1 && patternTokens[0].t === 'id' && !isKeyword(patternTokens[0])
    || (patternTokens.length === 2 && is(patternTokens[0], 'mut') && patternTokens[1].t === 'id' && !isKeyword(patternTokens[1]));
  const binding = simple ? patternTokens.at(-1) : null;
  // A tuple-struct destructuring such as `State(state): State<T>`.
  const wrapper = patternTokens.length >= 4 && patternTokens[0].t === 'id' && is(patternTokens[1], '(') && is(patternTokens.at(-1), ')')
    ? {name: patternTokens[0].v, bindings: patternTokens.slice(2, -1).filter(token => token.t === 'id' && !isKeyword(token)).map(token => token.v)} : null;
  return {self: false, name: binding && binding.v !== '_' ? binding.v : null, raw: binding?.raw ?? false, wrapper, pattern: [at, colon], type: parseType(tokens, colon + 1, to), typeRange: [colon + 1, to], from: at, to};
}

function parseStruct(tokens, at, to) {
  const name = tokens[at + 1]?.v;
  let cursor = at + 2;
  let generics = [];
  if (is(tokens[cursor], '<')) { const close = matchingAngle(tokens, cursor); generics = genericParams(tokens, cursor, close); cursor = close + 1; }
  if (is(tokens[cursor], 'where')) while (cursor < to && !is(tokens[cursor], '{') && !is(tokens[cursor], '(') && !is(tokens[cursor], ';')) cursor += 1;
  if (is(tokens[cursor], ';')) return {kind: 'struct', name, generics, shape: 'unit', fields: [], end: cursor};
  if (is(tokens[cursor], '(')) {
    const close = matching(tokens, cursor);
    const fields = splitTop(tokens, cursor + 1, close).map(([from, end], index) => tupleField(tokens, from, end, index));
    let end = close + 1;
    while (end < to && !is(tokens[end], ';')) end += 1;
    return {kind: 'struct', name, generics, shape: 'tuple', fields, end};
  }
  if (is(tokens[cursor], '{')) {
    const close = matching(tokens, cursor);
    return {kind: 'struct', name, generics, shape: 'named', fields: namedFields(tokens, cursor + 1, close), end: close};
  }
  return null;
}
function fieldAttributes(tokens, from) {
  const attrs = [];
  let at = from;
  while (is(tokens[at], '#') && is(tokens[at + 1], '[')) { const close = matching(tokens, at + 1); attrs.push(attribute(tokens, at + 2, close)); at = close + 1; }
  if (is(tokens[at], 'pub')) { at += 1; if (is(tokens[at], '(')) at = matching(tokens, at) + 1; }
  return {attrs, at};
}
function tupleField(tokens, from, to, index) {
  const {attrs, at} = fieldAttributes(tokens, from);
  return {name: String(index), attrs, type: parseType(tokens, at, to)};
}
function namedFields(tokens, from, to) {
  return splitTop(tokens, from, to).map(([start, end]) => {
    const {attrs, at} = fieldAttributes(tokens, start);
    const colon = indexOfTop(tokens, at, end, ':');
    return colon > at ? {name: tokens[at].v, raw: Boolean(tokens[at].raw), attrs, type: parseType(tokens, colon + 1, end)} : null;
  }).filter(Boolean);
}
function parseEnum(tokens, at, to) {
  const name = tokens[at + 1]?.v;
  let cursor = at + 2;
  let generics = [];
  if (is(tokens[cursor], '<')) { const close = matchingAngle(tokens, cursor); generics = genericParams(tokens, cursor, close); cursor = close + 1; }
  while (cursor < to && !is(tokens[cursor], '{')) cursor += 1;
  if (!is(tokens[cursor], '{')) return null;
  const close = matching(tokens, cursor);
  const variants = splitTop(tokens, cursor + 1, close).map(([start, end]) => {
    const {attrs, at: index} = fieldAttributes(tokens, start);
    const shape = is(tokens[index + 1], '(') ? 'tuple' : is(tokens[index + 1], '{') ? 'named' : 'unit';
    return {name: tokens[index]?.v, attrs, shape, discriminant: shape === 'unit' && is(tokens[index + 1], '='), end};
  }).filter(variant => variant.name);
  return {kind: 'enum', name, generics, variants, end: close};
}

function parseTrait(tokens, at, to) {
  const name = tokens[at + 1]?.v;
  let cursor = at + 2;
  let generics = [];
  if (is(tokens[cursor], '<')) { const close = matchingAngle(tokens, cursor); generics = genericParams(tokens, cursor, close); cursor = close + 1; }
  let supertraits = [];
  let stop = cursor;
  while (stop < to && !is(tokens[stop], '{') && !is(tokens[stop], ';')) stop += 1;
  if (is(tokens[cursor], ':')) {
    const where = tokens.findIndex((token, index) => index > cursor && index < stop && is(token, 'where'));
    supertraits = parseBounds(tokens, cursor + 1, where > 0 ? where : stop);
  }
  if (!is(tokens[stop], '{')) return {kind: 'trait-alias', name, end: stop};
  const close = matching(tokens, stop);
  return {kind: 'trait', name, generics, supertraits, items: parseItems(tokens, stop + 1, close), body: {open: stop, close}, end: close};
}

function parseImpl(tokens, at, to) {
  let cursor = at + 1;
  let generics = [];
  if (is(tokens[cursor], '<')) { const close = matchingAngle(tokens, cursor); generics = genericParams(tokens, cursor, close); cursor = close + 1; }
  let stop = cursor;
  while (stop < to && !is(tokens[stop], '{')) { if (is(tokens[stop], '<')) stop = matchingAngle(tokens, stop); stop += 1; }
  let whereAt = -1;
  for (let index = cursor; index < stop; index += 1) { if (is(tokens[index], '<')) index = matchingAngle(tokens, index); else if (is(tokens[index], 'where')) { whereAt = index; break; } }
  const head = whereAt > 0 ? whereAt : stop;
  let forAt = -1;
  for (let index = cursor; index < head; index += 1) { if (is(tokens[index], '<')) index = matchingAngle(tokens, index); else if (is(tokens[index], 'for') && !is(tokens[index + 1], '<')) { forAt = index; break; } }
  const negative = is(tokens[cursor], '!');
  const trait = forAt > 0 ? parseType(tokens, cursor + (negative ? 1 : 0), forAt) : null;
  const self = parseType(tokens, forAt > 0 ? forAt + 1 : cursor, head);
  const where = whereAt > 0 ? whereClause(tokens, whereAt + 1, stop) : [];
  const close = matching(tokens, stop);
  return {kind: 'impl', generics, trait, negative, selfType: self, where, items: parseItems(tokens, stop + 1, close), body: {open: stop, close}, end: close};
}

// ---------------------------------------------------------------------------
// Types.

/**
 * A type between token indexes [from, to):
 * {kind: 'path', global, segments: [{name, args: [type|{lifetime}|{binding}]}]} |
 * {kind: 'ref', mutable, type} | {kind: 'tuple', items} | {kind: 'array', type} |
 * {kind: 'slice', type} | {kind: 'dyn'|'impl', bounds} | {kind: 'fn'} |
 * {kind: 'pointer'} | {kind: 'never'} | {kind: 'infer'} | {kind: 'qualified'} | {kind: 'unknown'}
 */
export function parseType(tokens, from, to) {
  const state = {at: from};
  const type = typeAt(tokens, state, to);
  return state.at === to ? type : {kind: 'unknown'};
}
function typeAt(tokens, state, to) {
  const token = tokens[state.at];
  if (!token || state.at >= to) return {kind: 'unknown'};
  if (is(token, '&')) {
    state.at += 1;
    if (tokens[state.at]?.t === 'lt') state.at += 1;
    const mutable = is(tokens[state.at], 'mut');
    if (mutable) state.at += 1;
    return {kind: 'ref', mutable, type: typeAt(tokens, state, to)};
  }
  if (is(token, '*')) { state.at = to; return {kind: 'pointer'}; }
  if (is(token, '!')) { state.at += 1; return {kind: 'never'}; }
  if (is(token, '_')) { state.at += 1; return {kind: 'infer'}; }
  if (is(token, '(')) {
    const close = matching(tokens, state.at);
    const parts = splitTop(tokens, state.at + 1, close);
    const items = parts.map(([start, end]) => parseType(tokens, start, end));
    const trailing = is(tokens[close - 1], ',');
    state.at = close + 1;
    return items.length === 1 && !trailing ? items[0] : {kind: 'tuple', items};
  }
  if (is(token, '[')) {
    const close = matching(tokens, state.at);
    const semi = indexOfTop(tokens, state.at + 1, close, ';');
    const inner = parseType(tokens, state.at + 1, semi > 0 ? semi : close);
    state.at = close + 1;
    return semi > 0 ? {kind: 'array', type: inner} : {kind: 'slice', type: inner};
  }
  if (is(token, 'dyn') || is(token, 'impl')) {
    state.at += 1;
    const bounds = parseBounds(tokens, state.at, to);
    state.at = to;
    return {kind: token.v, bounds};
  }
  if (is(token, 'fn') || is(token, 'unsafe') || is(token, 'extern') || is(token, 'for')) { state.at = to; return {kind: 'fn'}; }
  if (is(token, '<')) { state.at = to; return {kind: 'qualified'}; }
  if (token.t === 'id' || is(token, '::')) {
    const path = pathAt(tokens, state, to);
    if (!path) return {kind: 'unknown'};
    // A bare trait object (`Box<Error + Send>` in old code) is not a type we read.
    if (is(tokens[state.at], '+')) { state.at = to; return {kind: 'unknown'}; }
    return path;
  }
  return {kind: 'unknown'};
}
function pathAt(tokens, state, to) {
  const global = is(tokens[state.at], '::');
  if (global) state.at += 1;
  const segments = [];
  while (state.at < to && tokens[state.at]?.t === 'id') {
    const segment = {name: tokens[state.at].v, args: []};
    state.at += 1;
    if (is(tokens[state.at], '::') && is(tokens[state.at + 1], '<')) state.at += 1;
    if (is(tokens[state.at], '<')) {
      const close = matchingAngle(tokens, state.at);
      segment.args = splitTop(tokens, state.at + 1, close).map(([start, end]) => {
        if (tokens[start].t === 'lt') return {lifetime: tokens[start].v};
        if (tokens[start].t === 'id' && is(tokens[start + 1], '=')) return {binding: tokens[start].v, type: parseType(tokens, start + 2, end)};
        if (tokens[start].t === 'num' || is(tokens[start], '{')) return {constant: true};
        return parseType(tokens, start, end);
      });
      state.at = close + 1;
    } else if (is(tokens[state.at], '(') && ['Fn', 'FnMut', 'FnOnce'].includes(segment.name)) {
      state.at = matching(tokens, state.at) + 1;
      if (is(tokens[state.at], '->')) { state.at += 1; typeAt(tokens, state, to); }
      segment.fnSugar = true;
    }
    segments.push(segment);
    if (is(tokens[state.at], '::') && tokens[state.at + 1]?.t === 'id') { state.at += 1; continue; }
    break;
  }
  return segments.length ? {kind: 'path', global, segments} : null;
}
/** Bounds `A + B<..> + 'a + ?Sized` as [{path}|{lifetime}|{maybe}]. */
export function parseBounds(tokens, from, to) {
  const out = [];
  let start = from, angle = 0;
  const flush = end => {
    if (end <= start) return;
    let at = start;
    if (is(tokens[at], '?')) { out.push({maybe: true}); return; }
    if (is(tokens[at], '(')) { out.push(...parseBounds(tokens, at + 1, matching(tokens, at))); return; }
    if (tokens[at].t === 'lt') { out.push({lifetime: tokens[at].v}); return; }
    if (is(tokens[at], 'for') && is(tokens[at + 1], '<')) at = matchingAngle(tokens, at + 1) + 1;
    const state = {at};
    const path = pathAt(tokens, state, end);
    out.push(path ? {path} : {unknown: true});
  };
  for (let index = from; index < to; index += 1) {
    const token = tokens[index];
    if (token.t !== 'p') continue;
    if (token.v === '(' || token.v === '[') { index = matching(tokens, index); continue; }
    if (token.v === '<') angle += 1;
    else if (token.v === '>') angle -= 1;
    else if (token.v === '+' && angle === 0) { flush(index); start = index + 1; }
  }
  flush(to);
  return out;
}

/** The source text of a type, for messages. */
export function typeText(type) {
  switch (type?.kind) {
    case 'path': return (type.global ? '::' : '') + type.segments.map(segment => segment.name + (segment.args.length ? `<${segment.args.map(arg => arg.lifetime ?? (arg.binding ? `${arg.binding} = ${typeText(arg.type)}` : arg.constant ? '_' : typeText(arg))).join(', ')}>` : '')).join('::');
    case 'ref': return `&${type.mutable ? 'mut ' : ''}${typeText(type.type)}`;
    case 'tuple': return `(${type.items.map(typeText).join(', ')})`;
    case 'array': return `[${typeText(type.type)}; _]`;
    case 'slice': return `[${typeText(type.type)}]`;
    case 'dyn': case 'impl': return `${type.kind} ${type.bounds.map(bound => bound.path ? typeText(bound.path) : bound.lifetime ?? '?Sized').join(' + ')}`;
    case 'never': return '!';
    default: return type?.kind ?? 'unknown';
  }
}
