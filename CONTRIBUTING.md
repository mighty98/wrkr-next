# Contributing to the wrkr

Thanks for helping. Bug reports, wrong findings, docs fixes and code are all welcome.

## Reporting

- **A wrong finding** (a "fail" that isn't one): open an issue with the finding's entry from
  `report.json` and its screenshot from `evidence/`, leaving out anything private. That evidence is
  what the precision gate is built on.
- **A bug**: the command you ran, what you expected, what happened, `wrkr --version`, your OS and
  Node version.
- **A security problem**: not in an issue. See [SECURITY.md](SECURITY.md).

## Set up

Node.js 22 or later.

```bash
git clone https://github.com/thewrkr/wrkr.git && cd wrkr
npm ci
node cli/accessibility.js --help
```

A browser is found or installed on first use (`engine/browser.js`); `node cli/accessibility.js
install-browser` installs it ahead of time. Settings go in `.env` (copy `.env.example`); local
overrides in `.env.local`. Both are git-ignored: never commit a key.

## Tests

The fast suites need no network and no model key:

```bash
npm test                  # all of the below
npm run test:cli          # findings model, delta store, ledger
npm run test:agent        # agent readiness: site checks, per-state checks, score
npm run test:statemap     # the route mapper's code facts and in-page records
npm run test:fix          # finding-to-source mapping and fix generation (no browser, no build)
npm run test:fix-agent    # the fix agent's pure parts (no browser, no model calls)
```

More suites, for the parts you touch (some drive a browser):

```bash
npm run test:api          # scan API end to end with a fake scan runner, and the web viewer
npm run test:wall         # sign-in screens, guarded pages with mocked server data
npm run test:server       # the server-app path (no browser, no sandbox)
node --test engine/state/<name>.test.mjs   # one state-engine suite
node --test engine/static/coverage.test.mjs
```

`npm run agent:tasks` runs real agent tasks on mocked apps; with the Claude backend it spends API
credit on your own key (`ANTHROPIC_API_KEY`), so it is not part of `npm test`.

## Changes to the engine

The route mapper and state engine (`engine/statemap/`, `engine/state/`) are checked by the
maintainers' regression gate before anything merges to main: every engine suite, then pinned local
copies of real open-source apps mapped twice each with mock data only, scored against a recorded
baseline. It is heavy (up to an hour) and runs on the maintainers' machines, so you don't need to run
it; say in your pull request what you changed in the engine and which suites you ran.

## Pull requests

- One change per pull request, with a test when it changes behaviour.
- Keep the existing style: plain ES modules, comments that say why, no new dependencies without a
  reason.
- A rule may report **fail** only with measured precision (see `docs/HEURISTICS.md`); a new check
  starts as **review**.
- Numbers in docs come from a file in the repository, with the commit or run that produced them.
- By contributing you agree that your contribution is licensed under Apache-2.0, the licence of this
  repository.

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
