// Text in pixels: does an image show text, and is text what it shows? (WCAG 1.4.5 Images of
// Text, ACT 0va7u6.) Not reading it, finding it, the way text detection did before OCR
// models: text is a row of glyphs, separate marks of about one height on one baseline, about
// a glyph apart. Photos make such rows rarely, and when they do (a sign in a street scene,
// titles on book spines) the rows are a small part of what is drawn.
//   1. Grey levels, split into ink and paper at Otsu's threshold, and again inside each side
//      of it (black text on a blue button on a yellow card needs the second split). Both
//      polarities: dark on light and light on dark.
//   2. Connected marks (4-connected). A glyph does not touch the edge, is 4 px to 80% of the
//      image high, and fills 10-90% of its box. A mark wider than 1.3 heights is a word whose
//      letters join (script, tight bold): its letters are the ink runs across its middle and
//      across its upper third, the larger; under 3 runs it is not a word (a bar, a shape).
//   3. Glyphs chain into a line when the next one is of a similar height (within 1.6x, or a
//      lowercase letter after a capital: within 2.2x and on the same baseline), on the same
//      baseline or top line (within 30% of the height), and the gap is under 1.5 heights. A
//      line holds 3 or more letters.
//   4. Of the ink of each split, the share in the glyphs of the lines set in the main line's
//      size (within 1.6x of its glyph height): text that is what the
//      image shows comes near all of it; incidental text in a photo, a small part.
// Returns the best split: lines (letters, box), letters, that share, the main line's span
// (of the width) and height (of the image's), and whether text is what the image shows.
export function textLines({ width: W, height: H, data }) {
  const N = W * H;
  const g = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const a = data[i * 4 + 3] / 255;
    // (Transparent pixels are white paper.)
    g[i] = Math.round((0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]) * a + 255 * (1 - a));
  }
  const otsu = (lo, hi) => {
    const hist = new Array(256).fill(0);
    let n = 0, sum = 0;
    for (let i = 0; i < N; i++) if (g[i] >= lo && g[i] <= hi) { hist[g[i]]++; n++; sum += g[i]; }
    let sB = 0, wB = 0, best = -1, T = null;
    for (let t = lo; t < hi; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = n - wB; if (!wF) break;
      sB += t * hist[t];
      const d = sB / wB - (sum - sB) / wF;
      const v = wB * wF * d * d;
      if (v > best) { best = v; T = t; }
    }
    return T;
  };
  const T = otsu(0, 255);
  if (T == null) return { lines: [], letters: 0, share: 0, shows: false };
  // Splits: [ink test]. Each threshold in both polarities; the inner ones only within their side.
  const splits = [];
  const add = (t, lo, hi) => {
    if (t == null) return;
    splits.push((v) => v >= lo && v <= t, (v) => v > t && v <= hi);
  };
  add(T, 0, 255);
  add(otsu(0, T), 0, T);
  add(otsu(T + 1, 255), T + 1, 255);
  let best = { lines: [], letters: 0, share: 0, span: 0, tall: 0 };
  for (const isInk of splits) {
    const r = linesOf(W, H, g, isInk);
    if (r.share * Math.min(1, r.letters / 3) > best.share * Math.min(1, best.letters / 3)) best = r;
  }
  // Text is what the image shows: most of its ink, or one line across most of its width at a
  // readable share of its height (a text button, a banner) with a good part of the ink.
  best.shows = best.letters >= 3 && (best.share >= 0.5 || (best.share >= 0.25 && best.span >= 0.5 && best.tall >= 0.15));
  return best;
}

function linesOf(W, H, g, isInk) {
  const N = W * H;
  const ink = new Uint8Array(N);
  let inkTotal = 0;
  for (let i = 0; i < N; i++) if (isInk(g[i])) { ink[i] = 1; inkTotal++; }
  if (!inkTotal || inkTotal > 0.7 * N) return { lines: [], letters: 0, share: 0 };
  const lab = new Int32Array(N);
  const marks = [];
  const stack = [];
  let id = 0;
  for (let s = 0; s < N; s++) {
    if (!ink[s] || lab[s]) continue;
    id++;
    let x0 = W, x1 = 0, y0 = H, y1 = 0, n = 0;
    stack.push(s); lab[s] = id;
    while (stack.length) {
      const p = stack.pop();
      const x = p % W, y = (p - x) / W;
      n++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && ink[p - 1] && !lab[p - 1]) { lab[p - 1] = id; stack.push(p - 1); }
      if (x < W - 1 && ink[p + 1] && !lab[p + 1]) { lab[p + 1] = id; stack.push(p + 1); }
      if (y > 0 && ink[p - W] && !lab[p - W]) { lab[p - W] = id; stack.push(p - W); }
      if (y < H - 1 && ink[p + W] && !lab[p + W]) { lab[p + W] = id; stack.push(p + W); }
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (x0 === 0 || y0 === 0 || x1 === W - 1 || y1 === H - 1) continue;
    if (h < 4 || h > 0.8 * H) continue;
    const fill = n / (w * h);
    if (fill < 0.1 || fill > 0.9) continue;
    let letters = 1;
    if (w > 1.3 * h) {
      const runs = (y) => { let r = 0, on = false; for (let x = x0; x <= x1; x++) { const v = lab[y * W + x] === id; if (v && !on) r++; on = v; } return r; };
      letters = Math.max(runs(y0 + (h >> 1)), runs(y0 + Math.round(h / 3)));
      if (letters < 3 || w > 1.2 * h * letters) continue;
    }
    marks.push({ x0, x1, y0, y1, h, n, letters });
  }
  marks.sort((a, b) => a.x0 - b.x0);
  const used = new Set();
  const lines = [];
  for (let i = 0; i < marks.length; i++) {
    if (used.has(i)) continue;
    const line = [marks[i]];
    let last = marks[i];
    for (let j = i + 1; j < marks.length; j++) {
      if (used.has(j)) continue;
      const c = marks[j];
      const gap = c.x0 - last.x1;
      if (gap > 1.5 * Math.max(c.h, last.h)) { if (gap > 6 * Math.max(c.h, last.h, 8)) break; continue; }
      if (gap < -0.2 * last.h) continue;
      const r = c.h / last.h;
      const tol = 0.3 * Math.max(c.h, last.h);
      const base = Math.abs(c.y1 - last.y1) <= tol;
      if (!(r <= 1.6 && r >= 1 / 1.6 && (base || Math.abs(c.y0 - last.y0) <= tol)) && !(r <= 2.2 && r >= 1 / 2.2 && base)) continue;
      line.push(c); used.add(j); last = c;
    }
    const letters = line.reduce((s, m) => s + m.letters, 0);
    if (letters >= 3) lines.push({ marks: line, letters, ink: line.reduce((s, m) => s + m.n, 0), box: { x0: Math.min(...line.map((q) => q.x0)), x1: Math.max(...line.map((q) => q.x1)), y0: Math.min(...line.map((q) => q.y0)), y1: Math.max(...line.map((q) => q.y1)) } });
  }
  // (Text set in one size: the lines of about the height of the main line. A photo's chance
  // rows come in every size, from specks to blobs.)
  const hOf = (l) => l.marks.map((m) => m.h).sort((a, b) => a - b)[l.marks.length >> 1];
  const main = lines.reduce((a, l) => (!a || l.ink > a.ink ? l : a), null);
  const same = main ? lines.filter((l) => hOf(l) <= 1.6 * hOf(main) && hOf(l) >= hOf(main) / 1.6) : [];
  const textInk = same.reduce((s, l) => s + l.ink, 0);
  const share = textInk / inkTotal;
  const span = main ? (main.box.x1 - main.box.x0 + 1) / W : 0, tall = main ? hOf(main) / H : 0;
  return { lines: same, letters: same.reduce((s, l) => s + l.letters, 0), share, span, tall };
}
