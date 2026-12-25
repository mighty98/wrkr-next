# wrkr fix agent

Model-written accessibility fixes for the findings the rule-based fixers (`fix/fixers.js`) leave as
suggestions. Every model fix goes through the same proof as a rule-based one, plus the repository's
tests and a screenshot diff. What the check cannot measure (names, picture texts, roles, the
language: every finding whose check does not say what it measured, `measure`) is delivered as a
suggestion, however sure the model is, unless a second reader who is not told what was written comes
to the same. A proven fix becomes a template in **fix memory**, and the next
occurrence of that pattern is fixed with no model call.

```bash
ANTHROPIC_API_KEY=... node cli/accessibility.js fix ./my-app --agent --max-cost 2
node cli/accessibility.js fix ./my-app --agent --batch --max-cost 2                  # CI: Batch API, half price
```

## Pipeline

| step | what | where |
|---|---|---|
| 0 | rule-based fixers first; the agent only sees what they did not fix | `fix/fixers.js` |
| 1 | **group**: one task per (source line × rule); one edit covers every instance that line renders | `context.js` `groupTasks` |
| 2 | **fix memory** (measured rules only): a proven template whose pattern matches exactly fixes the task deterministically; a task the model judged needs-human is not asked again while its source, element and prompt are unchanged | `memory.js` |
| 3 | **context pack**: numbered source around the line, the CSS rules that target the element (style rules), the texts this component uses, in every language, and where they stand (text rules in i18n repos, `texts.js`), the accessibility-snapshot excerpt and a screenshot crop from the running app, the rendered markup, what the checker said, why the rule-based fixer stopped | `context.js` `contextPack` |
| 4 | **triage + plan**, `claude-haiku-5-5`, effort low, structured output: easy / hard / needs-human, the line ranges that will change, risk | `prompts.js` `TRIAGE_SCHEMA` |
| 5 | **change**, `claude-sonnet-5-5`, effort medium: full new text of the planned line ranges, structured output; reduced to a minimal character edit and **validated**: inside the plan and the windows shown, still parses (TypeScript's parser, tag balance, JSON), no visible text added or removed, no non-accessibility attribute changed, new text through the repo's i18n function | `validate.js` |
| 6 | **prove** (`fix/index.js`): rebuild, re-scan the same pages, finding gone and nothing new on any (rule, page); then the gates: the repo's tests (if they pass unmodified) and a screenshot diff of every page (any pixel changed outside the fixed elements, except where two captures of the unmodified app differ too) | `fix/prove.js`, `gates.js` |
| 7 | **retry**: one in all per task. An edit rejected by validation is retried at once with the reason. An edit that fails its proof is retried on `claude-opus-5-5`, effort high, with what the measurement saw (the regressions, the test output, the pixels). Then it is a suggestion. | `index.js` `retry` |
| 8 | **learn**: each proven model fix becomes a template | `memory.js` `learn` |

Guardrails:

- Alt text is written only from the image, which the pack attaches as the image itself, as rendered. The model must say needs-human if it was not shown the image or can't tell what it means. Alt text, and every other text the check cannot judge, is delivered in `suggestions.patch` as "to read before you apply", unless a second reader came to the same (below).
- The validator rejects edits that change content or wording: visible words must be identical, and existing non-accessibility attributes must be unchanged. Style rules (contrast, target size, focus) may change `class`/`style`.
- Contrast fixes use the app's own colours: the pack lists the tokens that pass on the measured background and shows the theme block; the validator rejects an inline style colour, a bare colour literal in a rule and a new value for an existing token (a new token in the theme block is how a new colour comes in). Fix memory templates are held to the same check.
- Colours that have a name are one decision (`shared.js`): one question with every line that takes one, what is behind its texts, and the values the names have in every theme. The answer is names, existing or new, or "this line needs something else", which then goes through triage and change. A new name's value is computed, and the edit writes it in every theme and exchanges the name in the line. Names that would come to one colour, or lose what tells them from another state, are shown with the values that keep the steps, and the answer says which steps to keep.
- Which colour belongs to a text is a question of meaning, and two readers have to agree on it. The model that writes the edit chooses; a second one gets a picture of the place in every colour that can be read there, with their names and uses, and is not told which was written (`colours.js`). The same choice: proven, when it measures. Another one, none, or a coding agent that is not sent pictures: a suggestion that says why. A text that keeps the name its author gave it, and only gets as much darker or lighter as it takes to be read, takes no other colour, so nobody is asked.
- Names come from what the control was seen to do, pressed twice in a copy (`../press.js`), and a second reader has to find that again from the name alone (`names.js`). An edit goes to every place its line draws: where the control did something else at one of them, or was not seen there, the name is handed over with what was seen at each. Fields, languages and pictures are looked at in every place as well.
- What an answer says and the program can check, it checks (`facts.js`): the letter on the list, the words it quotes, the lines of a plan, what the control does that it picked. A contradiction goes back once with that shown, and after that a person gets it.
- A sign that is no text (or a letter that stands for a shape, on a control read out by another name) and is measured as hard to see (`colours.js` `signRequest`): a reader sees the place and what a screen reader gets there, and says whether somebody who does not see it misses something. No: it is no fault. Yes: it is repaired like any other colour.
- What a field asks for (`autocomplete`), its `aria-label` and the page's language are answered twice as well, the second time from what is on the page and without the first answer (`fields.js`). An edit that does more than write such a value stays a suggestion.
- The text of a picture is tried the way a reader meets it (`pictures.js`). Somebody sees the page with the picture and without it. Nothing is lost: an empty text is right. Something is lost: it needs a text, and a reader who gets only that text has to find the picture among those of the page. A coding agent that is not sent pictures writes none.
- A name that is not what the control shows (`label-content-name-mismatch`) is taken away when a reader finds what the control does from its text alone. Else it is handed over with what the reader expected instead.
- A name the file does not have yet (the i18n function, a component, a hook) needs its import in the same edit (`taken.js`). The code graph says how the other files of the project have it; that stands in the question, the lines for the import are in every plan, and the plan step says which other names the change will use. An edit that uses a name from nowhere, where every other file says where it has it from, is rejected before the build with that said.
- With an i18n function, a new literal `aria-label`/`alt`/`title`/`placeholder` is rejected. The repo's tests catch keys that are missing from the locale file (see the fixture).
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
run. `fixes.json` → `summary.agent` has the pre-run estimate, the ledger with its `cost`, and the cost per
fixed finding. Prices are per million tokens in `pricing.js`. Cache writes are 1.25× input and batch is
0.5×. The OpenAI prices are list prices to verify, and can be overridden with `WRKR_OPENAI_PRICES`.

## Providers and keys

`providers.js`, one interface: `call(req)` and `callMany(reqs, { batch })`.

- **Claude** through `@anthropic-ai/sdk`: `output_config.format` (JSON schema) for structured output and `output_config.effort`. On Sonnet/Opus direct calls it uses server-side refusal fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`); it drops that if the account rejects the beta.
- **OpenAI** as the backup, through the optional `openai` package: chat completions with a strict JSON schema. It is used on an outage (connection, 5xx, 529, rate limit after the SDK's retries) or a refusal, never on an invalid answer. Its usage is recorded the same way.
- **Keys**: `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` (or `anthropicKey` / `openaiKey` options), your own.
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
- `node fix/bench/real.mjs <projects> <out> --get yes --answers fix/bench/answers`: real open-source projects, with the independent
  `git apply` check. The questions for the model are written to files, and what stands beside them as an answer is used: no paid
  call. `--ai key` asks with your key instead; `--with` runs the same with a released version, to compare.
