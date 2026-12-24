// Per-user settings of the wrkr, on this computer only:
//   ~/.config/thewrkr/settings.json   (WRKR_CONFIG_DIR overrides the folder)
// Never in a repository. Holds one choice (which coding agent, `wrkr ai use`), never secrets.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export function configDir(env = process.env) {
  return env.WRKR_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'thewrkr');
}
export const settingsPath = (env = process.env) => join(configDir(env), 'settings.json');

export function readSettings(env = process.env) {
  try { return JSON.parse(readFileSync(settingsPath(env), 'utf8')); } catch { return {}; }
}

export function writeSettings(patch, env = process.env) {
  const p = settingsPath(env);
  const next = { ...readSettings(env), ...patch };
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
