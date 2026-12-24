// Smoke-test served matrix apps in a real browser: page loads, renders text,
// no uncaught errors, and the scripts it runs point at fetchable source maps.
//   node builder/smoke.mjs [name ...]      (default: every app in matrix.mjs)
// Writes builder/matrix-results/<name>.smoke.json and prints a summary.
import { writeFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { MATRIX } from './matrix.mjs';

const only = process.argv.slice(2);
const dir = new URL('./matrix-results/', import.meta.url);
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch();

async function smoke(name, url) {
  const page = await browser.newPage();
  const pageErrors = [], consoleErrors = [], failed = [], scripts = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message).slice(0, 300)));
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 300)));
  page.on('requestfailed', (r) => failed.push(`${r.failure()?.errorText} ${r.url().slice(0, 120)}`));
  page.on('response', (r) => r.request().resourceType() === 'script' && r.url().startsWith(url) && scripts.push(r));
  const t = Date.now();
  let status = null, error = null;
  try {
    status = (await page.goto(url, { waitUntil: 'load', timeout: 30000 }))?.status() ?? null;
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  } catch (e) {
    error = e.message.split('\n')[0];
  }
  const title = await page.title().catch(() => '');
  const text = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const h1 = await page.locator('h1').first().innerText({ timeout: 1000 }).catch(() => null);

  // Source maps: each same-origin script's sourceMappingURL must resolve.
  let withMap = 0, mapOk = 0;
  for (const r of scripts) {
    const body = await r.text().catch(() => '');
    const ref = body.match(/[#@] sourceMappingURL=(\S+)\s*$/)?.[1] ?? r.headers().sourcemap;
    if (!ref || ref.startsWith('data:')) { if (ref) { withMap++; mapOk++; } continue; }
    withMap++;
    const res = await page.request.get(new URL(ref, r.url()).href).catch(() => null);
    if (res?.ok() && (await res.text()).includes('"mappings"')) mapOk++;
  }
  await page.close();
  const result = {
    name, url, status, error, ms: Date.now() - t, title, h1, textLength: text.length, text: text.slice(0, 200),
    pageErrors, consoleErrors: consoleErrors.slice(0, 10), failedRequests: failed.slice(0, 10),
    scripts: scripts.length, scriptsWithSourceMap: withMap, sourceMapsFetched: mapOk,
  };
  // renders: the served app produced a page with text. pass: and nothing threw.
  result.renders = !error && status !== null && status < 400 && text.length > 0;
  result.pass = result.renders && pageErrors.length === 0;
  return result;
}

for (const [, name, port] of MATRIX.filter(([, n]) => !only.length || only.includes(n))) {
  const r = await smoke(name, `http://127.0.0.1:${port}/`);
  writeFileSync(new URL(`${name}.smoke.json`, dir), JSON.stringify(r, null, 2));
  console.log(`${r.pass ? 'PASS' : r.renders ? 'RENDERS' : 'FAIL'} ${name} HTTP ${r.status} title=${JSON.stringify(r.title)} h1=${JSON.stringify(r.h1)} text=${r.textLength}ch`
    + ` pageErrors=${r.pageErrors.length} consoleErrors=${r.consoleErrors.length} maps=${r.sourceMapsFetched}/${r.scripts}${r.error ? ` error=${r.error}` : ''}`);
}
await browser.close();
