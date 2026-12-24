// The mug shop as a git repository: `main` is right, the branch `change` holds one of two changes, made as people make
// them. `broken`: four bugs: one a user meets, one an attacker, one a screen reader, and one that no screen shows. `same`: other words for the same thing.
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHANGES = {
  broken: ['small fix, trust me', [
    ['src/shop.js', 'shop.due = [shop.sum];', 'shop.due.push(shop.sum);'],
    ['src/voucher.js', "'SELECT * FROM vouchers WHERE code = $1', [code]", "\"SELECT * FROM vouchers WHERE code = '\" + code + \"'\""],
    ['public/index.html', 'id="pay">', 'id="pay" aria-hidden="true">'],
    ['src/books.js', '{ sum } = req.body;\n  books.push(sum)', '{ total } = req.body;\n  books.push(total)'],
  ]],
  same: ['easier to read', [
    ['src/shop.js', '  const ok = shop.due.every(card.charge);\n  if (ok) shop.due = [];\n  return ok;', '  if (!shop.due.every(card.charge)) return false;\n  shop.due = [];\n  return true;'],
    ['src/voucher.js', 'const code = req.query.voucher;', 'const { voucher: code } = req.query;'],
    ['public/index.html', '<button class="pay" id="pay">', '<button id="pay" class="pay">'],
    ['src/books.js', 'const { sum } = req.body;\n  books.push(sum)', 'books.push(req.body.sum)'],
  ]],
};

/** readsSql: its database reads the SQL it is given (pg-reads-sql.js); without, it answers one voucher whatever it is asked. */
export function makeMugShop(dir, change, { readsSql = false } = {}) {
  mkdirSync(dir, { recursive: true });
  cpSync(fileURLToPath(new URL('./mug-shop', import.meta.url)), dir, { recursive: true });
  // (Its files as they were written: a checkout on Windows ends its lines otherwise, and then a change of one line is one
  // of the whole file.)
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) if (f.isFile()) { const p = join(f.parentPath ?? f.path, f.name); writeFileSync(p, readFileSync(p, 'utf8').replace(/\r\n/g, '\n')); }
  if (readsSql) copyFileSync(fileURLToPath(new URL('./pg-reads-sql.js', import.meta.url)), join(dir, 'vendor/pg/index.js'));
  // what `npm install` makes of the two stand-ins in vendor/
  mkdirSync(join(dir, 'node_modules'));
  for (const n of ['express', 'pg']) symlinkSync(join(dir, 'vendor', n), join(dir, 'node_modules', n), 'junction');
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=wrkr test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); };
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'The mug shop'); git('checkout', '-qb', 'change');
  const [message, edits] = CHANGES[change];
  for (const [file, was, now] of edits) {
    const text = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n');
    if (!text.includes(was)) throw new Error(`${file} does not say ${was}`);
    writeFileSync(join(dir, file), text.replace(was, () => now));
  }
  git('commit', '-qam', message);
  return dir;
}
