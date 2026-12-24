// Seeded fixtures for flows: each page seeds one defect or is its clean twin.
//   node engine/flows/test.mjs
// Passes when every seeded rule is found and nothing else is.
import { chromium } from 'playwright';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFlows } from './index.js';
import { urlState } from './states.js';

const here = dirname(fileURLToPath(import.meta.url));
const EXPECT = {
  'div-button.html': ['flows/keyboard-cannot'],
  'button-ok.html': [],
  'toast.html': ['flows/content-disappears'],
  'form-colour.html': ['flows/error-not-in-text', 'flows/error-colour-only'],
  'form-ok.html': [],
  'form-silent.html': ['flows/status-not-announced'],
  'trap.html': ['flows/keyboard-trap'],
  'hover-menu.html': ['flows/keyboard-cannot'],
};

const serve = (context) => context.route('**/*', (r) => {
  const u = new URL(r.request().url());
  const p = join(here, 'fixtures', u.pathname.replace(/^\/fx\//, ''));
  if (u.host !== 'fx.test' || !existsSync(p)) return r.fulfill({ status: 404, body: '' });
  return r.fulfill({ body: readFileSync(p), contentType: 'text/html' });
});

const only = process.argv[2];
const browser = await chromium.launch();
let failed = 0;
try {
  for (const [file, want] of Object.entries(EXPECT)) {
    if (only && !file.includes(only)) continue;
    const r = await runFlows(browser, urlState(`http://fx.test/fx/${file}`, { prepare: serve }));
    const got = [...new Set(r.findings.map((f) => f.rule))].sort();
    const missing = want.filter((x) => !got.includes(x));
    const extra = got.filter((x) => !want.includes(x));
    const ok = !missing.length && !extra.length;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${file}: ${got.join(', ') || 'no findings'}${missing.length ? ` | missing ${missing.join(', ')}` : ''}${extra.length ? ` | unexpected ${extra.join(', ')}` : ''}`);
    if (!ok) for (const f of r.findings) console.log(`       ${f.rule} ${f.claim}: ${f.message.slice(0, 200)}`);
  }
} finally {
  await browser.close();
}
console.log(failed ? `${failed} fixture(s) failed` : 'all fixtures pass');
process.exitCode = failed ? 1 : 0;
