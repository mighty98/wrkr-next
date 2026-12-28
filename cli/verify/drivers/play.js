// Code with a memory, used in sequences: a store, a service, an object, a module whose functions share
// a value. What a function does then depends on what ran before it: closing a tab does nothing while
// there is only one. So the changed function runs after every short sequence of the others, shortest
// first, each time on a fresh copy; the same sequences on both versions. The first one whose record
// differs is also the shortest way to show the change.

import { besides, notWhole, sameStep } from './calls.js';

const STEP_MS = 10_000;   // one step; the guest itself gives a call one second

/** Every way to start: nothing, each one, each two of the others (and the changed one itself). */
function* starts(names) {
  yield [];
  for (const a of names) yield [a];
  for (const a of names) for (const b of names) yield [a, b];
}

export const HELD = 50;   // strings and numbers of a state that are passed on

/** Strings and numbers a value holds, each once: what a caller of these functions could pass on. */
function scalars(v, out = new Set(), depth = 0) {
  if (depth > 6 || out.size > HELD) return out;
  if (typeof v === 'string' || typeof v === 'number') out.add(v);
  else if (v && typeof v === 'object') for (const x of typeof v.$ === 'string' ? [v.v] : Object.values(v)) scalars(x, out, depth + 1);
  return out;
}

/**
 * What one sequence does on one side: { steps: [record], unread: [what in it nobody can read], ran: [marks passed], aside (guests.js tidy), disturbed, lacks (guests.js) }, { none: true } when there
 * is no such choice of arguments, or { stopped: why } when the object could not be made or the guest gave no answer. A
 * sequence is [[function, which choice of arguments], ...]. The choices for a function's arguments: the values made for
 * it, then its first ones with a string or number that the state holds or an earlier call answered in place of its first
 * argument (an id that is really there).
 */
export async function record({ of, path, make, names, values }, guest, sequence) {
  const said = async (question) => (await guest.ask(question, STEP_MS)).results[0], unread = new Set(), ran = new Set(), aside = {};
  let disturbed = false;
  const lacks = [];
  const begun = await said({ path, fresh: of, ...(make ? { make } : {}) });
  if (!begun || begun.error || begun.timeout) return { stopped: begun?.error?.message ?? 'no answer', unmade: true };
  const steps = [];
  let more = false;
  const step = async (name, args) => { const r = await said({ step: name, args }); disturbed ||= !!r?.disturbed; lacks.push(r?.lacks ?? []); for (const x of r?.unread ?? []) unread.add(x); for (const x of r?.ran ?? []) ran.add(x); for (const [k, x] of Object.entries(r?.aside ?? {})) (aside[k] ??= []).push(...x); return r?.step ?? null; };
  for (const [name, choice] of sequence) {
    const own = values[name] ?? ['[]'];
    let args = own[Math.min(choice, own.length - 1)];
    if (choice >= own.length) {
      const held = [...scalars(steps.map((s) => s.value), scalars((steps.at(-1) ?? begun).state))], first = JSON.parse(own[0]);
      more ||= held.length > HELD;
      held.length = Math.min(held.length, HELD);
      if (choice - own.length >= held.length || !first.length) return { none: true };
      first[0] = held[choice - own.length];
      args = JSON.stringify(first);
    }
    const s = await step(name, args);
    if (!s) return { stopped: `no answer to ${name}()` };
    steps.push(s);
  }
  // What the last call did to the rest shows when the rest is used: every function once more.
  const rest = await Promise.all(names.map((name) => step(name, (values[name] ?? ['[]'])[0])));
  return rest.includes(null) ? { stopped: 'no answer to a call after it' } : { steps: [...steps, ...rest], unread: [...unread], ran: [...ran], aside, disturbed, lacks, more, until: steps.find((s) => s.until !== undefined)?.until };
}

/**
 * The shortest sequence that two sides (guests.js keep) do not answer alike: { sequence }. Else { tried, stopped, unread, beside }:
 * how many were used, how many of those did not come to their end, what in them nobody can read, what is not for others to see and not the same, the marks that were passed (`ran`), and whether a state held more than was passed on (`held`); with `over` when it
 * was `until` before all were used, and with `unmade`, why, when the object could not be made.
 * plan: { of, path, make?, names: [function], changed: [function], values: { function: [encoded arguments] } }
 */
export async function firstDifference(plan, sides, until) {
  // A step that does nothing makes no difference to what comes after it: a sequence that starts so is a shorter one.
  const idle = new Set(), unread = new Set(), beside = new Set(), ran = new Set();
  let tried = 0, stopped = 0, held = false;
  const so = (more) => ({ tried, stopped, held, unread: [...unread], beside: [...beside], ran: [...ran], ...more });
  for (const before of starts(plan.names)) {
    if (before.length > 1 && idle.has(before[0])) continue;
    lasts: for (const last of plan.changed) {
      const made = plan.values[last] ?? ['[]'], takes = JSON.parse(made[0]).length > 0;
      // The values made for it, then those the state holds, until it holds no more.
      for (let choice = 0; choice < made.length || takes; choice++) {
        if (Date.now() > until) return so({ over: true });
        const sequence = [...before.map((x) => [x, 0]), [last, choice]];
        const [base, head] = await Promise.all(sides.map((s) => record(plan, s, sequence)));
        if (base.unmade || head.unmade) return so({ unmade: base.unmade && head.unmade ? head.stopped : `only ${base.unmade ? 'before the change' : 'with the change'}: ${base.stopped ?? head.stopped}` });
        if (base.none && head.none) break;
        tried++;
        if (!base.steps || !head.steps) { stopped++; break; }
        for (const x of [...base.unread, ...head.unread]) unread.add(x);
        held ||= base.more || head.more;
        if (notWhole(base, head)) continue;
        const other = base.steps.findIndex((s, i) => !sameStep(s, head.steps[i]));
        // (A step that one version was not waited for to its end says nothing.)
        if (other >= 0 && !base.steps[other].timeout !== !head.steps[other].timeout) { stopped++; continue; }
        if (other >= 0) return { sequence };
        for (const x of besides(base, head)) beside.add(x);
        for (const x of [...base.ran, ...head.ran]) ran.add(x);
        const still = before.findIndex((_, i) => base.steps[i].idle && head.steps[i].idle);
        if (still === 0) idle.add(before[0]);
        if (still >= 0) break lasts;
      }
    }
  }
  return so();
}
