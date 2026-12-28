// What a project says itself of how its tests are started: the commands of its own checks (GitHub's workflow files), in their order.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';

const list = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
/** `${{ matrix.x }}` and `${{ env.x }}`, as they are in the first of the job's runs; null where it asks for something only GitHub knows. */
const filled = (text, facts) => { let known = true; const out = String(text).replace(/\$\{\{\s*([\w.-]+)?.*?\}\}/g, (all, name) => { const v = /^\$\{\{\s*[\w.-]+\s*\}\}$/.test(all) ? facts[name] : undefined; if (v === undefined || typeof v === 'object') known = false; return v; }); return known ? out : null; };

/** The jobs of the project's own checks on Linux: [{ name, steps: [{ run, dir, env }] }]. A step that needs what only GitHub knows has `run` null. */
export function jobsOf(root) {
  const at = join(root, '.github', 'workflows'), out = [];
  for (const f of existsSync(at) ? readdirSync(at).filter((x) => /\.ya?ml$/.test(x)).sort() : []) {
    let flow; try { flow = YAML.parse(readFileSync(join(at, f), 'utf8')); } catch { continue; }
    // (What runs for each change. A release or a job by the clock is no check of one.)
    const on = typeof flow?.on === 'string' ? [flow.on] : Array.isArray(flow?.on) ? flow.on : Object.keys(flow?.on ?? {});
    if (!on.some((x) => x === 'push' || x === 'pull_request')) continue;
    for (const [name, job] of Object.entries(flow.jobs ?? {})) {
      const matrix = typeof job?.strategy?.matrix === 'object' ? job.strategy.matrix : {}, { include, exclude, ...axes } = matrix ?? {}, facts = {};
      for (const [k, v] of Object.entries({ ...Object.fromEntries(Object.entries(axes).map(([k, v]) => [k, list(v)[0]])), ...(Object.keys(axes).length ? {} : list(include)[0]) })) { facts[`matrix.${k}`] = v; if (v && typeof v === 'object') for (const [n, y] of Object.entries(v)) facts[`matrix.${k}.${n}`] = y; }
      if (!job?.steps || /windows|macos/i.test(filled(list(job['runs-on'])[0] ?? '', facts) ?? '')) continue;
      const env = { ...flow.env, ...job.env };
      for (const [k, v] of Object.entries(env)) facts[`env.${k}`] = v;
      out.push({ name: `${f}: ${name}`, steps: job.steps.filter((s) => s?.run).map((s) => ({ run: filled(s.run, facts), dir: filled(s['working-directory'] ?? job.defaults?.run?.['working-directory'] ?? '.', facts) ?? '.', env: Object.fromEntries(Object.entries({ ...env, ...s.env }).map(([k, v]) => [k, filled(v, facts)]).filter(([, v]) => v !== null)) })) });
    }
  }
  return out;
}

/** What the project's own checks give a program (`pytest`), or null: the words behind its name in the first command that names it. One that hangs on the shell (`$X`, a pipe's text) is not read. */
export function givenTo(root, program) {
  for (const { run, dir } of jobsOf(root).flatMap((j) => j.steps)) for (const line of (run ?? '').replace(/\\\r?\n/g, ' ').split(/\r?\n|&&|\|\||[;|]/)) {
    const words = [...line.matchAll(/(?:[^\s"']|"[^"]*"|'[^']*')+/g)].map(([w]) => w.replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b)), at = words.indexOf(program);
    // (Behind `pip install` or the like it is no command.)
    if (at < 0 || dir !== '.' || words.slice(0, at).includes('install') || /[$`<>]/.test(line)) continue;
    return words.slice(at + 1);
  }
  return null;
}
