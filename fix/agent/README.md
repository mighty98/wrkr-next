# wrkr fix agent

Model-written accessibility fixes for the findings the rule-based fixers (`fix/fixers.js`) leave as
suggestions. Every model fix goes through the same proof as a rule-based one, plus the repository's
tests and a screenshot diff. No model judges another model's work. A proven fix becomes a
template in **fix memory**, and the next occurrence of that pattern is fixed with no model call.

```bash
ANTHROPIC_API_KEY=... node cli/accessibility.js fix ./my-app --agent --max-cost 2     # BYOK
node cli/accessibility.js fix ./my-app --agent --batch --max-cost 2                  # CI: Batch API, half price
```

## Pipeline

| step | what | where |
|---|---|---|
| 0 | rule-based fixers first; the agent only sees what they did not fix | `fix/fixers.js` |
| 1 | **group**: one task per (source line × rule); one edit covers every instance that line renders | `context.js` `groupTasks` |
| 2 | **fix memory**: a proven template whose pattern matches exactly fixes the task deterministically; a task the model judged needs-human is not asked again while its source, element and prompt are unchanged | `memory.js` |
| 3 | **context pack**: numbered source around the line, the CSS rules that target the element (style rules), a locale file's head (text rules in i18n repos), the accessibility-snapshot excerpt and a screenshot crop from the running app, the rendered markup, what the checker said, why the rule-based fixer stopped | `context.js` `contextPack` |
| 4 | **triage + plan**, `claude-haiku-5-5`, effort low, structured output: easy / hard / needs-human, the line ranges that will change, risk | `prompts.js` `TRIAGE_SCHEMA` |
| 5 | **change**, `claude-sonnet-5-5`, effort medium: full new text of the planned line ranges, structured output; reduced to a minimal character edit and **validated**: inside the plan and the windows shown, still parses (TypeScript's parser, tag balance, JSON), no visible text added or removed, no non-accessibility attribute changed, new text through the repo's i18n function | `validate.js` |
| 6 | **prove** (`fix/index.js`): rebuild, re-scan the same pages, finding gone and nothing new on any (rule, page); then the gates: the repo's tests (if they pass unmodified) and a screenshot diff of every page (pixels changed outside the fixed elements, with a second capture of the unmodified app as the noise floor) | `fix/prove.js`, `gates.js` |
| 7 | **retry**: one in all per task. An edit rejected by validation is retried at once with the reason. An edit that fails its proof is retried on `claude-opus-5-5`, effort high, with what the measurement saw (the regressions, the test output, the pixels). Then it is a suggestion. | `index.js` `retry` |
| 8 | **learn**: each proven model fix becomes a template | `memory.js` `learn` |

Guardrails:

- Alt text is written only from the image, which the pack attaches as the image itself, as rendered. The model must say needs-human if it was not shown the image or can't tell what it means. Alt text with `altConfidence` other than `high` is proven like any fix but delivered in `suggestions.patch` as "proven, review the wording", never in `fixes.patch`.
- The validator rejects edits that change content or wording: visible words must be identical, and existing non-accessibility attributes must be unchanged. Style rules (contrast, target size, focus) may change `class`/`style`.
- Contrast fixes use the app's own colours: the pack lists the tokens that pass on the measured background and shows the theme block; the validator rejects an inline style colour, a bare colour literal in a rule and a new value for an existing token (a new token in the theme block is how a new colour comes in). Fix memory templates are held to the same check.
- With an i18n function (react-i18next, vue-i18n, svelte-i18n, ngx-translate, `$localize`, react-intl, lingui, detected by use count), a new literal `aria-label`/`alt`/`title`/`placeholder` is rejected. The repo's tests catch keys that are missing from the locale file (see the fixture).
- Every delivered fix carries the same before/after evidence as a rule-based one (`evidence/`).

## Cost

- **The stable prefix is cached.** The system prompt holds the rules, all recipes (`recipes.js`) and this repo's conventions (`conventions.js`, sorted and bounded). It is byte-identical for every task of a run and across runs of the same repo, and it is marked `cache_control: ephemeral`. Everything that varies comes after it.
- **The model ladder.** Haiku triages and plans, Sonnet writes, and Opus is used only after a failed proof. needs-human is decided at the Haiku price.
- **Grouping**: one call per source line and rule, not per instance.
- **Fix memory**: zero model cost for a pattern proven before, and for a task already judged needs-human.
- **Batch** (`--batch`): the Message Batches API, half price on every token, for CI runs that can wait.
- **Spend cap** (`--max-cost`): before each call, its worst case (all input uncached, `max_tokens` of output) must fit under the cap with the calls already in flight. Calls that don't fit are not made, and their tasks become suggestions.

Accounting (`ledger.js`, `pricing.js`): every call records its provider, model, batch flag and the
usage the provider returned (input, cache write, cache read, output). Costs are per task and per
run. `fixes.json` → `summary.agent` has the pre-run estimate, the ledger, `cost` (provider cost),
`byokCost` (the same work on the customer's own key: each call at list price, batched only if they
asked for batch, plus the calls that shared-library fixes saved), `price`, `margin`, `saving`,
`sharedFixes`, and cost per fixed finding.

**Hosted is always cheaper than BYOK, and earns.** The price aims at half of `byokCost`
(`WRKR_PRICE_SHARE`), never below our cost + 55%, never above 90% of `byokCost` (the guarantee wins
over the margin). `runBilling` prices a whole cloud run: browser time and model calls, ours against
the same run on the customer's own CI with their own key.

Why ours costs less (measured on run20, 2026-12-08):

| | Ours | BYOK on hosted CI |
|---|---|---|
| Learned app map | kept between runs: Portainer 546 s, Vikunja 169 s, Mealie 200 s | learned again on every fresh runner: 9875 s, 2362 s, 2771 s |
| Runner minute | ~$0.0025 (dedicated 4 vCPU at ~$0.15/h) | $0.012 (GitHub-hosted Linux 4-core, 2026) |
| Model calls | batch by default, shared fix library, fleet-warmed cache | list price, own repo's memory only |

At half of BYOK, the nine scoreboard and held-out apps run at $0.05 to $1.02 a run against $0.08 to
$2.04 on the customer's CI, with margins of 35% to 93%. The thin case is a tiny app whose run is
mostly live model calls: batching them by default keeps it above cost. With BYOK in our cloud, the
customer's key pays the provider; we bill the run, not the tokens. Prices are per million tokens in `pricing.js`. Cache
writes are 1.25× input and batch is 0.5×. The OpenAI prices are list prices to verify, and can be
overridden with `WRKR_OPENAI_PRICES`.

## Providers and keys

`providers.js`, one interface: `call(req)` and `callMany(reqs, { batch })`.

- **Claude** through `@anthropic-ai/sdk`: `output_config.format` (JSON schema) for structured output and `output_config.effort`. On Sonnet/Opus direct calls it uses server-side refusal fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`); it drops that if the account rejects the beta.
- **OpenAI** as the backup, through the optional `openai` package: chat completions with a strict JSON schema. It is used on an outage (connection, 5xx, 529, rate limit after the SDK's retries) or a refusal, never on an invalid answer. Its usage is recorded the same way.
- **Keys**: `WRKR_ANTHROPIC_KEY` / `WRKR_OPENAI_KEY` are our hosted keys and are billed with the margin. `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` (or `anthropicKey` / `openaiKey` options) are the customer's own (BYOK).
- **Mock** (`MockProvider`): scripted answers that report the usage a real call would have had, priced as the requested model. Tests and dry runs use it. Its costs are marked `simulated`.

## Fix memory

`<repo>/.wrkr/fix-memory.json` (or `--memory FILE`), schema `wrkr-fix-memory/1`:

- `attr` templates cover a fix that only changed attributes of the element's opening tag. The pattern is the tag name, its static attributes and the whitespace-normalised markup inside it. The edit is the attributes set (as source text) or removed. It matches every copy of that element in any file.
- `literal` templates cover anything else. The pattern is the exact lines before and the edit is the exact lines after. Markup matches within 40 lines of the mapped line, and CSS matches in any stylesheet.
- `verdicts`: needs-human judgements, keyed by the stable prefix, rule, rendered element and source window.
- Each template records its origin (model, provider, task, cost) and its proven, used and failed counts. A template that fails twice and more often than it was proven is disabled. Memory fixes go through the full proof every time.
- `anonymise(template)` drops the repository, the paths and every string literal, and keeps the structure of the pattern and the edit. That is the form a shared library would take. Nothing is shared yet.

## Tests and benchmarks

- `node fix/agent/test.mjs`: pricing, cap, validator guards, memory templates, provider fallback.
- `node bench/fix/agent-run.mjs`: the fixture `bench/fix/agent-apps/react-i18n` twice, with a scripted model (no cost). The second run starts from the first run's memory.
- `node bench/fix/real-agent.mjs <repos> <out> --max-cost USD`: the real repositories of [RESULTS-real.md](../RESULTS-real.md), run twice each, with the independent `git apply` check. Results are in [RESULTS-agent.md](../RESULTS-agent.md).
