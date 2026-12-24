// The shop fixture as a git repository: `main`, and the branch `price-format` checked out, whose
// one commit plants a regression: prices "with thousands separators" lose their cents
// ($12.50 shows as $13.00). `node shop-repo.mjs <dir>` makes it there.
import { cpSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = fileURLToPath(new URL('./shop', import.meta.url));
export const REGRESSION = '// Prices are kept in cents; shown with thousands separators (1,250.00).\nexport const formatPrice = (cents) => `$${Math.round(cents / 100).toLocaleString(\'en-US\')}.00`;\n';

export function makeShop(dir) {
  mkdirSync(dir, { recursive: true });
  cpSync(SRC, dir, { recursive: true });
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=wrkr test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Shop: products, cart, sign-in, orders');
  git('checkout', '-q', '-b', 'price-format');
  writeFileSync(join(dir, 'public', 'format.js'), REGRESSION);
  git('commit', '-q', '-am', 'Show prices with thousands separators');
  return { dir, base: 'main', head: git('rev-parse', 'HEAD') };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) console.log(JSON.stringify(makeShop(process.argv[2])));
