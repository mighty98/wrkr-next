# Changelog

All notable changes to the wrkr are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

**After the update, some old dismissals are open once more.**

- An older version kept only the reason, and not what the finding was. So nobody can tell whether the same thing is
  meant today, and it is shown. Say it once more: from now on a dismissal keeps what you saw, and holds while its code
  is unchanged. `@wrkr learnings` says how many there are.
- In the Cloud, results sent with a key add to what our own runs found, and never replace, close or soften it. Where no
  run of ours looked, they are shown as reported from outside, with the name of the key. `where: cloud` is refused.
  What you dismissed stays dismissed when such a report says that it is the same code, and the page says by whose word.
  That ends where a run of ours has looked, or has the finding open anywhere: then only what we compared ourselves
  counts. If what you dismissed was itself only reported, our run reads whether your reason holds for what it finds.
- A pull request goes by the results that are stored for it. A late one about an older commit changes nothing.
  On a new commit our last look counts until we have looked again, and where only a report names the commit, that is said.
- A reason that a key gave counts for the finding it was given for, and is not weighed for others. It stands
  beside what a person said about other code; the code that a person answered, only a person answers again. Each reason
  is taken back by itself. A finding on a page is held back only when a line of what was seen
  there shows that the reason holds, as it has long been for code, and that line is shown.
- Until the next run, a note of an old run is shown like any other finding, and whether an old finding stops a merge goes
  by how grave it is. An older version kept both only for the last run that saw a finding.

**`wrkr ui` is new.**

- What changed here, what was found, worst first, and every setting in plain words. Start a check, watch it line by
  line, stop it, go on.
- A finding shows how to see it, the line, and what you changed there. "Write a fix" lets your own coding agent write
  one on a copy, with what proved it. It comes into your files after you say yes.
- "It is not a problem, because..." is learned for this repository, and can be taken back.
- A check in the background that could not run says so. It used to say "0 problems".

**One command, nothing to set up.**

- Once you said yes to a project (`wrkr trust`), `wrkr check` starts your app by itself, with the project's own `dev` or
  `start` script: the version before your change and the one after it, side by side, for test & verify and for
  accessibility. `wrkr verify` does it without that yes, because you ask for it. Neither does it when a setting (`.env`,
  or your shell) leads to a database on another computer: it names the setting and checks the rest.
- `wrkr init` also reads your code once and keeps who uses what in `.wrkr/graph` (git ignores it).
- For a change, accessibility lists what the change brings. What was there before is counted, not listed.
- One problem is one finding: the same mistake seen by two checks, or on five buttons, is told once with its places.

**Fixes know the place a finding comes from.**

- Which line made an element, and which line gives a text its colour, is asked of the running page. It used to be worked
  out from how alike two texts are.
- When an element is written in several places, all of them are listed and nothing is changed. When the place is not
  known, the report says why.
- A fix counts as proven only when the finding is gone and nothing else on the page looks different, not by one pixel.
  Otherwise it is a suggestion, with the pictures.
- A colour that comes from a named colour of the design is a suggestion: changing it would change every place that uses it.

**Review and verify work together.** (With an AI.)

- The change is read once for both. What the reading suspects comes with a test, and the wrkr runs that test on the
  version before and the version after: in the code, as a request to your server, or as clicks on a page. What it shows is
  reported as broken, what it clears is not mentioned.
- The review lists what gives somebody a wrong result, and only counts what is less important. `--show all`, or
  `review.show: all` in `.wrkr.yml`, lists both.
- Findings of the security engine are settled the same way. What stays unclear is listed as not settled, with its reason.
- When a search in the project breaks off, the review goes on and says so. Whatever is cut from what the AI is shown is
  told to it, with how much is missing.

**Without an AI too**

- The review says when a change breaks the other side of a request: the server no longer sends a field the page still
  reads, a route moved and somebody still calls the old one. It names both places.
- Verify walks both versions of your app side by side, compares every state once the page is at rest, and tells a
  difference with the clicks that lead to it and the changed line behind it.
- The test it saves for a broken flow asks for what differed, so it fails while the bug is there. It used to ask only for
  a page without errors. There is a Playwright version of each.

**Reads more of a project**

- Scripts inside HTML pages and templates are read, so a button of a plain page leads to the code it runs.
- Calls that are right are no longer reported as "called with the wrong arguments" in many cases in Kotlin, C#, Java, PHP,
  Ruby and Python: default values of `null`, records, extensions, blocks behind a call.
- Django: a view that a file only passes on is found behind its address.
- Code of your own in a folder called `build`, `out` or `target` is reviewed. What is left out is named, with the reason.
- A file that is nested too deeply is left out and named. It used to end the whole review.
- The first look takes at most half of the memory that is free.

**Safer**

- Keys, tokens, passwords and private keys in your code are taken out before anything goes to an AI, and put back only on
  your computer. A coding agent can still open files by itself, and a password that looks like an ordinary word is not
  recognised.
- `wrkr fix` applies by itself only what its check can measure: colour, size, focus, order, a language tag written wrongly.
  Names for buttons, picture texts and roles are suggestions now. Earlier versions guessed them, from an icon or a file
  name, and could call a wrong one proven. **If you used `wrkr fix` before, look at the names and picture texts it wrote.**
- The wrkr stops only programs it started itself. On Windows it could, in rare cases, have ended another one.
- With an AI, `wrkr security` tries what it suspects on a running copy of your project. It starts one only once you said
  yes to the project (`wrkr trust`), or with `--start`.
- What a project brings in its own `.wrkr` folder is not taken for ours: no run in it is stopped or gone on with, no fix
  is applied, and nothing that was read before is believed.
- Both versions of your app run in copies, never in your folder, and begin with the same data. A local server they share
  is only read, unless you allow it (`verify.may_write` in `.wrkr.yml`).

**Faster:** on a large project a review without AI takes seconds instead of minutes, after a first look that takes a few
minutes once, and no longer runs out of memory.

**What it does not do yet:** changed functions are called in JavaScript and TypeScript only; colours, layout, canvas,
uploads and dragging are not compared; a very large app is walked up to a limit, and the result says what was not tried.

**The tool runs on your computer only.**

- Gone from the command line: `login`, `logout`, `sync`, `--upload`, `--where`, `WRKR_API_KEY`, `WRKR_API_URL`,
  `WRKR_MODE`, the Cloud's credits as an AI, and an organisation's rules fetched from the Cloud. The tool sends nothing to
  any server of ours. An old `.wrkr.yml` with `sync`, `upload`, `where` or `credits` still works: one line says these
  settings are ignored.
- `wrkr init` writes `.wrkr.yml` and the `.wrkr` folder, nothing else. The CI files it used to write are gone. The
  GitHub Action in them was never published, so `.github/workflows/wrkr.yml` from an older version never worked: delete
  it. `npx thewrkr check` works in your own CI.
- Reports go to `.wrkr/accessibility/`, `.wrkr/fix/` and `.wrkr/map/`, which git ignores. They used to go to
  `wrkr-report/`, `wrkr-fix/` and `wrkr-map/` next to your code. `--out` still puts them where you want.
- New in the README: what stays on your computer, and what leaves it and when.
- `wrkr setup` is gone. `wrkr ai use codex` picks the coding agent you want.
- `--post` works by hand: `wrkr review --pr 12 --post`, with `GITHUB_TOKEN` or the token `gh` is signed in with.
- `WRKR_REVIEW_BIN` is no longer used: the review is in the package.
- An option the wrkr does not know is now an error. It used to be ignored without a word.

**Wrong before, right now.**

- `wrkr verify` calls changed functions on both versions again. In the npm package a file was missing, so it called
  nothing and still said "nothing found".
- When the AI does not answer, the review says that the change was not reviewed. It used to say "nothing found".
- With only `OPENAI_API_KEY` set, the review says that it needs another AI. It used to say that your OpenAI key had been used.
- `wrkr accessibility` lists what it found, numbered, and `wrkr explain`, `fix` and `dismiss` take those numbers.
- `wrkr security` says how many known vulnerabilities are in packages your code never imports.
- `wrkr fix --deps` names the command to run when a lock file holds the version.
- `wrkr` and `wrkr doctor` no longer download a browser just to say whether there is one.
- `wrkr fix` on an accessibility problem of a site that only a server can render says why there is no proven fix, instead of
  stopping with an error.

**Verify and security**

- Verify knows whether your changed lines ran, and says so when they did not, instead of "nothing found".
- What a click loads is waited for before the two versions are compared; statistics scripts no longer hide a difference.
- Delete and Reset buttons are pressed in the copies verify starts itself. A button that stopped doing anything is
  reported as broken.
- The old version of a project gets its git submodules, runs its own workspace packages, and is not reinstalled only
  because of line endings. A failed install is said.
- Dev servers that verify started are always stopped.
- Fixes in pull request comments can be applied with one click on GitHub, GitLab and Azure DevOps.
- `wrkr security` reads `yarn.lock` (v1 and berry), `pnpm-lock.yaml` (lockfileVersion 5, 6 and 9),
  `bun.lock`, `uv.lock`, `pdm.lock`, `composer.lock`, `Gemfile.lock` and `gradle.lockfile`, and
  `package-lock.json` files of lockfileVersion 1. Until now projects with these got no check of the
  installed versions, and were not told.
- `pom.xml` is read as XML, with properties, `dependencyManagement`, and parents and BOMs in the same
  repository. A version set outside the repository is reported as unknown.
- What the dependency check could not look at is now said, in the terminal, over MCP and on the pull
  request: a missing, broken or outdated lock file, packages from git, versions it cannot know.
- A version range without a lock file (`^1.2.0`) is no longer checked as if it were `1.2.0`; it is
  listed as not checked.
- npm aliases are looked up by the package's real name, and one package version found in several
  dependency files is one finding that names them all.

## 1.0.3

A security fix. Please update, above all if you look at projects or pull requests that somebody else wrote.

Who is affected: everybody who ran 1.0.0, 1.0.1 or 1.0.2 on a project or a pull request that somebody else wrote, also
in CI. Such a project could have programs started with your rights, although you only looked at it. It could have your
code and your AI key sent to an address of its choice, and have files of yours, such as a `.env`, read or overwritten.
We found this ourselves and know of nobody it happened to.

What is different now:

- **Programs.** wrkr starts only programs of yours, from your PATH, never one that belongs to the project. `review_bin`,
  `security_bin`, `review.bin` and `security.bin` in `.wrkr.yml` are ignored: set `WRKR_REVIEW_BIN` or `WRKR_SECURITY_BIN`
  in your shell. The project's own ESLint and Ruff, and repro tests that `.wrkr.yml` switches on, wait for your yes.
- **Settings.** A `.env` that is in git no longer sets anything of wrkr's, and wrkr says so. Your own works as before.
  Outside a git repository an installed copy does not read it at all: set it in the shell. `wrkr-review` alone reads no
  `.env` any more.
- **The address of the AI.** One that only `.wrkr.yml` or a coding agent names gets nothing until you name it too:
  `WRKR_AI_URL`, or `--ai endpoint:<address>`.
- **Your coding agent** starts in a folder of ours, may only read files of the project, and Claude Code is told to leave
  the project's settings aside. Codex, Gemini CLI, opencode and Copilot CLI offer us no sure way for that, so they wait
  for your yes.
- **Your files.** wrkr reads only what belongs to the project, writes nothing through a link, and says what it left out.
  An AI that asks wrkr for a file by its name gets only what git has. The local page server gives only what git has, or a
  built folder that git ignores. A `CLAUDE.md` or `AGENTS.md` of your own that is a link to a file in your home is not
  read any more: copy it into the project.
- **Over `wrkr mcp`** a coding agent can only name folders and reports in the project wrkr was started in.
- **New files are looked at only after `git add`**, by every check and by `wrkr fix`. wrkr tells you when there are some:
  add those that belong to the change, never a file with secrets.
- **In CI** the settings, ignore lists and learnings all come from the base branch, so a pull request cannot loosen its
  own checks. The workflow that `wrkr init` writes takes an address from `.wrkr.yml` as plain text only.
- **Your key for Anthropic or OpenAI went to your own AI address too**, when you had named one (`WRKR_AI_URL`,
  `--ai endpoint:<address>`) and such a key was set. It now gets only `WRKR_AI_KEY`. **If you used such an address and the
  server is not yours alone, or keeps logs, replace that key** at Anthropic or OpenAI.

The scanner's own programs (`@thewrkr/security-<system>`) are 1.0.1 for this, and wrkr 1.0.3 asks for exactly those.
`npm ci` in a clone of this repository works again: the lock file lacked them.

**New: `wrkr trust`.** Your yes to one project, said once and kept in your own settings folder. It also holds for changes
you check out there later. `wrkr trust off` takes it back.

What you may have to do:

- ESLint of your project in the review, or a coding agent other than Claude Code: run `wrkr trust` there once.
- In CI, the same: a step `wrkr trust` before `wrkr check`. Only do this where you trust who can open a pull request.
- An AI address only in `.wrkr.yml`: set `WRKR_AI_URL` as well, in CI too.
- Your own AI address needs a key: set `WRKR_AI_KEY`. The one for Anthropic or OpenAI is not used for it any more.
- A command in `WRKR_AGENT_CMD` now starts in our folder, so name its files with full paths.
- A site that `accessibility.app` names and whose pages load files git does not have, from `node_modules` say: start it
  yourself and pass its address with `--url`. A built folder that git ignores works as before. `wrkr fix` on a site
  without a build leaves such files out as well.
- An agent that works on several projects over MCP: start wrkr in each of them.

What is not closed, so do not take wrkr as a shield against a hostile project: `wrkr verify` and `wrkr fix` run the project,
and `wrkr check` includes verify when you gave it a start command or an address. `wrkr check` opens the web addresses
`.wrkr.yml` names. A project that reaches you as an archive with its own `.git` folder can have programs started by git
itself. And `npx thewrkr` inside a project lets npm follow that project's settings before we start: install it
(`npm i -g thewrkr`) instead. SECURITY.md has the list.

## 1.0.2 (2026-12-23)

A safety fix. If you use `wrkr verify`, please update.

`wrkr verify` presses the buttons of your app on two versions. In 1.0.1 and earlier, when an app on your computer talked
to a server elsewhere (a hosted API, perhaps production), those presses could change real data there. We found it
ourselves and know of nobody it happened to.

- Requests that do more than read no longer leave your computer when the app under test runs on it. They are held, and
  the report lists them. This covers web requests, beacons and sockets. GraphQL queries still pass; mutations do not.
- What the app reads elsewhere is fetched once and given to both versions, so data that changes meanwhile is not
  reported as a difference.
- Two things to know. A sign-in you configured is still sent. And an app that you point `--url` at on another computer is
  not guarded: verify then works on that app as it is.

## 1.0.1 (2026-12-20)

Fixes from installing 1.0.0 from npm and running every command on a small app with planted bugs.

- `wrkr verify` no longer crashes: its drivers were left out of the package.
- `wrkr fix` no longer crashes, with a coding agent or with a key.
- `wrkr review` uses your `ANTHROPIC_API_KEY` when Claude Code is installed but signed in only
  through that key (it used to pick Claude Code and stop with "not signed in").
- `wrkr fix 2` and `wrkr explain 2` mean the second finding in the list you were just shown, and
  the short ids the lists print are accepted everywhere (CLI and MCP).
- `wrkr verify` leaves wrkr's own output (`.wrkr/`, `wrkr-report/`) out of the change it tests,
  says each difference once, and records what its AI judge cost on a key.
- Without the worlds runtime (not in the npm package yet), verify says so and compares screens.
- Accessibility findings from IBM Equal Access carry IBM's own title, explanation and help link,
  and are no longer credited to axe-core; 13 checks of our own that showed a bare rule id now
  explain what is wrong and how to fix it.
- Publishing now fails if a file the commands load is missing from the package.

## 1.0.0 (2026-12-19)

The first open-source release of the wrkr, under Apache-2.0, with its first feature: accessibility.
Everything below runs on your own machine or CI; the fix agent uses your own model key (BYOK).

- The product is the wrkr (https://thewrkr.com); accessibility and agent readiness are its
  features. The npm package is `thewrkr`, the command `wrkr`, the source github.com/thewrkr/wrkr
  and the Action `thewrkr/wrkr@v1`. Earlier names stay installed as other names for the same
  command: `wrkr` (the accessibility feature's first name) and `thewrkr` (the product's name for a
  day before this release). `wrkr a11y <command>` is the same as `wrkr <command>`. Settings keep
  their `WRKR_*` names.

### Map every state of an app

- `wrkr map <app-url>`: reads the routes from the app's own shipped bundles and renders every one
  signed in, answering the app's API calls with data built from what its code reads. No backend,
  test account or real sign-in. Says which routes render cleanly, which only broken and which not at
  all, with a screenshot and a rebuild recipe per state.
- What the mapper learns about an app is cached (`.statemap-cache/`), so a second run of the same
  build is much faster; `--relearn` starts over.
- Landing on each route is bounded and its outcomes cached; lists are built with the values the code
  looks for in them; hash-routed apps, list paging and phone-width retries are handled; errors that
  name what they need ("missing an id", "is not iterable") are repaired from the code.
- `wrkr scan --app-url <url> --explore`: checks every explored state (signed in and out, response
  variants), and with interactions on by default, the dialogs, menus, tabs and form errors a user
  opens from them.

### Agent readiness

- `wrkr agent`: a 0-100 score with an A+ to F grade for whether AI agents can find, read and operate
  an app. Site checks (robots rules for AI agents, llms.txt, sitemap, structured data, markdown, MCP
  server card and handshake, MCP error model and auth, OpenAPI, REST hygiene, OAuth discovery,
  WebMCP) and per-state checks of every mapped screen (named, unique, meaningful and native controls,
  labels, structure, hidden prompt injection), linked to the WCAG findings they share.
- `--statemap` / `--explored` score every reached state, signed-in screens included;
  `--generate-files` drafts llms.txt, a robots.txt section for AI agents and an MCP server card;
  `--min-score` gates CI.
- Agent tasks: real agents (scripted or Claude) doing tasks on mocked apps, graded by what the page
  and the app's API calls show. Results on 9 apps: `engine/agent/TASKS-RESULTS.md`.

### Accessibility checks

- WCAG 2.2 checks in a real browser: axe-core plus Tab traversal, keyboard traps, focus visibility by
  pixel diff, contrast on rendered pixels, reflow at 320 px, text spacing and resize, hover content,
  target size by hit-testing, animated GIFs, language of parts, and more.
- A precision gate: a rule may report "fail" only with measured precision at axe-core's level on
  evidence we did not write; everything else is "review". See `docs/HEURISTICS.md` and
  `docs/BENCHMARKS.md`.
- Every finding carries its evidence (screenshot, accessibility-tree role and name, measured values,
  criterion text, how to fix it). Reports in HTML (self-contained), JSON and SARIF; delta runs
  (new, regressed, fixed, persisting) with `--new-only` for CI; a hash-chained run ledger.
- Optional personas and flows (`--flows`: keyboard-only, 400% zoom, Orca screen reader with `--sr`)
  and repository builds in a gVisor sandbox (`--repo`).

### Fixes

- `wrkr fix <repo-dir>`: rule-based fixers, applied to a fresh copy, rebuilt and re-scanned; a fix
  is kept only if its finding is gone and no page got a new finding.
- The fix agent (`--agent`): Claude (OpenAI as backup) writes fixes for what the rule-based fixers
  leave, through the same proof plus the repository's tests and a screenshot diff. Fix memory turns
  each proven fix into a template reused with no model call; a model ladder, prompt caching and the
  Batch API (`--batch`) keep the cost down; `--max-cost` caps the spend.

### Self-host and Cloud

- The scan API and web viewer (`api/`, `web/`) self-host: `docs/SELF-HOST.md`.
- Pricing for the wrkr Cloud, the hosted service, is in `fix/agent/pricing.js`.

### Install

- The engine finds a browser itself: the exact Playwright build, a compatible cached build or the
  system Chrome/Edge, else it installs that build once (`WRKR_BROWSER_INSTALL`).
- An installed copy reads only `WRKR_*` settings from a project's `.env`, never its API keys; a BYOK
  key comes from the shell.

## 0.7.0-beta.1

Pre-release (not published): the WCAG checker with the precision gate, reports, delta runs and the
run ledger.
