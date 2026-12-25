// Colour parsing, WCAG contrast, and the nearest passing colour that keeps
// the hue: lightness is moved (in HSL, saturation and hue unchanged) in
// whichever direction reaches the target ratio with the smaller change.
const NAMED = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', gray: '#808080', grey: '#808080', silver: '#c0c0c0', maroon: '#800000', navy: '#000080', teal: '#008080', olive: '#808000', purple: '#800080', orange: '#ffa500', yellow: '#ffff00', lime: '#00ff00', aqua: '#00ffff', fuchsia: '#ff00ff', lightgray: '#d3d3d3', lightgrey: '#d3d3d3', darkgray: '#a9a9a9', darkgrey: '#a9a9a9', dimgray: '#696969', gainsboro: '#dcdcdc', whitesmoke: '#f5f5f5' };

// -> { r, g, b, a } (0-255, alpha 0-1) or null
export function parseColor(s) {
  if (!s) return null;
  s = String(s).trim().toLowerCase();
  if (NAMED[s]) s = NAMED[s];
  // Legacy HTML colour attributes are written without '#': <font color="41545D">
  if (/^[0-9a-f]{6}$/.test(s) || /^[0-9a-f]{3}$/.test(s)) s = `#${s}`;
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(s);
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : +m[4] };
  m = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(s);
  if (m) {
    const { r, g, b } = hslToRgb(+m[1], +m[2] / 100, +m[3] / 100);
    return { r, g, b, a: m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : +m[4] };
  }
  return null;
}

// Every colour literal in a CSS value, with its offsets.
export function colorsIn(value) {
  const out = [];
  const re = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|\b[a-zA-Z]+\b/g;
  for (let m; (m = re.exec(value));) {
    const c = parseColor(m[0]);
    if (c && (m[0].startsWith('#') || m[0].includes('(') || NAMED[m[0].toLowerCase()])) out.push({ text: m[0], start: m.index, end: m.index + m[0].length, color: c });
  }
  return out;
}

/** A text of the project without its colours and names of colours: { rest, pieces }. (A colour that is written as a word counts where a value stands.) */
const uncoloured = (text) => {
  const pieces = [], rest = text.replace(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|hsl)a?\([^()]*\)|\bvar\(\s*--[\w-]+(?:\s*\))?|(?<=[:,(\s'"])[a-zA-Z]+(?=[\s;,)!}'"]|$)/g, (m) => (/^var/.test(m) || parseColor(m) ? (pieces.push(m.replace(/\s+/g, '')), '#') : m));
  return { rest: rest.replace(/\s+/g, '').replace(/;(?=\})/g, ''), pieces };
};
const GIVEN = /(--[\w-]+)\s*:\s*([^;{}]+?)\s*(?:;|(?=\}))/g;
/**
 * Do two versions of a file differ in nothing but which colours there are? Another colour, the name of another colour, or a new name
 * for one. all: the text of every style there is, for what a name stands for.
 */
export function onlyColours(was, now, all = '') {
  const had = new Set([...was.matchAll(GIVEN)].map((m) => m[1])), given = Map.groupBy([...`${all}\n${now}`.matchAll(GIVEN)], (m) => m[1]);
  const colour = (v, seen = new Set()) => { const n = /^var\(\s*(--[\w-]+)\s*\)?$/.exec(v)?.[1]; return n ? !seen.has(n) && !!given.get(n)?.every((m) => colour(m[2].replace(/\s*!important$/, ''), new Set([...seen, n]))) : !!parseColor(v); };
  const a = uncoloured(was), b = uncoloured(now.replace(GIVEN, (m, name, value) => (!had.has(name) && colour(value) ? '' : m)));
  return a.rest === b.rest && a.pieces.length === b.pieces.length && b.pieces.every((x, i) => x === a.pieces[i] || (colour(x) && colour(a.pieces[i])));
}

export const sameColor = (x, y) => x && y && Math.abs(x.r - y.r) < 1 && Math.abs(x.g - y.g) < 1 && Math.abs(x.b - y.b) < 1 && Math.abs(x.a - y.a) < 0.01;

const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export const luminance = ({ r, g, b }) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export const ratio = (x, y) => { const a = luminance(x), b = luminance(y); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };

/**
 * Two colours that say something by one being darker than the other (a text that steps back further, a button under the pointer):
 * is that gone when `a`, `b` become `c`, `d`? Gone is that both are the same now, or that the other one is darker now and by
 * less than before. (A smaller step the same way is no loss anybody could name without looking.)
 */
export function stepLost([a, b], [c, d]) {
  const by = (x, y) => Math.log((luminance(x) + 0.05) / (luminance(y) + 0.05)), was = by(a, b), is = by(c, d);
  return toHex(a) !== toHex(b) && (toHex(c) === toHex(d) || (was * is < 0 && Math.abs(is) < Math.abs(was)));
}

/** One colour, so many times darker (or lighter) than it is, as W3C measures it: hue kept. null when there is no such colour. */
const WHITE = { r: 255, g: 255, b: 255, a: 1 }, BLACK = { r: 0, g: 0, b: 0, a: 1 };
export const moved = (c, times, darker) => (darker ? nearestPassing(c, WHITE, times * ratio(c, WHITE)) : nearestPassing(c, BLACK, times * ratio(c, BLACK)))?.color ?? null;

export function rgbToHsl({ r, g, b }) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s, l };
}

export function hslToRgb(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return { r: Math.round(f(0) * 255), g: Math.round(f(8) * 255), b: Math.round(f(4) * 255) };
}

export const toHex = ({ r, g, b }) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

// A translucent colour as it is seen on an opaque one.
export const seenOn = (c, bg) => (c.a == null || c.a >= 1 ? c : { ...Object.fromEntries(['r', 'g', 'b'].map((k) => [k, Math.round(c[k] * c.a + bg[k] * (1 - c.a))])), a: 1 });

// Is one the other, only lighter or darker? (What moving the lightness of `a` to that of `b` gives, as eight bits can say it.)
export function sameTint(a, b) {
  const { h, s } = rgbToHsl(a), c = hslToRgb(h, s, rgbToHsl(b).l);
  return ['r', 'g', 'b'].every((k) => Math.abs(c[k] - b[k]) <= 1);
}

// The colour closest to `fg` in lightness, same hue and saturation, whose
// contrast with `bg` is at least `target`, measured on the colour as it is
// written (rounded to eight bits). null if neither direction gets there.
export function nearestPassing(fg, bg, want) {
  if (ratio(fg, bg) >= want) return { color: fg, ratio: ratio(fg, bg), delta: 0 };
  const { h, s, l } = rgbToHsl(fg);
  const tries = [];
  for (const dir of [-1, 1]) {
    // Search the smallest lightness step in this direction that passes.
    let lo = 0, hi = dir < 0 ? l : 1 - l;
    const at = (d) => hslToRgb(h, s, Math.min(1, Math.max(0, l + dir * d)));
    if (ratio(at(hi), bg) < want) continue;
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (ratio(at(mid), bg) >= want) hi = mid; else lo = mid;
    }
    const c = at(hi);
    tries.push({ color: { ...c, a: 1, hsl: { h, s, l: Math.min(1, Math.max(0, l + dir * hi)) } }, ratio: ratio(c, bg), delta: hi });
  }
  tries.sort((a, b) => a.delta - b.delta);
  return tries[0] ?? null;
}

// Rewrite a colour in the notation it was written in (hex stays hex, legacy
// attribute values stay without '#', rgb() stays rgb()).
export function formatLike(original, c) {
  const o = original.trim();
  if (/^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(o)) { const h = toHex(c).slice(1); return o === o.toUpperCase() ? h.toUpperCase() : h; }
  if (o.startsWith('#')) { const h = toHex(c); return o === o.toUpperCase() ? h.toUpperCase() : h; }
  if (/^rgba?\(/i.test(o)) return `rgb(${c.r}, ${c.g}, ${c.b})`;
  if (/^hsla?\(/i.test(o)) { const x = c.hsl ?? rgbToHsl(c); const sep = o.includes(',') ? ', ' : ' '; return `hsl(${[Math.round(x.h), `${Math.round(x.s * 1000) / 10}%`, `${Math.round(x.l * 1000) / 10}%`].join(sep)})`; }
  return toHex(c);
}
