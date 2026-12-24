// Code with a memory, used in sequences: a store, a service, an object, a module whose functions share
// a value. What a function does then depends on what ran before it: closing a tab does nothing while
// there is only one. So the changed function runs after every short sequence of the others, shortest
// first, each time on a fresh copy; the same sequences on both versions. The first one whose record
// differs is also the shortest way to show the change.

import { sameStep } from './calls.js';

const STEP_MS = 10_000;   // one step; the guest itself gives a call one second

/** Every way to start: nothing, each one, each two of the others (and the changed one itself). */
function* starts(names) {
  yield [];
  for (const a of names) yield [a];
  for (const a of names) for (const b of names) yield [a, b];
}

/** Strings and numbers a value holds, each once: what a caller of these functions could pass on. */
function scalars(v, out = new Set(), depth = 0) {
  if (depth > 6 || out.size > 50) return out;
  if (typeof v === 'string' || typeof v === 'number') out.add(v);
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) if (k !== '$') scalars(v[k], out, depth + 1);
  return out;
}

/**
 * What one sequence does on one side: a record per step, or null when there is no such choice of arguments (or the
 * guest has stopped). A sequence is [[function, which choice of arguments], ...]. The choices for a function's
 * arguments: the values made for it, then its first ones with a string or number that the state holds or an earlier
 * call answered in place of its first argument (an id that is really there).
 */
export async function record({ of, path, make, names, values }, guest, sequence) {
  const said = async (question) => (await guest.ask(question, STEP_MS)).results[0];
  const begun = await said({ path, fresh: of, ...(make ? { make } : {}) });
  if (!begun || begun.error || begun.timeout) return null;
  const out = [];
  const step = async (name, args) => { return (await said({ step: name, args }))?.step ?? null; };
  for (const [name, choice] of sequence) {
    const own = values[name] ?? ['[]'];
    let args = own[Math.min(choice, own.length - 1)];
    if (choice >= own.length) {
      const held = [...scalars(out.map((s) => s.value), scalars((out.at(-1) ?? begun).state))], first = JSON.parse(own[0]);
      if (choice - own.length >= held.length || !first.length) return null;
      first[0] = held[choice - own.length];
      args = JSON.stringify(first);
    }
    const s = await step(name, args);
    if (!s) return null;
    out.push(s);
  }
  // What the last call did to the rest shows when the rest is used: every function once more.
  const rest = await Promise.all(names.map((name) => step(name, (values[name] ?? ['[]'])[0])));
  return rest.includes(null) ? null : [...out, ...rest];
}

/**
 * The shortest sequence that two sides (guests.js keep) do not answer alike, or null when there is none `until` then.
 * plan: { of, path, make?, names: [function], changed: [function], values: { function: [encoded arguments] } }
 */
export async function firstDifference(plan, sides, until) {
  // A step that does nothing makes no difference to what comes after it: a sequence that starts so is a shorter one.
  const idle = new Set();
  for (const before of starts(plan.names)) {
    if (before.length > 1 && idle.has(before[0])) continue;
    lasts: for (const last of plan.changed) {
      const made = plan.values[last] ?? ['[]'], takes = JSON.parse(made[0]).length > 0;
      // The values made for it, then those the state holds, until it holds no more.
      for (let choice = 0; choice < made.length || takes; choice++) {
        if (Date.now() > until) return null;
        const sequence = [...before.map((x) => [x, 0]), [last, choice]];
        const [base, head] = await Promise.all(sides.map((s) => record(plan, s, sequence)));
        if (!base || !head) break;
        if (base.some((s, i) => !sameStep(s, head[i]))) return sequence;
        const still = before.findIndex((_, i) => base[i].idle && head[i].idle);
        if (still === 0) idle.add(before[0]);
        if (still >= 0) break lasts;
      }
    }
  }
  return null;
}
