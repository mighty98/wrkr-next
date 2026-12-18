// Decision layer: answers judgement questions with the fine-tuned, calibrated
// Laya model (engine/decide/server.py, loaded once per process).
//
//   import { decide, fieldsFor, close } from './decide/index.js';
//   const r = await decide('link-in-context-descriptive', fields);
//   // r = { answer: 'pass' | 'fail', probability: P(fail), kind: 'fail' | 'review' }
//
// Policy: kind is 'fail' only when the calibrated P(fail) reaches the level
// chosen on validation data to keep precision at the deterministic checks'
// measured precision (RESULTS.md); everything else stays 'review'. If the model
// is not installed, decide() resolves to null and callers keep 'review'.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { QUESTIONS, FROM_CHECK, renderInput } from './questions.js';

export { QUESTIONS, FROM_CHECK, renderInput };
export { fields as fieldsFor, targets } from './collect.js';

const here = dirname(fileURLToPath(import.meta.url));
const MODEL_DIR = process.env.WRKR_LAYA_MODEL ?? join(here, 'model');
const PYTHON = process.env.WRKR_DECIDE_PYTHON
  ?? join(here, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

let server = null;

export function available() {
  return existsSync(PYTHON) && existsSync(join(MODEL_DIR, 'wrkr_calibration.json'));
}

// Levels per question type. One level is fitted for all types (validation is
// too small per type); a type can be pinned to 'review only' with null.
export function policy() {
  if (!available()) return null;
  const { level, temperature } = JSON.parse(readFileSync(join(MODEL_DIR, 'wrkr_calibration.json'), 'utf8'));
  return { temperature, levels: Object.fromEntries(Object.keys(QUESTIONS).map((t) => [t, level ?? null])) };
}

function start() {
  const proc = spawn(PYTHON, [join(here, 'server.py')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, WRKR_LAYA_MODEL: MODEL_DIR } });
  const pending = new Map();
  let ready;
  const readyP = new Promise((res, rej) => { ready = { res, rej }; });
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.ready) return ready.res(msg);
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (!pending.size) hold(false);
    if (p) (msg.error ? p.rej(new Error(msg.error)) : p.res(msg));
  });
  proc.on('exit', (code) => {
    ready.rej(new Error(`decision server exited (${code})`));
    for (const p of pending.values()) p.rej(new Error(`decision server exited (${code})`));
    server = null;
  });
  // Keep Node alive only while answers are awaited, so an idle server never
  // holds the checker's process open.
  const hold = (on) => { for (const h of [proc, proc.stdout, proc.stdin]) (on ? h.ref : h.unref)?.call(h); };
  hold(false);
  let n = 0;
  return {
    proc,
    ask: async (req) => {
      hold(true);
      await readyP;
      const id = String(n++);
      return new Promise((res, rej) => { pending.set(id, { res, rej }); proc.stdin.write(`${JSON.stringify({ ...req, id })}\n`); });
    },
  };
}

// input: the fields object from fieldsFor()/targets(), or an already rendered string.
export async function decide(questionType, input) {
  const q = QUESTIONS[questionType];
  if (!q) throw new Error(`unknown question type ${questionType}`);
  if (!available()) return null;
  server ??= start();
  const text = typeof input === 'string' ? input : renderInput(questionType, input);
  const { p_yes: pYes } = await server.ask({ type: questionType, text, instructions: q.instructions, criteria: q.criteria });
  const probability = 1 - pYes;
  const level = policy().levels[questionType];
  return { answer: probability >= 0.5 ? 'fail' : 'pass', probability, kind: level !== null && probability >= level ? 'fail' : 'review' };
}

export function close() {
  server?.proc.stdin.end();
  server = null;
}
