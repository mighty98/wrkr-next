// The world-shop fixture as a git repository: `main`, and the branch `euro-sign` checked out. Its one commit is meant
// to show prices with a euro sign, and it plants a regression: the dollar price is divided by the rate instead of
// multiplied ($12.50 at 0.92 shows as €13.59 instead of €11.50). The service reads postgres (DATABASE_URL, knex
// migrations) and an outside rates API, so it is verified in a world. `node world-shop-repo.mjs <dir>` makes it there.
import { cpSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = fileURLToPath(new URL('./world-shop', import.meta.url));
export const REGRESSION = "// A dollar price in cents, in euros at today's rate, with the euro sign.\nexports.toEuros = (cents, rate) => `€${(Math.round(cents / rate) / 100).toFixed(2)}`;\n";

export function makeWorldShop(dir) {
  mkdirSync(dir, { recursive: true });
  cpSync(SRC, dir, { recursive: true });
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=wrkr test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Price service: products in postgres, prices in euros');
  git('checkout', '-q', '-b', 'euro-sign');
  writeFileSync(join(dir, 'money.js'), REGRESSION);
  git('commit', '-q', '-am', 'Show prices with the euro sign');
  return { dir, base: 'main', head: git('rev-parse', 'HEAD') };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) console.log(JSON.stringify(makeWorldShop(process.argv[2])));
