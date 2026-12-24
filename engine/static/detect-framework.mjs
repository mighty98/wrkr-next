// Framework detection and framework-runtime chunk identification, from a URL.
//
// Part of the completeness engine (GODMODE-PLAN Phase 2): build the static
// vendor/app boundary that the dynamic engine needs to tell FRAMEWORK reads
// (Vue reactivity traps, React fiber) from APP reads: the exact wall that parks
// Homebox and Vikunja on URL-only, which the dynamic engine concluded "needs
// source maps". It does not: the served bundles are split into chunks, a read's
// stack names its ORIGIN CHUNK even when minified, and we can label each chunk
// framework-runtime vs app by the framework's own fingerprint in its code.
//
// Signatures are a framework's DEFINED protocol markers (Vue's ReactiveFlags,
// React's fiber/props keys, Angular's ɵ compiler output, Svelte's codegen),
// recognizing a framework by the code it ships, not a heuristic guess. A chunk
// that CONTAINS the framework's core protocol is where its runtime lives, so
// reads originating there are framework reads.
//
// Usage: node engine/static/detect-framework.mjs <url>

import { fetchText, collectChunks } from './extract-routes.mjs';

// Each framework: `core` markers that appear where its reactivity/render runtime
// is defined (a chunk with >=2 distinct core markers hosts that runtime), and
// `any` markers that merely indicate the framework is present somewhere.
const FRAMEWORKS = {
  vue: {
    core: ['__v_isRef', '__v_isReactive', '__v_isReadonly', '__v_raw', '__v_skip', '__v_isShallow'],
    any: ['__vueParentComponent', 'createBaseVNode', 'Vue.runtime', 'effectScope', 'shallowReactive'],
    paths: ['/_nuxt/'],
  },
  react: {
    core: ['__reactFiber$', '__reactProps$', '__reactContainer$', 'ReactCurrentOwner', 'ReactCurrentDispatcher'],
    any: ['react-dom', 'createElementWithValidation', '__reactInternalInstance', 'Scheduler'],
  },
  angular: {
    core: ['ɵcmp', 'ɵfac', 'ɵɵdefineComponent', 'ɵɵelement', 'ɵɵtext'],
    any: ['NgModuleRef', 'ɵɵdirectiveInject', 'platformBrowser', 'ApplicationRef'],
  },
  svelte: {
    // v3/4 codegen markers. Minified Svelte 5 mangles its runtime property names
    // (`$.template` -> `a.Xy`), so those don't survive; the `paths` signal below
    // (SvelteKit's `_app/immutable/` directory) catches a minified Svelte 5 build.
    core: ['$$invalidate', 'create_fragment', '$$self', 'init($$self', '__svelte_meta'],
    any: ['SvelteComponent', 'flush_callbacks', 'schedule_update', 'detaching'],
    paths: ['/_app/immutable/'],
  },
  preact: {
    // Specific markers only: the short ones (_dom, __k, createElement) false-match
    // on React and others, so they are excluded.
    core: ['__preactattr_', '__preactCompat', '_preactConfig'],
    any: ['preact/', 'preactCompat'],
  },
};

function countMarkers(code, markers) {
  const hit = [];
  for (const m of markers) if (code.includes(m)) hit.push(m);
  return hit;
}

// On-demand: is THIS chunk's source a framework runtime (hosts the reactivity/
// render core)? Returns the framework name or null. Used to classify lazily
// loaded chunks the initial HTML never referenced (code-split apps).
export function runtimeFramework(code) {
  for (const [fw, sig] of Object.entries(FRAMEWORKS)) {
    if (countMarkers(code, sig.core).length >= 2) return fw;
  }
  return null;
}

export async function detectFramework(url) {
  // Scan the whole chunk graph, not just <script src>/preload bundles: an
  // inline-bootstrapped app (SvelteKit) names no bundle in the HTML, and a
  // code-split app keeps its runtime in a lazily-loaded chunk.
  const { chunks: chunkUrls, code } = await collectChunks(url);
  const chunks = [];
  for (const b of chunkUrls) {
    const src = code.get(b);
    if (src == null) { chunks.push({ url: b, error: 'fetch failed' }); continue; }
    const byFw = {};
    for (const [fw, sig] of Object.entries(FRAMEWORKS)) {
      const core = countMarkers(src, sig.core);
      const any = countMarkers(src, sig.any);
      if (core.length || any.length) byFw[fw] = { core, any, isRuntime: core.length >= 2 };
    }
    chunks.push({ url: b, bytes: src.length, byFw });
  }

  // Aggregate: which framework is present, and which chunks host its runtime.
  const scores = {};
  for (const fw of Object.keys(FRAMEWORKS)) scores[fw] = 0;
  for (const c of chunks) {
    if (!c.byFw) continue;
    for (const [fw, r] of Object.entries(c.byFw)) scores[fw] += r.core.length * 3 + r.any.length;
  }
  // Build-tool path conventions survive minification where code markers don't
  // (minified Svelte 5 mangles its runtime property names): a framework whose
  // conventional chunk directory is served is present. Scored once (presence),
  // so it tips a no-marker build over the line without drowning content signals.
  for (const [fw, sig] of Object.entries(FRAMEWORKS)) {
    if (sig.paths && chunks.some((c) => sig.paths.some((p) => c.url.includes(p)))) scores[fw] += 5;
  }
  const framework = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  const detected = framework[1] > 0 ? framework[0] : null;

  const runtimeChunks = detected
    ? chunks.filter((c) => c.byFw?.[detected]?.isRuntime).map((c) => c.url)
    : [];
  const appChunks = chunks
    .filter((c) => !c.error && !(detected && c.byFw?.[detected]?.isRuntime))
    .map((c) => c.url);

  return { url, framework: detected, scores, runtimeChunks, appChunks, chunks };
}

if (process.argv[1]?.endsWith('detect-framework.mjs')) {
  const url = process.argv[2];
  if (!url) { console.error('usage: node engine/static/detect-framework.mjs <url>'); process.exit(2); }
  detectFramework(url).then((out) => {
    console.log(`URL: ${out.url}`);
    console.log(`Framework: ${out.framework || '(none detected)'}  scores=${JSON.stringify(out.scores)}`);
    console.log(`\nFramework-runtime chunks (reads from here = framework, not app), ${out.runtimeChunks.length}:`);
    for (const u of out.runtimeChunks) console.log(`  ${u}`);
    console.log(`\nApp / other chunks: ${out.appChunks.length}:`);
    for (const u of out.appChunks.slice(0, 15)) console.log(`  ${u}`);
    if (out.appChunks.length > 15) console.log(`  ... +${out.appChunks.length - 15} more`);
  }).catch((e) => { console.error('failed:', e.message || e); process.exit(1); });
}
