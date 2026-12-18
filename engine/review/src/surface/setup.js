// `wrkr-review setup`: pick who runs the AI, once, in plain words. Every coding
// agent on this computer is listed with its status (Ready, Sign in needed, Not
// installed, Blocked by policy) and the reason; picking one that needs a sign-in
// offers "Sign in now?", which runs the agent's own login and comes back Ready.
// `wrkr-review ai`: one line saying what runs the AI right now.
// `wrkr-review agents [--check] [--json]`: the list alone; `wrkr-review signin <agent>`.
import readline from 'node:readline/promises';
import { listAgents, allStatuses, agentStatus, signIn, rememberAgents, STATUS_TEXT } from '../model/agents.js';
import { hasKey, aiSource } from '../model/llm.js';
import { readSettings, writeSettings, settingsPath } from '../config/settings.js';

const tty = () => process.stdin.isTTY && process.stdout.isTTY && !process.env.CI;
const c = (code, s) => (process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = (s) => c('1', s), dim = (s) => c('2', s), green = (s) => c('32', s), yellow = (s) => c('33', s), red = (s) => c('31', s);
const tone = { ready: green, signin: yellow, blocked: red, missing: dim, unknown: yellow };
const out = (s = '') => process.stdout.write(s + '\n');

/** Every way to run the AI, agents first, with a status for each. */
export async function choices({ deep = false } = {}) {
  const agents = await allStatuses({ deep });
  rememberAgents(await listAgents());
  const list = agents.map((a) => ({
    key: `agent:${a.id}`, mode: 'agent', agent: a.id, label: a.label,
    title: `Use ${a.label} on this computer`,
    status: a.status, reason: a.reason, signIn: a.signIn,
    detail: a.status === 'ready' ? 'No key. Your own plan pays. Your code goes only where your agent already sends it.' : a.reason,
    ready: a.status === 'ready',
  }));
  list.push({ key: 'key', mode: 'key', title: 'Use my own API key', status: hasKey() ? 'ready' : 'signin', reason: hasKey() ? 'ANTHROPIC_API_KEY is set.' : 'Set ANTHROPIC_API_KEY first.', detail: `${hasKey() ? 'ANTHROPIC_API_KEY is set.' : 'Set ANTHROPIC_API_KEY first.'} You pay Anthropic directly, about $0.25 a review.`, ready: hasKey() });
  list.push({ key: 'cloud', mode: 'cloud', title: 'Use thewrkr Cloud', status: process.env.WRKR_API_KEY ? 'ready' : 'signin', detail: process.env.WRKR_API_KEY ? 'WRKR_API_KEY is set. From $0.50 a review from your credit; works in CI.' : 'Set WRKR_API_KEY (from thewrkr.com). From $0.50 a review; works in CI.', ready: !!process.env.WRKR_API_KEY });
  list.push({ key: 'none', mode: 'none', title: 'No AI', status: 'ready', detail: 'Free. Blast radius, checked facts and bloat only.', ready: true });
  return list;
}

const label = (x) => (x.mode === 'agent' ? tone[x.status](STATUS_TEXT[x.status]) : x.ready ? green('ready') : dim('not set up'));

export function statusLine() {
  const s = aiSource();
  if (s.mode === 'none' && process.env.WRKR_API_KEY) return 'AI: thewrkr Cloud (your credit)';
  return `AI: ${s.text}`;
}

export async function runAgents({ deep = false, json = false } = {}) {
  const all = await allStatuses({ deep });
  if (json) { out(JSON.stringify(all, null, 2)); return 0; }
  for (const a of all) {
    out(`${bold(a.label.padEnd(22))} ${tone[a.status](STATUS_TEXT[a.status])}`);
    out(`  ${dim(a.reason || '')}`);
    if (a.status === 'signin' && a.signIn) out(`  ${dim(`Sign in: wrkr-review signin ${a.id}   (runs: ${a.signIn})`)}`);
  }
  if (!deep) out(dim('\nA policy block only shows when the agent answers: `wrkr-review agents --check` asks each one for a one-word reply.'));
  return 0;
}

export async function runSignIn(id) {
  const list = await listAgents();
  const entry = list.find((e) => e.id === id);
  if (!entry) { out(`No agent called "${id}". Try: wrkr-review agents`); return 2; }
  if (!entry.installed) { out(`${entry.label} is not installed.`); return 2; }
  const r = await signIn(entry, { interactive: tty(), onStep: (s) => out(dim(s)) });
  out(`${entry.label}: ${tone[r.status](STATUS_TEXT[r.status])}${r.reason ? ` ${dim(`(${r.reason})`)}` : ''}`);
  return r.status === 'ready' ? 0 : 1;
}

/**
 * First run with no AI set up, in a terminal, with an agent ready: ask once
 * (default yes) and remember the answer either way.
 */
export async function offerAgent() {
  if (!tty() || readSettings().ai || hasKey() || process.env.WRKR_API_KEY || process.env.WRKR_AGENT || process.env.WRKR_AGENT_CMD) return false;
  const list = await listAgents();
  const entry = list.find((e) => e.installed);
  if (!entry) return false;
  const s = await agentStatus(entry);
  if (s.status !== 'ready') return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const ans = (await rl.question(`${entry.label} is on this computer. Use it to run the AI review? No key needed; your ${entry.label} plan pays. [Y/n] `)).trim().toLowerCase();
  rl.close();
  const yes = !ans || ans.startsWith('y');
  writeSettings({ ai: yes ? { mode: 'agent', agent: entry.id } : { mode: 'none' } });
  process.stderr.write(dim(yes ? 'Saved. Change it any time with `wrkr-review setup`.\n' : 'OK, static checks only. Change it with `wrkr-review setup`.\n'));
  if (yes) process.env.WRKR_AGENT = entry.id;
  return yes;
}

export async function runSetup({ pick, deep = false } = {}) {
  out(bold('Who should run the AI for your reviews?'));
  out(dim('Checking the coding agents on this computer…'));
  const list = await choices({ deep });
  const saved = readSettings().ai;
  out();
  list.forEach((x, i) => {
    const cur = saved && ((saved.mode === 'agent' && x.agent === saved.agent) || (saved.mode !== 'agent' && saved.mode === x.mode)) ? ' ' + bold('(current)') : '';
    out(`  ${bold(String(i + 1).padStart(2))}  ${x.title}  ${label(x)}${cur}`);
    out(`      ${dim(x.detail || '')}`);
  });
  out();
  let choice = pick ? list.find((x) => x.key === pick || x.agent === pick || x.mode === pick) : null;
  if (!choice) {
    if (!tty()) { out(`Pick one with: wrkr-review setup --use <${list.map((x) => x.agent || x.mode).join('|')}>`); return 2; }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const firstReady = list.findIndex((x) => x.ready && x.mode === 'agent');
    const def = firstReady >= 0 ? firstReady + 1 : list.length;
    const ans = (await rl.question(`Choose 1-${list.length} [${def}]: `)).trim();
    rl.close();
    choice = list[(ans ? Number(ans) : def) - 1];
    if (!choice) { out('Nothing changed.'); return 2; }
  }
  if (choice.mode === 'agent' && choice.status === 'signin' && tty()) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ans = (await rl.question(`${choice.label} needs you to sign in. Sign in now? [Y/n] `)).trim().toLowerCase();
    rl.close();
    if (!ans || ans.startsWith('y')) {
      const entry = (await listAgents()).find((e) => e.id === choice.agent);
      const r = await signIn(entry, { interactive: true, onStep: (s) => out(dim(s)) });
      choice = { ...choice, status: r.status, ready: r.status === 'ready', detail: r.reason };
      out(`${choice.label}: ${label(choice)}`);
    }
  }
  if (choice.mode === 'agent' && choice.status === 'missing') { out(choice.detail); return 2; }
  if (!choice.ready) out(`Saved, but it is not ready yet: ${choice.detail}`);
  writeSettings({ ai: choice.mode === 'agent' ? { mode: 'agent', agent: choice.agent } : { mode: choice.mode } });
  out(`${green('Saved.')} ${choice.title}. ${dim(`(${settingsPath()})`)}`);
  if (choice.mode === 'agent' && choice.ready) out(dim('Try it: wrkr-review'));
  return 0;
}
