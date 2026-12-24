// Build and serve the RealWorld test matrix, one repo at a time.
//   node builder/matrix.mjs [name ...]      (default: all)
// Writes one result per repo to builder/matrix-results/<name>.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { build } from './build.js';

export const MATRIX = [
  ['https://github.com/romansndlr/react-vite-realworld-example-app', 'rw-react', 4101],
  ['https://github.com/mutoe/vue3-realworld-example-app', 'rw-vue', 4102],
  ['https://github.com/realworld-apps/angular-realworld-example-app', 'rw-angular', 4103],
  ['https://github.com/stefanoslig/angular-ngrx-nx-realworld-example-app', 'rw-angular-nx', 4104],
  ['https://github.com/sveltejs/realworld', 'rw-sveltekit', 4105],
  ['https://github.com/solidjs/solid-realworld', 'rw-solid', 4106],
  ['https://github.com/bogdan0083/nuxt3-realworld-app', 'rw-nuxt', 4107],
];

if (process.argv[1]?.endsWith('matrix.mjs')) {
  const only = process.argv.slice(2);
  const dir = new URL('./matrix-results/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  for (const [url, name, port] of MATRIX.filter(([, n]) => (only.length ? only.includes(n) : n !== 'rw-react'))) {
    console.log(`\n=== ${name}`);
    let result;
    try {
      result = { ok: true, ...build(url, name, { port }) };
    } catch (e) {
      result = { ok: false, name, url: `http://127.0.0.1:${port}/`, error: e.message };
      console.error(e.message);
    }
    writeFileSync(new URL(`${name}.json`, dir), JSON.stringify(result, null, 2));
  }
}
