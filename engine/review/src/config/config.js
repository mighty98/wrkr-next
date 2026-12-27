// Optional repo config: .wrkr.yml (or .wrkr.yaml / .wrkr.json) at the repo root.
// Every key is optional; zero config is the default.
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { FILES, settingsText } from '../../../config/index.js';

export const DEFAULTS = {
  minSeverity: 'low',   // low | medium | high | critical
  maxFindings: 0,       // 0 = no cap
  ignore: [],           // globs never reviewed
  show: 'brief',        // brief: only what breaks, and how many less important things there are | all: those too
  effort: 'medium',     // how hard each reader thinks
  concurrency: 12,      // readers at the same time
  failOn: 'none',       // CI gate: none | critical | high | medium | low
  rules: [],            // extra instructions for the reviewer, e.g. "All SQL goes through db/query.ts"
};

export function loadConfig(root, explicit) {
  for (const f of explicit ? [explicit] : FILES) {
    const p = explicit ?? path.join(root, f), raw = !explicit ? settingsText(root, f) : fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (raw === null) continue;
    const data = p.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw);
    const review = data && (data.review || data);
    return { ...DEFAULTS, ...camel(review || {}), _path: p };
  }
  return { ...DEFAULTS };
}

function camel(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k.replace(/[_-](\w)/g, (_, c) => c.toUpperCase())] = v;
  return out;
}

export function globToRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(p, globs) {
  return (globs || []).some((g) => globToRe(g).test(p) || globToRe(`**/${g}`).test(p));
}
