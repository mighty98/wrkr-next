// Build and serve the five real open-source apps of state engine v4
// (engine/state/CHOICE.md), one at a time.
//   node builder/realapps.mjs [name ...]      (default: all)
// Writes one result per app to builder/matrix-results/<name>.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { build } from './build.js';

// [git url, name, port, options]: --dir and --script from each project's docs.
export const REAL_APPS = [
  ['https://github.com/go-vikunja/vikunja', 'vikunja', 4111, { dir: 'frontend' }],
  ['https://github.com/saleor/saleor-dashboard', 'saleor-dashboard', 4112, {}],
  ['https://github.com/pocketbase/pocketbase', 'pocketbase', 4113, { dir: 'ui' }],
  ['https://github.com/sysadminsmedia/homebox', 'homebox', 4114, { dir: 'frontend' }],
  ['https://github.com/jellyfin/jellyfin-web', 'jellyfin-web', 4115, { script: 'build:production' }],
];

if (process.argv[1]?.endsWith('realapps.mjs')) {
  const only = process.argv.slice(2);
  const dir = new URL('./matrix-results/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  for (const [url, name, port, opts] of REAL_APPS.filter(([, n]) => !only.length || only.includes(n))) {
    console.log(`\n=== ${name}`);
    let result;
    try {
      result = { ok: true, ...build(url, name, { port, ...opts }) };
    } catch (e) {
      result = { ok: false, name, url: `http://127.0.0.1:${port}/`, error: e.message };
      console.error(e.message);
    }
    writeFileSync(new URL(`${name}.json`, dir), JSON.stringify(result, null, 2));
  }
}
