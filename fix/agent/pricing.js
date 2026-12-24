// What a model call costs, from the usage the provider reports. Prices are USD per million tokens. Cache writes (5-minute TTL)
// cost 1.25x input; cache reads are the listed price. Batch is half price on
// every token kind.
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

export const usd = (x) => (x == null ? 'n/a' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);
