// Every model call of a run, with the tokens the provider reported and what
// they cost. A spend cap stops the run before a call that could pass it.
// `file`: the summary is written there after every call, so a run stopped
// part-way still says what it spent.
import { writeFileSync } from 'node:fs';
import { costOf, usd } from './pricing.js';

export class CapReached extends Error {}

export class Ledger {
  constructor({ cap = null, file = null, paidBy = 'your key' } = {}) { this.cap = cap; this.file = file; this.paidBy = paidBy; this.calls = []; }

  get spent() { return this.calls.reduce((n, c) => n + (c.cost ?? 0), 0); }

  // Before a call: its worst case (all input uncached, max output) must fit under the cap.
  reserve(worst) {
    if (this.cap != null && this.spent + worst > this.cap) throw new CapReached(`spend cap ${usd(this.cap)} reached (${usd(this.spent)} spent, next call up to ${usd(worst)})`);
  }

  record({ task, step, result }) {
    const usage = result.usage;
    const cost = costOf(result.model, usage, { batch: result.batch });
    this.calls.push({ task, step, provider: result.provider, model: result.model, batch: !!result.batch, ...(result.fellBack ? { fellBack: result.fellBack } : {}), ...(result.simulated ? { simulated: true } : {}), usage, cost });
    if (this.file) writeFileSync(this.file, JSON.stringify({ ...this.summary(), at: new Date().toISOString() }, null, 1));
    return cost;
  }

  byTask() {
    const m = new Map();
    for (const c of this.calls) {
      const t = m.get(c.task) ?? { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0 };
      t.calls++; for (const k of ['input', 'cacheWrite', 'cacheRead', 'output']) t[k] += c.usage[k] ?? 0; t.cost += c.cost ?? 0;
      m.set(c.task, t);
    }
    return m;
  }

  summary() {
    const tok = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    const byModel = {};
    for (const c of this.calls) {
      for (const k of Object.keys(tok)) tok[k] += c.usage[k] ?? 0;
      const b = (byModel[`${c.provider}/${c.model}${c.batch ? ' (batch)' : ''}`] ??= { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0 });
      b.calls++; for (const k of Object.keys(tok)) b[k] += c.usage[k] ?? 0; b.cost += c.cost ?? 0;
    }
    const cost = this.spent;
    return { calls: this.calls.length, tokens: tok, byModel, fellBack: this.calls.filter((c) => c.fellBack).length, simulated: this.calls.some((c) => c.simulated), unpriced: this.calls.filter((c) => c.cost == null).length, cap: this.cap, cost, paidBy: this.paidBy };
  }
}
