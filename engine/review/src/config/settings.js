// Your choice of who runs the AI, remembered per user (not per repo, never in git):
//   ~/.config/thewrkr/settings.json  (WRKR_CONFIG_DIR overrides the folder)
// Environment variables and flags always win over this file.
import { allows, agentAllowed } from '../model/ai-policy.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function settingsPath() {
  const dir = process.env.WRKR_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'thewrkr');
  return path.join(dir, 'settings.json');
}

export function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); } catch { return {}; }
}

export function writeSettings(patch) {
  const p = settingsPath();
  const next = { ...readSettings(), ...patch };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/** Apply the saved choice to this process unless the environment already says otherwise. */
export function applySettings() {
  const s = readSettings();
  const ai = s.ai || {};
  const envSaysSomething = process.env.WRKR_AGENT || process.env.WRKR_AGENT_CMD || process.env.WRKR_AI;
  if (envSaysSomething) return s;
  // A saved choice the AI policy rules out is not applied.
  if (ai.mode && ai.mode !== 'none' && !allows(ai.mode === 'cloud' ? 'credits' : ai.mode)) return s;
  if (ai.mode === 'agent' && ai.agent && !agentAllowed(ai.agent)) return s;
  if (ai.mode === 'agent' && ai.agent) process.env.WRKR_AGENT = ai.agent;
  if (ai.mode) process.env.WRKR_AI = ai.mode;
  return s;
}
