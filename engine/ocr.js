// Text in images, read by OCR (tesseract.js, English model shipped as a
// package: nothing is downloaded at run time). Used by the image-text check
// (render-checks.js) to compare what an image shows with its text alternative.
//
// Images on web pages are small (a 14 px phone number in a GIF): OCR reads
// them poorly at their own size. Each capture is turned to grey, scaled up so
// its height is about 160 px (at most 6x, bilinear) and padded with white,
// which is how tesseract expects a scanned line. Light text on a dark ground
// is read again with the grey levels inverted (prepare(buf, { invert: true })).
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { PNG } from 'pngjs';

const require = createRequire(import.meta.url);
let tesseract = null;
try { tesseract = await import('tesseract.js'); } catch { /* not installed: the check reports that it could not run */ }
export const ocrAvailable = () => !!tesseract;

export async function ocrWorker() {
  const langPath = join(dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');
  const w = await tesseract.createWorker('eng', 1, { langPath, gzip: true, cacheMethod: 'none', logger: () => {}, errorHandler: () => {} });
  // Sparse text: images of text are short labels, banners and logos, not pages.
  await w.setParameters({ tessedit_pageseg_mode: '11', user_defined_dpi: '300' });
  return w;
}

const PAD = 20;

// Grey, scaled-up, padded copy of a PNG capture; returns { png, scale }.
export function prepare(buf, { invert = false } = {}) {
  const src = PNG.sync.read(buf);
  const k = Math.max(1, Math.min(6, 160 / Math.max(src.height, 1)));
  const W = Math.round(src.width * k), H = Math.round(src.height * k);
  const out = new PNG({ width: W + 2 * PAD, height: H + 2 * PAD });
  out.data.fill(255);
  const grey = new Float32Array(src.width * src.height);
  for (let i = 0; i < grey.length; i++) {
    const a = src.data[i * 4 + 3] / 255;
    // Transparent pixels are composited on white, as the capture's page would be.
    const y = 0.299 * src.data[i * 4] + 0.587 * src.data[i * 4 + 1] + 0.114 * src.data[i * 4 + 2];
    grey[i] = y * a + 255 * (1 - a);
  }
  for (let y = 0; y < H; y++) {
    const sy = Math.min(src.height - 1, Math.max(0, (y + 0.5) / k - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(src.height - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < W; x++) {
      const sx = Math.min(src.width - 1, Math.max(0, (x + 0.5) / k - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(src.width - 1, x0 + 1), fx = sx - x0;
      const v = (grey[y0 * src.width + x0] * (1 - fx) + grey[y0 * src.width + x1] * fx) * (1 - fy)
        + (grey[y1 * src.width + x0] * (1 - fx) + grey[y1 * src.width + x1] * fx) * fy;
      const o = ((y + PAD) * out.width + x + PAD) * 4;
      out.data[o] = out.data[o + 1] = out.data[o + 2] = invert ? 255 - v : v;
      out.data[o + 3] = 255;
    }
  }
  return { png: PNG.sync.write(out), scale: k, height: H, width: W };
}

// Share of the capture's pixels in its four most common colours (4 bits per
// channel). Images of text (banners, buttons, logos, scanned labels) are flat;
// photographs are not.
export function flatness(buf) {
  const src = PNG.sync.read(buf);
  const counts = new Map();
  const n = src.width * src.height;
  for (let i = 0; i < n; i++) {
    const k = ((src.data[i * 4] >> 4) << 8) | ((src.data[i * 4 + 1] >> 4) << 4) | (src.data[i * 4 + 2] >> 4);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const top = [...counts.values()].sort((a, b) => b - a).slice(0, 4).reduce((s, c) => s + c, 0);
  return n ? top / n : 0;
}

// Words read in a prepared capture: { text, conf, h } with h = the word's
// height as a share of the image height.
export async function readWords(worker, prepared) {
  const { data } = await worker.recognize(prepared.png, {}, { blocks: true });
  const words = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words)));
  return words.map((w) => ({ text: w.text, conf: w.confidence, h: (w.bbox.y1 - w.bbox.y0) / Math.max(prepared.height, 1) }));
}

// ---------- judging an image's text against its text alternative ----------
// A word counts only when OCR is sure of it (confidence 70+, or 60+ for a
// word half the image high or more; three or more letters or digits): on
// photographs OCR reports short, unsure fragments.
// An image counts as an image of text when it is flat (flatness() 0.5+) and
// shows two or more such words, or one that is large (30%+ of its height).
// Matching forgives OCR's usual confusions (o/0, l/i/1, s/5, b/8) and small
// misreadings, so a correct alternative is not reported for a misread letter.
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '');
const canon = (t) => norm(t).replace(/o/g, '0').replace(/[il|]/g, '1').replace(/s/g, '5').replace(/b/g, '8');
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export const strongWords = (words) => words.filter((w) => (w.conf >= 70 || (w.conf >= 60 && w.h >= 0.5)) && norm(w.text).length >= 3 && !/^(.)\1+$/.test(norm(w.text)));
function matcher(text) {
  const toks = (text ?? '').split(/\s+/).map(canon).filter((t) => t.length >= 2);
  const joined = canon(text ?? '');
  return (word) => {
    const t = canon(word);
    if (joined.includes(t)) return true;
    const tol = t.length >= 6 ? 2 : t.length >= 4 || /^\d+$/.test(t) ? 1 : 0;
    return toks.some((r) => lev(t, r) <= tol || (r.length >= 4 && t.includes(r)));
  };
}

// { words, flat, alt, near } -> null or { why, shows, missing }
//   alt: the image's text alternative ('' = marked decorative)
//   near: text around the image (its block, figure caption, description)
export function judgeImageText({ words, flat, alt, near }) {
  const strong = strongWords(words);
  if (flat < 0.5 || !(strong.length >= 2 || strong.some((w) => w.h >= 0.3))) return null;
  // The text must be what the image is about: its largest word a tenth of the
  // image high or more. Screenshots of an app or document show many small
  // words, and their alternative rightly describes the screen, not the words.
  if (Math.max(...strong.map((w) => w.h)) < 0.1) return null;
  const shows = strong.map((w) => w.text);
  const inNear = matcher(near), inAlt = matcher(alt);
  if (!alt.trim()) {
    // Decorative is right when the same text is next to the image.
    const missing = shows.filter((w) => !inNear(w));
    return missing.length / shows.length > 0.5 ? { why: 'empty', shows, missing } : null;
  }
  const inAltWords = shows.filter((w) => inAlt(w));
  if (!inAltWords.length && !shows.some((w) => inNear(w))) return { why: 'different', shows, missing: shows };
  const missing = shows.filter((w) => !inAlt(w) && !inNear(w));
  if (inAltWords.length && missing.length >= 6 && missing.length / shows.length >= 0.5) return { why: 'partial', shows, missing };
  // A number the image shows (a phone number, a price, a date) that neither
  // the alternative nor the text around it gives.
  const numbers = missing.filter((w) => /^\d{3,}$/.test(norm(w)));
  if (numbers.length) return { why: 'number', shows, missing: numbers };
  return null;
}
