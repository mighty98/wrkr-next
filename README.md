# the wrkr

One command runs **code review, test & verify, security, and accessibility for people and for AI
agents** on your code, with evidence for every finding.

It runs on your computer. There is no account, no login and no upload. You bring your own AI: your
signed-in coding agent, or your own key. Three of the checks need no AI at all.

Open source, Apache-2.0. The sealed-world engine in this repository (`engine/worlds*`) is
source-available under the Elastic License 2.0 and is not part of the npm package. Website:
<https://thewrkr.com>.

```sh
npm i -g thewrkr
wrkr check
```

## Quick start

```sh
wrkr init      # writes .wrkr.yml and .wrkr/.gitignore, nothing else
wrkr ai        # shows your coding agents and keys; wrkr ai signin claude signs in to one
wrkr check     # every enabled check, one report
wrkr ui        # the same in your browser, on this computer only
```

You need Node.js 22 or later, and git. The checks that open pages use the Chrome or Edge you have,
or download a browser once. `wrkr doctor` shows what is set up.

## The checks, and a fix

| Check | Command | What it does |
|---|---|---|
| **Code review** | `wrkr review` | Reads your change with the code around it: whole functions, callers, definitions, tests. Says what breaks and where. |
| **Test & verify** | `wrkr verify` | Runs the code before and after your change and reports what behaves differently, with a test to rerun for screens. |
| **Security** | `wrkr security` | Vulnerable dependencies, secrets, and code that attacker input can reach. With your own AI set up, also which request handlers let the wrong person in: a finding only when a request on a running copy shows it, else a question for you. |
| **Accessibility, for people** | `wrkr accessibility <url>` | WCAG 2.2 A and AA, with evidence (element, markup, screenshot). `wrkr report` writes the conformance report (VPAT layout). |
| **Accessibility, for agents** | `wrkr accessibility <url> --agents` | Whether AI agents can find, read and use your site: APIs, MCP, `llms.txt`, named controls. |
| **Fix** | `wrkr fix <id>` | Your AI writes the patch. It counts as proven only when a test fails before and passes after, the build stays green, and the finding is gone. Nothing is changed until you say yes. |

`wrkr explain <id>` says why something is a problem and how it was checked. `wrkr dismiss <id>
"<reason>"` records a false alarm, so findings like it are skipped from then on.

## What each check needs

- **Code review**: a git repository and an AI (see below). Without an AI it only looks for secrets
  and `eval` in the change, and says that the review did not run.
- **Security**: nothing else. The scan engine comes with the install. With an AI, what looks like a missing access
  check is tried on a copy of your project, started with its own `dev` or `start` script (or `--start`) and never when
  its settings lead to data on another computer. Without a way to start it, nothing is run.
- **Accessibility**: a page to look at. The wrkr starts your app with the project's own `dev` or
  `start` script, or takes `--url`, or a folder with a built site. No AI.
- **Test & verify**: a git branch to compare with. It starts your app before and after the change,
  the same way, and uses both side by side; each changed JavaScript or TypeScript function is also
  called on the old and the new version, with the inputs your repository already uses and
  variations of them. `--start "npm run dev"` or `--url http://localhost:3000` say how to run it
  when the project does not. No AI needed. With one, it also reads the
  change the way a review does and runs a test for what it suspects on both versions: what the test
  shows is reported as broken, what it clears is not mentioned. Together with a review
  (`wrkr check`), the change is read once for both.

  A function that is called this way writes only in a folder of its own, connects
  only to what it listens with itself, and starts no other program: a database or a proxy on this
  computer is not reached either. A language is called only where one place in it can
  refuse all of that. So Ruby is not called yet, nor is Java 24 or later, and Go is called on Linux
  only: the wrkr says so and leaves the change open. PHP is not called where the parts that reach
  databases and other computers are built into it and it has no setting to turn them off, as in the
  PHP 8.5 and later of Homebrew. A Python library in C that can connect to other computers, such as
  many database drivers, is not loaded: a function that uses it is left open, the others in the file
  are compared. A Go package with code in C is not called. A Python library in C that cannot connect
  is loaded: it could still write files elsewhere, or load another library as it runs. What cannot
  be compared because of that is said. This is a guard against accidents and no wall: code that sets
  out to lift it can, as it runs in the same program. To compare a Java project, the wrkr builds it
  as you would, and a build can do whatever the project tells it to. The code runs on your computer
  and reads what you can read. On Windows it also
  reads what other computers share with yours (`\\host\share`), as the system takes that for a file.
  Use it on code you would run yourself.

  In Python (3.12 and later, with pytest) the project's own tests are run first, in a copy of the
  project and held in the same way, but that they may write in the copy. Those that come to the
  change run on both versions, as they were before the change. Where one of them gives a changed
  function the same values and gets another answer, both answers are told. Whether a test passes is
  not told: your own checks say that.

  A function can also hand something to a library, such as a setting or a line for a log, and nothing
  in its answer shows it. The wrkr compares what your code hands to code that is not yours, and where
  that differs it says so with both values, and does not call the function the same. It does not see
  all of it: which of two objects of one class was meant, what is added to a plain list or dictionary
  that belongs to a library (Python, Java, PHP), what goes to the class above with `super` (JavaScript,
  Java) or to the constructor of a library's class (Java, though what is made is seen when it is handed
  on), what Go and PHP do with it in their own libraries, and what Go code does while its packages are
  set up.

  The wrkr clicks and types in your app. When a setting (`.env`, or your shell) leads to a database
  on another computer, it does not start the app by itself and names the setting.
- **Fix**: an AI for code. Accessibility fixes on a built site work without one.

## Your AI

`--ai auto` (the default) uses the first of these that is there:

1. your signed-in coding agent: Claude Code, Codex, Gemini CLI, opencode or Copilot CLI. No key
   needed. `wrkr ai use codex` picks one for you;
2. your own key: `ANTHROPIC_API_KEY`. (`OPENAI_API_KEY` is used by test & verify only.);
3. your own model address: `WRKR_AI_URL`, with `WRKR_AI_KEY` if it needs a key. Review and fix call
   it the way Anthropic's API works, test & verify the way OpenAI's works;
4. none: the checks that need no AI.

`ai.allow` and `ai.agents` in `.wrkr.yml` say which of these a repository permits.

## What stays on your computer

Everything the wrkr finds stays in your project folder. We receive nothing: the tool sends nothing to
any server of ours.

**Written into your repository**

| File | Commit it? |
|---|---|
| `.wrkr.yml` | Yes. The settings. |
| `.wrkr/.gitignore` | Yes. It keeps the rest of `.wrkr/` out of git. |
| `.wrkr/learnings.json` | Yes. What `wrkr dismiss` taught, so your team and your CI skip the same false alarms. |
| everything else in `.wrkr/` | No, git ignores it: results, reports, screenshots, saved flows, what the tool remembers between runs. |

Some commands write more, because you ask for it: `wrkr init --agents` (AGENTS.md), `wrkr mcp install`
(your client's settings), `wrkr hook install` (git hooks), `wrkr fix` (your code, after your yes), and
any `--out`. Outside the repository, the tool keeps caches and one settings file in your user folder.

**What leaves your computer, and when**

| Where to | When | What is sent |
|---|---|---|
| the AI you chose | review, fix, and test & verify with an AI | the changed code and the code around it, and what the check found. A coding agent sends it where it always does. |
| `api.osv.dev`, `api.deps.dev` | `wrkr security` | names and versions of your packages, to look up known vulnerabilities and licences |
| your git host | only when you ask: `--pr`, `--post`, `wrkr fix --pr` or `--commit`, `wrkr address-rate`. In CI it also looks for the preview address of the pull request. | the findings or the fix, with your own token |
| the page you check | accessibility, agents, test & verify | the requests any browser makes. When your app runs on this computer, test & verify holds back requests that would change data on a server elsewhere. |
| `registry.modelcontextprotocol.io` | `--agents`, for a public site that has an MCP server | the site's domain and the server's name (`--no-registry` turns it off) |
| the npm registry | the first use of Claude Code or Codex as your AI, and when test & verify installs the packages of the old version of your project | the names of the packages to download |
| Google or Microsoft | page checks, when they run in your own Chrome or Edge | what that browser sends by itself, in an empty profile without your accounts (we saw `dns.google` and `gstatic.com`). A Chromium from `wrkr install-browser` is used first when it is there. |
| Playwright's download server | the first page check, when you have no Chrome, Edge or Chromium | nothing of yours: it downloads a browser, once |

## In your coding agent (MCP)

```sh
wrkr mcp install claude   # or: cursor, vscode, codex
```

Your agent calls the same checks as tools, on this computer. See [docs/MCP.md](docs/MCP.md).

## In your own CI, and on a pull request

`npx thewrkr check` works in any CI: exit code 0 is a pass, 1 is a blocking finding, 2 means a check
could not run (code review needs `ANTHROPIC_API_KEY` there, or `enabled: false` in `.wrkr.yml`).

By hand, `wrkr review --pr 12 --post` reviews pull request 12 on GitHub and puts the result on it, with
your own git token. `wrkr hook install` adds git hooks: secrets on commit; secrets, review and
security on push.

## Learn more

- [docs/BENCHMARKS.md](docs/BENCHMARKS.md), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md)
- All options: `wrkr --help`, `wrkr accessibility --help`

## License

Apache-2.0, except the sealed-world engine (`engine/worlds*`), which is source-available under the
**Elastic License 2.0**. See [LICENSE](LICENSE), [LICENSING.md](LICENSING.md) for the split, and [NOTICE](NOTICE).
