// The vendor/app classifier the dynamic engine's read attribution plugs into.
//
// GODMODE-PLAN Phase 2 integration. engine/state/appcode.js today, when a chunk
// has no source map, treats the WHOLE chunk as app code (`() => true`), so a
// framework's reactivity reads (Vue `.value`/`__v_isShallow`, React fiber) are
// learned as app data: the bug that parks Homebox and Vikunja on URL-only.
//
// This builds, from the app URL alone, the set of served chunks that host the
// framework RUNTIME (via detect-framework). The engine calls `vendor(url)` with
// the origin chunk from a read's stack; true means "framework code: drop its
// reads and its coverage." No source maps needed; the chunk map is the boundary.
//
// AppCode hook (as agreed with engine/state): pass `vendor` into AppCode; in its
// build step, when there is no source map and `vendor(url, source)` is true,
// return `() => false` for that chunk.
//
// Usage (library): const c = await makeVendorClassifier(appUrl); c.vendor(chunkUrl)
// Usage (cli):     node engine/static/vendor-classifier.mjs <url> [chunkUrlToTest]

import { detectFramework, runtimeFramework } from './detect-framework.mjs';

const stripQuery = (u) => String(u).split(/[?#]/)[0];

export async function makeVendorClassifier(appUrl) {
  const { framework, runtimeChunks, appChunks, chunks } = await detectFramework(appUrl);
  const runtime = new Set(runtimeChunks.map(stripQuery));
  const decided = new Map(); // url -> bool, caches on-demand source verdicts

  return {
    framework,
    runtimeChunks,
    appChunks,
    chunks,
    // True => framework/vendor runtime code; the engine drops its reads and
    // coverage. Fast path: a chunk the initial scan already flagged. On-demand
    // path: a lazily-loaded chunk the initial HTML never referenced: classify it
    // from its `source` (the engine passes the chunk body) so code-split apps are
    // covered too. Verdicts are cached by url.
    vendor(url, source) {
      if (!url) return false;
      const u = stripQuery(url);
      if (runtime.has(u)) return true;
      if (decided.has(u)) return decided.get(u);
      if (typeof source === 'string' && source) {
        const isRuntime = runtimeFramework(source) != null;
        decided.set(u, isRuntime);
        return isRuntime;
      }
      return false;
    },
  };
}

if (process.argv[1]?.endsWith('vendor-classifier.mjs')) {
  const url = process.argv[2];
  const probe = process.argv[3];
  if (!url) { console.error('usage: node engine/static/vendor-classifier.mjs <url> [chunkUrlToTest]'); process.exit(2); }
  makeVendorClassifier(url).then((c) => {
    console.log(`framework: ${c.framework}`);
    console.log(`runtime chunks (vendor => reads dropped): ${c.runtimeChunks.length}`);
    for (const u of c.runtimeChunks) console.log(`  [vendor] ${u}`);
    // Show the hook's verdict on a runtime chunk and an app chunk.
    const sampleApp = c.appChunks[0];
    if (c.runtimeChunks[0]) console.log(`\nvendor(${c.runtimeChunks[0].split('/').pop()}) = ${c.vendor(c.runtimeChunks[0])}  (expect true)`);
    if (sampleApp) console.log(`vendor(${sampleApp.split('/').pop()}) = ${c.vendor(sampleApp)}  (expect false)`);
    if (probe) console.log(`vendor(${probe}) = ${c.vendor(probe)}`);
  }).catch((e) => { console.error('failed:', e.message || e); process.exit(1); });
}
