// Tells the app's own code from library code using the bundle's source maps:
// a covered block counts as app code when it maps to a source file outside
// node_modules. Without a source map, every block counts (and we say so),
// unless the chunk is a framework's runtime (told by engine/static).
// A source that is itself generated (a server bundle built from an earlier
// build step's output, e.g. Nitro bundling Nuxt's .nuxt/dist) is followed
// through its own map when it has one.
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';

const LIBRARY = /node_modules|\/vite\/|webpack\/runtime|\(webpack\)/;
const fetchText = (url) => fetch(url).then((r) => (r.ok ? r.text() : null)).catch(() => null);

export class AppCode {
  // load(url) -> text or null: how bundles and maps are read (default: HTTP).
  // vendor(url, source) -> true when a served chunk is a framework's runtime
  // (engine/static/vendor-classifier.mjs): without a source map, that chunk
  // is library code instead of app code.
  constructor(log = () => {}, { load = fetchText, vendor = null } = {}) { this.byUrl = new Map(); this.lines = new Map(); this.log = log; this.load = load; this.vendor = vendor; }

  async classifier(url, source) {
    if (this.byUrl.has(url)) return this.byUrl.get(url);
    const pending = this.#build(url, source);
    this.byUrl.set(url, pending);
    return pending;
  }

  async #map(url, source) {
    const ref = source?.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
    const mapUrl = ref && !ref.startsWith('data:') ? new URL(ref, url).href : `${url}.map`;
    try {
      if (ref?.startsWith('data:')) return new TraceMap(JSON.parse(Buffer.from(ref.split(',')[1], 'base64').toString()), url);
      const text = await this.load(mapUrl);
      return text ? new TraceMap(JSON.parse(text), mapUrl) : null;
    } catch { return null; }
  }

  async #build(url, source) {
    // A file that is itself an installed package (a server's node_modules) is library code.
    if (LIBRARY.test(new URL(url).pathname)) return () => false;
    source ??= (await this.load(url)) ?? '';
    const trace = await this.#map(url, source);
    if (!trace) {
      if (this.vendor?.(url, source)) { this.log(`    no source map for ${url}: a framework runtime chunk, counted as library code`); return () => false; }
      this.log(`    no source map for ${url}: counting all of it as app code`);
      return () => true;
    }
    // Second level: app-side sources that have a map of their own.
    const inner = new Map();
    await Promise.all(trace.resolvedSources.map(async (s) => {
      if (!s || LIBRARY.test(s) || !/^(file|https?):/.test(s)) return;
      const t = await this.#map(s, await this.load(s));
      if (t) inner.set(s, t);
    }));
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
    const memo = new Map();
    return (offset) => {
      if (memo.has(offset)) return memo.get(offset);
      let lo = 0, hi = lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
      let pos = originalPositionFor(trace, { line: lo + 1, column: offset - lineStarts[lo] });
      if (pos.source && inner.has(pos.source)) {
        const deeper = originalPositionFor(inner.get(pos.source), { line: pos.line, column: pos.column });
        if (deeper.source) pos = deeper;
      }
      const app = !!pos.source && !LIBRARY.test(pos.source);
      memo.set(offset, app);
      return app;
    };
  }

  // Same question for a 1-based line/column (stack trace locations).
  async atLocation(url, source, line, column) {
    const isApp = await this.classifier(url, source);
    if (!this.lines.has(url)) {
      const starts = [0];
      for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
      this.lines.set(url, starts);
    }
    return isApp((this.lines.get(url)[line - 1] ?? 0) + column - 1);
  }
}
