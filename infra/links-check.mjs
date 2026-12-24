// Every address the CLI and its docs print must be one that exists. The site is the apex
// thewrkr.com; www.thewrkr.com only redirects to it. Static (always): no `www.thewrkr.com` address
// in a shipped file: use the apex. Live (--live): every thewrkr.com address answers (200-399).
//   node infra/links-check.mjs [--live]
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const out = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' });
const files = JSON.parse(out)[0].files.map((f) => f.path.replace(/\\/g, '/')).filter((f) => /\.(m?js|json|md|ya?ml|html|txt)$/.test(f));
const WWW = /https?:\/\/www\.thewrkr\.com(?=[/"'`\s)\]>]|$)/g;
const APEX = /https:\/\/thewrkr\.com[^\s"'`)\]>\\]*/g;
const ALLOW = /\/spdx\//; // an identifier, never fetched
const bad = [];
const live = new Set();
for (const f of files) {
  const p = join(root, f);
  if (!existsSync(p)) continue;
  const text = readFileSync(p, 'utf8');
  for (const m of text.matchAll(WWW)) { const line = text.slice(0, m.index).split('\n').length; const ctx = text.slice(m.index, m.index + 60); bad.push(`${f}:${line}: ${ctx.split('\n')[0]}`); }
  for (const m of text.matchAll(APEX)) { const u = m[0].replace(/[.,;:]+$/, ''); if (!ALLOW.test(u)) live.add(u); }
}
if (bad.length) { console.error(`links-check: ${bad.length} address(es) use www.thewrkr.com; the canonical site is the apex thewrkr.com:`); for (const b of bad) console.error(`  ${b}`); process.exit(1); }
console.log(`links-check: no www addresses in ${files.length} shipped files; ${live.size} thewrkr.com addresses`);
if (process.argv.includes('--live')) {
  const dead = [];
  for (const u of live) {
    if (/\$\{|\{\{|<|\*/.test(u)) continue; // a template, not an address
    try { const r = await fetch(u, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15000) }); if (r.status >= 400) dead.push(`${u} -> ${r.status}`); } catch (e) { dead.push(`${u} -> ${e.cause?.code ?? e.message}`); }
  }
  if (dead.length) { console.error(`links-check: ${dead.length} address(es) do not answer:`); for (const d of dead) console.error(`  ${d}`); process.exit(1); }
  console.log(`links-check: all ${live.size} answer`);
}
