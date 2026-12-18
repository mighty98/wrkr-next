// Loads project settings from .env, with .env.local on top for local
// development and test overrides. Import it first in every entry point.
//
// Order, strongest first: a variable already set in the shell, then
// .env.local, then .env. .env.example lists every setting.
//
// In this repository (a checkout or a worktree under .claude/worktrees/) the
// files are looked for in the current directory and each parent, and every
// setting in them is loaded. An installed copy (under node_modules) runs inside
// someone else's project: their .env is theirs, so only wrkr's own settings
// (WRKR_* and WRKR_*, such as WRKR_API_KEY for the wrkr Cloud) are read from it, never their
// other API keys. A key for the fix agent
// (BYOK) is taken from the shell, where the user put it on purpose.
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function findDir(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.env')) || existsSync(join(dir, '.env.local'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

export const INSTALLED = fileURLToPath(import.meta.url).split(sep).includes('node_modules');
export const ENV_DIR = findDir(process.cwd());

if (ENV_DIR) {
  const file = {};
  for (const name of ['.env', '.env.local']) {
    const path = join(ENV_DIR, name);
    // An empty value (KEY=) is a placeholder, not an override.
    if (existsSync(path)) for (const [k, v] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) if (v !== '' && (!INSTALLED || k.startsWith('WRKR_') || k.startsWith('WRKR_'))) file[k] = v;
  }
  for (const [k, v] of Object.entries(file)) if (!process.env[k]) process.env[k] = v;
}
