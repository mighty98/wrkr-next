// Rust's own macros (`macro_rules!`), written out as the compiler does, so that functions a macro writes are seen.
// Tokens that came from the call keep their line; what the macro adds stands on the line it is reached at.

const TOKEN = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(r(#*)"[\s\S]*?"\2|b?"(?:[^"\\]|\\[\s\S])*"|b?'(?:[^'\\\n]|\\[^\n]+?)'|'?[A-Za-z_]\w*|\d[\w.]*|\.\.=|\.\.\.|<<=|>>=|::|->|=>|&&|\|\||\.\.|[-+*/%^&|=!<>]=|[\s\S])/g;
const CLOSE = { '(': ')', '[': ']', '{': '}' };

/** Text as nested tokens: { t, line } or { open, in: [...], line }. */
export function tokens(text, line = 1) {
  const root = [], stack = [{ in: root }];
  for (const m of text.matchAll(TOKEN)) {
    const t = m[1];
    if (t !== undefined) {
      if (CLOSE[t]) { const g = { open: t, in: [], line }; stack.at(-1).in.push(g); stack.push(g); }
      else if (t === ')' || t === ']' || t === '}') { if (stack.length < 2) return null; stack.pop(); }
      else stack.at(-1).in.push({ t, line });
    }
    else if (/^\/\/\/(?!\/)/.test(m[0])) stack.at(-1).in.push({ t: '#', line }, { open: '[', in: [{ t: 'doc', line }], line });   // a doc comment is an attribute
    for (const c of m[0]) if (c === '\n') line++;
  }
  return stack.length === 1 ? root : null;
}

/** The pattern or the body of a rule: `$x`, `$x:ty`, `$( ... ),*` become nodes of their own. */
function rule(list, pattern) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const x = list[i], y = list[i + 1];
    if (x.t === '$' && y?.open === '(') {
      let j = i + 2, sep = null;
      if (!/^[*+?]$/.test(list[j]?.t || '')) sep = list[j++]?.t ?? null;
      out.push({ many: rule(y.in, pattern), sep, once: list[j]?.t === '?', least: list[j]?.t === '+' ? 1 : 0 }); i = j;
    } else if (x.t === '$' && y?.t) {
      if (pattern && list[i + 2]?.t === ':') { out.push({ v: y.t, as: list[i + 3]?.t }); i += 3; } else { out.push(y.t === 'crate' ? { t: 'crate', line: 0 } : { v: y.t }); i++; }
    } else out.push(x.open ? { ...x, in: rule(x.in, pattern) } : x);
  }
  return out;
}

/** Match a pattern against tokens from `i` on; the names it holds, or null. */
function match(pat, list, whole = true) {
  const held = new Map();
  let i = 0;
  for (let p = 0; p < pat.length; p++) {
    const x = pat[p], next = pat[p + 1];
    if (x.many) {
      const each = [];
      while (i < list.length) {
        if (each.length && x.sep) { if (list[i]?.t !== x.sep) break; i++; }
        if (i >= list.length) break;
        const got = match(x.many, list.slice(i), false);
        if (!got || !got.used) { if (each.length && x.sep) i--; break; }
        each.push(got.held); i += got.used;
        if (x.once) break;
      }
      if (each.length < x.least) return null;
      for (const n of names(x.many)) held.set(n, each.map((h) => h.get(n)));
    } else if (x.v) {
      const from = i;
      if (x.as === 'ident' || x.as === 'lifetime') { if (!/^'?[A-Za-z_]\w*$/.test(list[i]?.t || '')) return null; i++; } else if (x.as === 'tt' || x.as === 'block') { if (!list[i]) return null; i++; }
      else if (x.as === 'literal') { if (list[i]?.t === '-') i++; if (!/^(['"\d]|b?["']|r[#"]|true$|false$)/.test(list[i]?.t || '')) return null; i++; }
      else {
        // a type, an expression, a path: up to what the pattern says comes next, or a comma between arguments
        let deep = 0;
        while (i < list.length) {
          const t = list[i].t;
          if (x.as !== 'expr' && t === '<') deep++; else if (x.as !== 'expr' && t === '>') deep--; else if (x.as !== 'expr' && t === '>>') deep -= 2;
          if (deep <= 0 && t && (t === next?.t || t === ',' || t === ';' || t === '=>') && i > from) break;
          if (deep <= 0 && next?.open && list[i].open === next.open && i > from) break;
          i++;
        }
        if (i === from && x.as !== 'vis') return null;
        if (x.as === 'vis' && list[from]?.t !== 'pub') i = from; else if (x.as === 'vis') i = from + (list[from + 1]?.open === '(' ? 2 : 1);
      }
      held.set(x.v, list.slice(from, i));
    } else if (x.open) { const g = list[i]; if (g?.open !== x.open) return null; const got = match(x.in, g.in); if (!got) return null; for (const [k, v] of got.held) held.set(k, v); i++; }
    else { if (list[i]?.t !== x.t) return null; i++; }
  }
  return whole && i < list.length ? null : { held, used: i };
}
const names = (l) => l.flatMap((x) => (x.many ? names(x.many) : x.v ? [x.v] : x.open ? names(x.in) : []));

/** A rule's body with what was held put in. */
function fill(body, held, out) {
  for (const x of body) {
    if (x.many) {
      const vars = names(x.many).filter((n) => Array.isArray(held.get(n)) && (held.get(n).length === 0 || !held.get(n)[0]?.line)), n = Math.max(0, ...vars.map((v) => held.get(v).length));
      for (let i = 0; i < n; i++) { if (i && x.sep) out.push({ t: x.sep, line: 0 }); fill(x.many, new Map([...held].map(([k, v]) => [k, vars.includes(k) ? v[i] ?? [] : v])), out); }
    } else if (x.v) { const v = held.get(x.v); if (v) out.push(...v); else out.push({ t: x.v, line: 0 }); }
    else if (x.open) { const g = { open: x.open, in: [], line: 0 }; fill(x.in, held, g.in); out.push(g); }
    else out.push({ t: x.t, line: 0 });
  }
  return out;
}

/** What a macro of these rules writes for a call, as text that starts on `line`; null when no rule fits. */
export function expand(rules, call, line) {
  const list = tokens(call, line);
  if (!list) return null;
  for (const [left, right] of rules) {
    const got = match(left, list);
    if (!got) continue;
    let now = line, text = '';
    const say = (l) => { for (const x of l) { if (x.line > now) { text += '\n'.repeat(x.line - now); now = x.line; } if (x.open) { text += x.open; say(x.in); text += `${CLOSE[x.open]} `; } else { text += `${x.t}${x.t === '#' || x.t[0] === '\'' && !x.t.endsWith('\'') && x.t.length === 1 ? '' : ' '}`; for (const c of x.t) if (c === '\n') now++; } } };
    say(fill(right, got.held, []));
    return text;
  }
  return null;
}

/** The rules of a `macro_rules!`: [[pattern, body]]. */
export function rulesOf(pairs) {
  const out = [];
  for (const [left, right] of pairs) { const l = tokens(left), r = tokens(right); if (l?.length === 1 && l[0].open && r?.length === 1 && r[0].open) out.push([rule(l[0].in, true), rule(r[0].in, false)]); }
  return out;
}
