// Orca, the GNOME screen reader, running headless in a container
// (infra/orca), driven by keystrokes the way a user drives it.
//
//   import { Orca } from './engine/sr/orca.js';
//   const sr = await Orca.start();               // one container, one Orca
//   await sr.open('http://127.0.0.1:4101/');
//   const step = await sr.press('nextHeading');   // { command, keys, speech, where }
//   sr.transcript();                              // every step so far
//   await sr.close();
//
// `speech` is exactly what Orca sent to speech-dispatcher, captured as text
// with timestamps; `where` is the DOM element under Orca's caret and the
// element with keyboard focus, read from Chromium afterwards.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
export const IMAGE = 'wrkr-orca';
const DISTRO = 'Ubuntu';
const onWindows = process.platform === 'win32';

// Orca's default ("desktop") key bindings. Structural navigation keys are
// single letters in browse mode; the Orca modifier is Insert.
export const COMMANDS = {
  sayAll: 'KP_Add',
  top: 'ctrl+Home',
  bottom: 'ctrl+End',
  nextItem: 'Down',
  prevItem: 'Up',
  nextHeading: 'h',
  prevHeading: 'shift+h',
  nextLink: 'k',
  prevLink: 'shift+k',
  nextFormField: 'f',
  prevFormField: 'shift+f',
  nextLandmark: 'm',
  prevLandmark: 'shift+m',
  nextButton: 'b',
  nextTable: 't',
  nextList: 'l',
  nextGraphic: 'g',
  tab: 'Tab',
  shiftTab: 'shift+Tab',
  activate: 'Return',
  space: 'space',
  escape: 'Escape',
  whereAmI: 'KP_Enter',
  toggleBrowseMode: 'Insert+a',
  // Orca's elements lists (GTK dialogs listing headings/links/form fields/landmarks).
  headingsList: 'alt+shift+h',
  linksList: 'alt+shift+k',
  formFieldsList: 'alt+shift+f',
  landmarksList: 'alt+shift+m',
};

// Speech settle windows: Orca speaks asynchronously, so a step ends when
// speech has been quiet for `quiet` ms.
// How a step ends (see agent.mjs sync): by default when Orca has echoed the
// sentinel key pressed after the command, plus `quiet` ms for speech from
// asynchronous events (focus changes). Say-all ends when speech goes quiet,
// since any key press would stop it.
const SETTLE = {
  default: { quiet: 400, max: 15000 },
  escape: { quiet: 300, max: 6000 },
  tab: { quiet: 700, max: 15000 },
  shiftTab: { quiet: 700, max: 15000 },
  activate: { quiet: 1200, max: 15000 },
  space: { quiet: 1200, max: 15000 },
  sayAll: { mode: 'quiet', first: true, min: 1000, quiet: 3000, max: 180000 },
};

const wslPath = (p) => (onWindows ? p.replace(/^([A-Za-z]):\\/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/') : p);

function dockerCmd(args) {
  return onWindows ? ['wsl', ['-d', DISTRO, '-u', 'root', '-e', 'docker', ...args]] : ['docker', args];
}

/** True if the container image is built (and Docker reachable). */
export function available() {
  const [cmd, args] = dockerCmd(['image', 'inspect', IMAGE, '--format', '{{.Id}}']);
  return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;
}

/** Build infra/orca into the `wrkr-orca` image. */
export function build() {
  const [cmd, args] = dockerCmd(['build', '-t', IMAGE, wslPath(resolve(ROOT, 'infra/orca'))]);
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('docker build failed');
}

// 127.0.0.1:<port> on the Docker host -> <container bridge IP>:<container port>
// of the container publishing that port.
const resolved = new Map();
export function resolveLoopback(url) {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) return url;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (!resolved.has(port)) {
    const run = (args) => { const [c, a] = dockerCmd(args); return spawnSync(c, a, { encoding: 'utf8' }).stdout.trim(); };
    const name = run(['ps', '--filter', `publish=${port}`, '--format', '{{.Names}}']).split(/\s+/)[0];
    if (!name) throw new Error(`no container publishes port ${port}`);
    const ip = run(['inspect', name, '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}']);
    const ports = JSON.parse(run(['inspect', name, '--format', '{{json .NetworkSettings.Ports}}']) || '{}');
    const inner = Object.entries(ports).find(([, b]) => (b ?? []).some((x) => x.HostPort === port))?.[0]?.split('/')[0];
    if (!ip || !inner) throw new Error(`cannot resolve ${name} on the bridge network`);
    resolved.set(port, `${ip}:${inner}`);
  }
  return `${u.protocol}//${resolved.get(port)}${u.pathname}${u.search}${u.hash}`;
}

// bench/act/cache is not in git; a worktree uses the main checkout's copy.
function actCacheDir() {
  const own = resolve(ROOT, 'bench/act/cache');
  if (existsSync(own)) return own;
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  return resolve(common, '..', 'bench/act/cache');
}

export class Orca {
  /**
   * @param {object} o
   * @param {'offline'|'loopback'} [o.network] 'offline': no network at all;
   *   pages come from the ACT cache or bench/sr-fixtures (`fixture:<file>`),
   *   served inside the container. 'loopback': pages published on the
   *   Docker host's 127.0.0.1 (the sandbox apps); the container joins Docker's
   *   bridge network and opens the publishing container directly, and
   *   Chromium is limited to that one origin by a proxy allowlist. (Sharing
   *   the host's network namespace instead leaves Orca unable to see
   *   Chromium; see RESULTS.md.)
   */
  static async start({ network = 'loopback', actCache = actCacheDir(),
    fixtures = resolve(ROOT, 'bench/sr-fixtures'), log = false } = {}) {
    const sr = new Orca();
    const name = `wrkr-orca-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const args = ['run', '-i', '--rm', '--name', name, '--shm-size=512m',
      '--network', network === 'offline' ? 'none' : 'bridge', '-v', `${wslPath(fixtures)}:/fixtures:ro`];
    if (network === 'offline') args.push('-v', `${wslPath(actCache)}:/act:ro`);
    // Development: use the working tree's container scripts without a rebuild.
    if (process.env.WRKR_ORCA_DEV) {
      const dev = { 'agent.mjs': '/sr/agent.mjs', 'session.sh': '/sr/session.sh', 'capture.py': '/usr/lib/speech-dispatcher-modules/sd_capture', 'speechd/speechd.conf': '/etc/speech-dispatcher/speechd.conf', 'orca/user-settings.conf': '/home/sr/.local/share/orca/user-settings.conf', 'pyhook/sitecustomize.py': '/sr/pyhook/sitecustomize.py' };
      for (const [f, to] of Object.entries(dev)) args.push('-v', `${wslPath(resolve(ROOT, 'infra/orca', f))}:${to}:ro`);
    }
    // Distinct display and ports per container (they share loopback under --network host).
    const slot = 100 + Math.floor(Math.random() * 800);
    sr.pagePort = 18000 + slot;
    args.push('-e', `SR_DISPLAY=${slot}`, '-e', `SR_CDP_PORT=${19000 + slot}`, '-e', `SR_PAGE_PORT=${sr.pagePort}`);
    args.push(IMAGE);
    const [cmd, cargs] = dockerCmd(args);
    sr.name = name;
    sr.network = network;
    sr.proc = spawn(cmd, cargs, { stdio: ['pipe', 'pipe', 'pipe'] });
    sr.stderr = '';
    sr.proc.stderr.on('data', (d) => { sr.stderr = (sr.stderr + d).slice(-20000); if (log) process.stderr.write(d); });
    sr.waiters = new Map();
    sr.nextId = 1;
    sr.steps = [];
    const ready = new Promise((res, rej) => {
      sr.proc.on('exit', (code) => {
        const err = new Error(`orca container exited (${code}): ${sr.stderr.slice(-2000)}`);
        rej(err);
        for (const w of sr.waiters.values()) w.rej(err);
        sr.waiters.clear();
      });
      createInterface({ input: sr.proc.stdout }).on('line', (line) => {
        let m;
        try { m = JSON.parse(line); } catch { return; }
        if (m.ready) return res();
        const w = sr.waiters.get(m.id);
        if (!w) return;
        sr.waiters.delete(m.id);
        m.ok ? w.res(m) : w.rej(new Error(m.error));
      });
    });
    await ready;
    return sr;
  }

  request(op, params = {}, timeout = 240000) {
    const id = this.nextId++;
    this.proc.stdin.write(JSON.stringify({ id, op, ...params }) + '\n');
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.waiters.delete(id); rej(new Error(`${op} timed out`)); }, timeout);
      this.waiters.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
    });
  }

  /** Load a page. ACT cache URLs are served from inside the container. */
  async open(url) {
    let target = url;
    const params = {};
    if (url.startsWith('fixture:')) {
      target = `http://127.0.0.1:${this.pagePort}/__fx/${url.slice(8)}`;
    } else if (this.network === 'offline') {
      const u = new URL(url);
      params.origin = u.origin;
      target = `http://127.0.0.1:${this.pagePort}${u.pathname}${u.search}`;
    } else {
      target = resolveLoopback(url);
      params.allow = [new URL(target).origin];
    }
    this.steps = [];
    this.url = url;
    this.mode = 'browse';
    let r;
    try { r = await this.request('open', { url: target, ...params }); }
    catch (e) { if (!/timed out/.test(e.message)) throw e; r = await this.request('open', { url: target, ...params }); }
    this.steps.push({ command: 'open', keys: null, speech: r.speech, where: r.where, ms: r.loadMs });
    return r;
  }

  /** Press a named command (see COMMANDS) or raw xdotool keys. */
  async press(command, settle) {
    const keys = COMMANDS[command] ?? command;
    const t0 = Date.now();
    const r = await this.request('press', { keys, settle: settle ?? SETTLE[command] ?? SETTLE.default });
    // Speech that arrived after the previous step ended belongs to that step.
    const prev = this.steps[this.steps.length - 1];
    if (prev && r.stray?.length) (prev.late ??= []).push(...r.stray);
    // Track the mode Orca last announced (it says "Focus mode" / "Browse mode").
    for (const u of [...(r.stray ?? []), ...r.speech]) {
      const m = /\b(focus|browse) mode\b/i.exec(u.text);
      if (m) this.mode = m[1].toLowerCase();
    }
    const step = { command, keys, speech: r.speech, before: r.before, where: r.where, ms: Date.now() - t0 };
    this.steps.push(step);
    return step;
  }

  /** Evaluate an expression in the page (read-only use: state, DOM facts). */
  async eval(expr) { return (await this.request('eval', { expr })).value; }

  /** Wait for speech to go quiet; returns what was said meanwhile. */
  async listen(settle = SETTLE.default) { return (await this.request('speech', settle)).speech; }

  /** Chromium's accessibility tree, reduced and tied to DOM elements (see agent facts). */
  async facts(roles = []) { return (await this.request('facts', { roles })).nodes; }

  /** Chromium's accessibility tree (what it exposes to AT-SPI). */
  async axtree() { return (await this.request('axtree')).nodes; }

  /** Every step since the last open(). */
  transcript() { return { url: this.url, screenReader: 'Orca', steps: this.steps }; }

  async close() {
    try { await this.request('quit', {}, 5000); } catch {}
    this.proc.stdin.end();
    await new Promise((r) => { if (this.proc.exitCode !== null) r(); else { this.proc.on('exit', r); setTimeout(r, 5000); } });
  }
}
