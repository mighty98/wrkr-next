# Changelog

All notable changes to the wrkr are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

**`wrkr ui` is new.**

- What changed here, what was found, worst first, and every setting in plain words. Start a check, watch it line by
  line, stop it, go on.
- A finding shows how to see it, the line, and what you changed there. "Write a fix" lets your own coding agent write
  one on a copy, with what proved it. It comes into your files after you say yes.
- "It is not a problem, because..." is learned for this repository, and can be taken back.
- A check in the background that could not run says so. It used to say "0 problems".

**One command, nothing to set up.**

- `wrkr check` starts your app by itself, with the project's own `dev` or `start` script: the version before your change
  and the one after it, side by side, for test & verify and for accessibility. It does not do that when a setting
  (`.env`, or your shell) leads to a database on another computer: it names the setting and checks the rest.
- `wrkr init` also reads your code once and keeps who uses what in `.wrkr/graph` (git ignores it).
- For a change, accessibility lists what the change brings. What was there before is counted, not listed.
- One problem is one finding: the same mistake seen by two checks, or on five buttons, is told once with its places.

**Accessibility says what it measured, and no more.**

- A text whose contrast the first check cannot tell (one character, something lying near it) is measured on the pixels. What cannot
  be measured there either says why. A contrast of 0 used to stand there as if it had been measured.
  A text whose colour takes a moment to change gives the same answer every time, and an X that is read out as "Close" is a sign to look at, no fault.
- No chosen number of controls ends a check any more: 30 for layers, 20, 15, 12 and 8 for others, some of them never said. The time
  a check has on a page ends it, and what was not reached is in the report, with how to give it more: `--check-seconds`.
- A check that could try nothing on a page is told as "could not be judged". It stood there as a check that failed.
- A link is "told apart by its colour alone" only when it runs on from other words. A card that is one link, and a link on a line of
  its own, were called that.
- Whether a dialog takes the focus is looked at when it has come to rest. Looked at too early, that was a fault that came and went.
- What is pressed is pressed in a second copy of the page. That copy was looked at before the app had drawn itself, so a dialog without focus was
  found on some runs and not on others, without a word. It waits for the page now, and a check that could not try something says what and why.
  A control is pressed as itself, also when the page puts it somewhere else the next time. One that reads differently by then is left out.
  A click that only changes a text or a number counts as doing something. It was taken for a click that does nothing, without a word.
- Whether the focus can be seen, and whether something lies on it, is not asked of you any more where the walk with the keyboard measured it.
- Nothing that is changed to measure it leaves a trace: an empty `style` used to stay on elements that had none.
- A finding an earlier run had and this one does not is "not seen again". It used to be called "fixed", which two scans cannot know.
  In report.json `fixed` is now `notSeen`.

**Fixes know the place a finding comes from.**

- A repair that takes away what a look says is not applied: a link that looked switched off, a button that changed under the pointer.
- Colours with names keep the steps between them where these say something: three greys do not become one unless the AI says nobody would miss it.
- A new value for a colour with a name changes everything that takes the name. That is looked up in the page and measured: when all
  of it can be read, the repair is proven. It used to be held back because "something else looks different".
- A text or a component that a file does not have yet is brought into it with its import, the way the other files of the project have it.
  The AI used to be asked for `$t(...)` in a file that has no `$t`, without a line to add it on. The name of the translation library is read
  from the import; it was guessed from the look of the call.
- What became of an answer of the AI that was taken back is in the report: what it was, and what refused it.
- What was not dealt with is told by reason and by check. It used to be one number.
- Which line made an element, and which line gives a text its colour, is asked of the running page. It used to be worked
  out from how alike two texts are.
- When an element is written in several places, all of them are listed and nothing is changed. When the place is not
  known, the report says why.
- A finding is looked at again where it stood, and only when that is the same element. Of several that begin alike the first
  one used to be taken, so a question to the AI could show the picture and the surroundings of another one, and so could the
  picture after a repair. Where another element stands there now, the report says that it was not found.
- For a new text in a translated project the AI is shown the texts of the component in every language, wherever they are kept,
  and which of them a language lacks.
- Colours your project has a name for are decided together. The AI says of each name whether it stays as it is, gets another value
  or a new name stands beside it, and it is shown what else takes the name. A name that has no value at the text is refused.
- A new colour also has to be readable for who asks for dark colours, when the page has some.
- A control that was taken out of the tab order is walked to with Tab and the arrow keys. It is no fault when they get to it, or to
  one that does the same. Else it is repaired, and walked to again.
- Findings that turn out to be no fault are listed as that, with what was seen. A repair in a submodule is counted by itself: it
  cannot be part of your pull request.
- What an AI answers is held against what the program knows. A contradiction goes back once, and then to you.
- A fix counts as proven only when the finding is gone and nothing else on the page looks different, not by one pixel.
  Otherwise it is a suggestion, with the pictures.
- `wrkr fix` says at the start how long it may take at worst, and again in time once your pages were measured.
  `--max-minutes N` ends it: nothing new is measured or pressed after that, and what was left out is said.
- A run that is broken off, by an error or by Ctrl+C, takes its copies away. They hold links into your project's own
  `node_modules`, which are taken away first. What was proven until then stays, and the error names the file.
- With an AI, all texts whose colour has a name in your styles are decided together. One new name stands for one kind of
  text and has one value, which can be read at every place that uses it; other themes keep their colours.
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
- `review_bin`, `security_bin`, `WRKR_REVIEW_BIN` and programs found on your PATH are no longer used: both engines are in the package.
- The key for your own model address is `WRKR_AI_KEY`. Your Anthropic or OpenAI key is no longer sent there.
- An option the wrkr does not know is now an error. It used to be ignored without a word.

**Wrong before, right now.**

- `wrkr fix` could call a fix proven when no test had run again after it: a test that left itself out once the code was
  changed counted as passed. If you took over fixes of a code review or security finding, run `wrkr fix` again on the
  code as it was before them.
- `wrkr fix` could also call a fix proven when the test the AI wrote for it had never run on your code: a test file that
  cannot be loaded (it asks for something only the fix adds) counted as a test that fails. That is so in 1.0.2 and
  earlier. If you took over a fix of a code review finding, look whether its test really shows the problem, or run
  `wrkr fix` again on the code as it was before.
- A proven fix now says what stands behind it, for example "a new scan no longer finds it; no tests in this project".
  Where a check cannot tell right from wrong (a name, a picture's text, which colour), it says that a second AI judged it.
- For Python projects "build: green" beside a fix meant only that the files in the top folder compiled, also when the fix
  changed files elsewhere. Now every changed file is read for syntax errors, in every language the wrkr reads.
- When the place of an accessibility problem in your code cannot be found (a picture written in a script's string, say),
  the report names the nearest place that is known.
- Test commands that did not start were told as run ("4 of 4 specs") in `wrkr fix` for accessibility. They are named now.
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
