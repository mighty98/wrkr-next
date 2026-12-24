#!/usr/bin/env node
// Put a built engine binary into its platform package and keep every version in step.
//   node packages/security/scripts/stage.mjs <os>-<cpu> <path to wrkr-security[.exe]>    e.g. linux-x64 target/x86_64-unknown-linux-musl/release/wrkr-security
//   node packages/security/scripts/stage.mjs --sync-versions                               write the main package's version everywhere
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS } from './platforms.mjs';

const npmDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'); // packages/security
const mainPkgFile = path.join(npmDir, 'package.json');
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJSON = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n');

export function syncVersions() {
  const main = readJSON(mainPkgFile);
  main.optionalDependencies = Object.fromEntries(PLATFORMS.map((p) => [p.pkg, main.version]));
  writeJSON(mainPkgFile, main);
  for (const p of PLATFORMS) {
    const f = path.join(npmDir, 'platforms', p.dir, 'package.json');
    const j = readJSON(f);
    j.version = main.version;
    writeJSON(f, j);
  }
  return main.version;
}

export function stage(key, bin) {
  const p = PLATFORMS.find((x) => `${x.os}-${x.cpu}` === key);
  if (!p) throw new Error(`unknown platform ${key} (known: ${PLATFORMS.map((x) => `${x.os}-${x.cpu}`).join(', ')})`);
  if (!fs.existsSync(bin)) throw new Error(`no binary at ${bin}`);
  const dest = path.join(npmDir, 'platforms', p.dir, 'bin', p.exe);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(bin, dest);
  fs.chmodSync(dest, 0o755);
  return dest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [a, b] = process.argv.slice(2);
  if (a === '--sync-versions') console.log(`version ${syncVersions()} everywhere`);
  else if (a && b) console.log(`staged ${stage(a, b)}`);
  else { console.error('usage: stage.mjs <os>-<cpu> <binary> | --sync-versions'); process.exit(2); }
}
