// Offline page loaders for the benchmarks this module is measured on (no network).
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.svg': 'image/svg+xml' };
export const BENCH = {
  'w3c-bad': { base: 'https://www.w3.org/', root: join(here, '../../bench/independent/w3c-bad/site/www.w3.org'), rel: (u) => u.pathname },
  'govuk-audit': { base: 'https://alphagov.github.io/accessibility-tool-audit/', root: join(here, '../../bench/independent/govuk-audit/site'), rel: (u) => u.pathname.replace('/accessibility-tool-audit/', '/') },
};
// Route a context so every request is answered from the benchmark's mirror.
export async function routeBench(context, name) {
  const cfg = BENCH[name];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.href.startsWith(cfg.base) || (name === 'w3c-bad' && url.host === 'www.w3.org')) {
      const file = join(cfg.root, decodeURIComponent(cfg.rel(url)));
      if (existsSync(file) && extname(file)) return route.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream' });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  return cfg;
}
