// What a model call costs, from the usage the provider reports, and what we
// bill for it. Prices are USD per million tokens. Cache writes (5-minute TTL)
// cost 1.25x input; cache reads are the listed price. Batch is half price on
// every token kind.
export const MARGIN = 0.55;

export const PRICES = {
  'claude-haiku-5-5': { provider: 'anthropic', input: 0.10, output: 0.50, cacheRead: 0.01 },
  'claude-sonnet-5-5': { provider: 'anthropic', input: 2, output: 10, cacheRead: 0.20 },
  'claude-opus-5-5': { provider: 'anthropic', input: 4, output: 20, cacheRead: 0.20 },
  // Backup provider. List prices as configured; check them against the
  // provider's page before quoting (WRKR_OPENAI_PRICES='{"input":..,"output":..,"cacheRead":..}').
  'gpt-5.1': { provider: 'openai', input: 1.25, output: 10, cacheRead: 0.125, verify: true },
  'gpt-5.1-mini': { provider: 'openai', input: 0.25, output: 2, cacheRead: 0.025, verify: true },
  mock: { provider: 'mock', input: 0, output: 0, cacheRead: 0 },
};

export function priceOf(model) {
  if (/^gpt|^o\d/.test(model) && process.env.WRKR_OPENAI_PRICES) return { provider: 'openai', ...JSON.parse(process.env.WRKR_OPENAI_PRICES) };
  return PRICES[model] ?? PRICES[model.replace(/-\d{8}$/, '')] ?? null;
}

// usage: { input, cacheWrite, cacheRead, output } (tokens). -> USD, or null when the model has no price.
export function costOf(model, usage, { batch = false } = {}) {
  const p = priceOf(model);
  if (!p) return null;
  const m = batch ? 0.5 : 1;
  return m * ((usage.input ?? 0) * p.input + (usage.cacheWrite ?? 0) * p.input * 1.25 + (usage.cacheRead ?? 0) * p.cacheRead + (usage.output ?? 0) * p.output) / 1e6;
}

// Hosted is always cheaper than BYOK, and earns. `byokCost` is what the same work costs
// on the customer's own key (the same calls at list price, batched only if they asked for
// batch, plus the calls a shared-library fix saved). The price aims at PRICE_SHARE of it
// (half: the customer keeps half the saving), never below our cost + MARGIN, and never
// above BYOK_SHARE of it: the guarantee wins over the margin. Our cost is low because of
// what only the cloud has: batch by default, the shared fix library, a prompt cache warmed
// by every customer, learned maps kept between runs, cheaper runners (runBilling below).
// BYOK: the customer's key pays the provider, so the tokens are theirs and we bill none.
export const BYOK_SHARE = 0.9;
export const PRICE_SHARE = Number(process.env.WRKR_PRICE_SHARE ?? 0.5);
export function priceFor(cost, byokCost) {
  return Math.min(Math.max(byokCost * PRICE_SHARE, cost * (1 + MARGIN)), byokCost * BYOK_SHARE);
}
export function billing(cost, { byok = false, byokCost = null } = {}) {
  if (byok) return { cost, price: 0, margin: 0, paidBy: byok === 'agent' ? 'your plan (your coding agent)' : 'customer key (BYOK)' };
  const ref = byokCost ?? cost;
  const price = priceFor(cost, ref);
  return { cost, byokCost: ref, price, margin: price - cost, saving: ref - price, paidBy: 'hosted key' };
}

// A whole cloud run: browser time plus model calls, ours against the same run on the
// customer's own CI with their own key. What makes ours cheaper (measured, run20 2026-12-08):
//   - learn once: the app's learned map is kept between runs. A fresh CI runner learns again
//     every time: Portainer 9875 s first learn, 546 s cached; Vikunja 2362 s -> 169 s;
//     Mealie 2771 s -> 200 s (10-30x).
//   - our runners cost less a minute than hosted CI: GitHub-hosted Linux 4-core is $0.012/min
//     after the 2026-01 cut; a dedicated 4 vCPU server is ~$0.15/h ($0.0025/min) after
//     Hetzner's 2026-06 rise. Rates are settings, checked against the providers' pages.
//   - model calls: batch by default, the shared fix library, a fleet-warmed cache (billing above).
// byokSeconds: what the run takes on a fresh runner, the app's first-learn time.
// USD per second, ours and the BYOK reference, from the settings (an empty value is the default).
export function runnerRates(env = process.env) {
  const n = (v, d) => (v === undefined || v === '' ? d : Number(v));
  return { ours: n(env.WRKR_RUNNER_USD_PER_HOUR, 0.15) / 3600, byok: n(env.WRKR_BYOK_RUNNER_USD_PER_MIN, 0.012) / 60 };
}
export const RUNNER = runnerRates();
export function runBilling({ seconds = 0, byokSeconds = seconds, tokens = 0, byokTokens = tokens, byok = false, runner = RUNNER } = {}) {
  const compute = seconds * runner.ours, byokCompute = byokSeconds * runner.byok;
  const cost = compute + (byok ? 0 : tokens);
  const byokCost = byokCompute + (byok ? 0 : byokTokens); // their key in our cloud: tokens are theirs both ways
  const price = priceFor(cost, byokCost);
  return { compute, byokCompute, cost, byokCost, price, margin: price - cost, saving: byokCost - price, profitable: price > cost, cheaper: price < byokCost };
}

// The Cloud plan: each run priced as above (at least MIN_RUN, never above BYOK_SHARE of its
// BYOK cost), and an app's month never billed above CAP_MONTH for up to RUNS_INCLUDED runs;
// runs past that are priced one by one again. Seats are unlimited: we charge for work, not
// people. The cap is set so the heaviest measured app (Portainer, $0.073 a cached run) still
// earns at RUNS_INCLUDED runs: $73 against $99.
export const PLAN = { MIN_RUN: 0.05, CAP_MONTH: 99, RUNS_INCLUDED: 1000 };
export function monthBill(runs) {
  const priced = runs.map((r) => ({ ...r, price: Math.min(Math.max(r.price, PLAN.MIN_RUN), r.byokCost * BYOK_SHARE) }));
  const inPlan = priced.slice(0, PLAN.RUNS_INCLUDED), past = priced.slice(PLAN.RUNS_INCLUDED);
  const sum = (a, k) => a.reduce((n, r) => n + r[k], 0);
  const bill = Math.min(sum(inPlan, 'price'), PLAN.CAP_MONTH) + sum(past, 'price');
  const cost = sum(priced, 'cost'), byokCost = sum(priced, 'byokCost');
  return { runs: runs.length, bill, cost, byokCost, margin: bill - cost, cheaper: bill < byokCost, profitable: bill > cost, capped: sum(inPlan, 'price') > PLAN.CAP_MONTH, items: priced };
}

export const usd = (x) => (x == null ? 'n/a' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);
