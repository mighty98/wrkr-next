# the wrkr security

Finds real, exploitable security issues in a repository or a pull request and says, in plain words, what is wrong, where, how an attacker uses it, how sure we are, and how to fix it. The static engine needs no key and no account. AI triage is optional: bring your own Anthropic key, or use wrkr Cloud.

## Start

```bash
# prebuilt for Linux x64/arm64, macOS arm64 and Windows x64: no Rust needed
npx @thewrkr/security --json --diff - < change.diff   # only what a diff adds or touches, as wrkr.report/v1
npm i -g @thewrkr/security                            # installs `wrkr-security` (and `thewrkr-security`)
# or build it: cargo install --path crates/security

wrkr-security                                  # scan the current repo
wrkr-security --base origin/main               # PR mode: only what the change introduces or touches
wrkr-security --pr 12                          # only what pull request 12 changes (gh, or GITHUB_TOKEN)
wrkr-security --json > report.json             # the wrkr report envelope (wrkr.report/v1)
wrkr-security --sarif results.sarif            # SARIF 2.1.0 for GitHub code scanning
wrkr-security --fail-on high                   # exit 1 when a high/critical finding is present

# optional AI triage (Node 18+): confirms/dismisses each code finding, writes the exploit and the fix
ANTHROPIC_API_KEY=... npx @thewrkr/security --ai
npx @thewrkr/security explain --report report.json --id <finding id>
```

What runs:

| Check | How | Needs |
|---|---|---|
| Code (Java, JavaScript/TypeScript, Python, and the `<script>` blocks of Vue, Svelte and HTML files) | taint tracking from request input to SQL, shell, eval, file system, HTML output, LDAP, XPath, redirects, outbound requests, deserializers, templates, session; constant folding, collection modelling, sanitizer classes, cross-function summaries | nothing |
| Code and config by pattern (C#, F#, Terraform/HCL, Dockerfile, Kubernetes YAML, GitHub Actions, SQL, shell, Vue/Svelte/HTML templates, Perl, R, Objective-C) | SQL or commands built from strings, unsafe .NET deserializers, TLS checks turned off, raw HTML output (`Html.Raw`, `v-html`, `{@html}`); infrastructure open to the internet or unencrypted; containers running as root or privileged, `curl \| sh`, secrets in image layers, unpinned base images; workflow script injection from issue/PR text, unpinned third-party actions, `pull_request_target` checking out PR code, secrets exposed to every step; shell `eval` and unguarded `rm -rf $VAR/`. Code shapes are reported as suspected for the AI triage to confirm; config facts as reachable | nothing |
| Patterns | weak hash, weak cipher/ECB, predictable randomness used as a secret, cookies with Secure=false | nothing |
| Secrets | documented credential formats (AWS, GitHub, Slack, Stripe, Google, Anthropic, OpenAI, SendGrid, npm, private keys, DB URLs) + high-entropy `password = "..."`; values are masked in every output | nothing |
| Dependencies | exact versions from lock files, else the exact versions a manifest writes (see [Dependency files](#dependency-files)), checked against OSV.dev; advisories for packages your code never imports, or dev-only packages, go to a separate `unreachable` list; what could not be checked is listed | network to api.osv.dev (`--offline` skips); only package names and versions are sent |
| Supply chain | **Malicious packages** (OSV `MAL-` advisories, critical); **look-alike names** (one typo or a `-js`/`python-` lure away from a popular npm, PyPI or crates.io package, suspected); **licences** with a policy in `.wrkr.yml`; **function-level reachability**: when an advisory names the vulnerable function, a package your code imports but never calls it from goes to the unreachable list, and one that does call it shows the call site | network to api.osv.dev and deps.dev (`--offline` keeps licences from lockfiles and names) |

Confidence levels: `verified` = the exact string reaching the sink was rebuilt from the code and the attack payload, rendered into it, changes its structure (static proof, nothing executed); `reachable` = a data path from attacker input to the sink with no sanitizer; `suspected` = risky pattern without a proven path. Findings are sorted by `risk` = severity weight x confidence weight.

## Dependency files

| Ecosystem | Lock files (every version, pulled-in packages too) | Without a lock file |
|---|---|---|
| npm | `package-lock.json` / `npm-shrinkwrap.json` (lockfileVersion 1 to 3), `yarn.lock` (v1 and berry), `pnpm-lock.yaml` (lockfileVersion 5, 6 and 9), `bun.lock`; workspaces and `npm:` aliases included | exact versions in `package.json` |
| PyPI | `poetry.lock`, `uv.lock`, `pdm.lock`, `pylock.toml`, `Pipfile.lock` | `==` pins in requirements files (with `-r` and `-c`), `pyproject.toml`, `Pipfile` |
| Maven | `gradle.lockfile`, `gradle/dependency-locks/` | `pom.xml`: properties, `dependencyManagement`, parents and BOMs inside the repository; Gradle scripts and version catalogs: versions written out plainly |
| Go | `go.mod` (it lists pulled-in modules too since Go 1.17), with `replace` | |
| crates.io | `Cargo.lock` | `=` versions in `Cargo.toml` |
| NuGet | `packages.lock.json`, `packages.config` | `.csproj`, `.fsproj`, `.vbproj`, with `Directory.Packages.props` and `Directory.Build.props` |
| Packagist | `composer.lock` | exact versions in `composer.json` |
| RubyGems | `Gemfile.lock`, `gems.locked` | exact versions in `Gemfile`, `gems.rb` |

What is not checked is said, in the text output, the pull request summary, SARIF notifications and `details.unchecked`:

- A version range without a lock file: the version in use is not known, and none is guessed.
- A lock file that is missing, broken, out of date, or of a version the engine does not know.
- Packages pulled in by others, when there is no lock file. Maven has none, so for a `pom.xml` this is always so.
- A Maven version set outside the repository (a parent such as `spring-boot-starter-parent`, or a BOM).
- Packages from git, a URL or a file, and branches: registry advisories do not speak about them.
- `bun.lockb` (binary), sbt, conda, `setup.py`, Dart, Elixir, Swift, CocoaPods, Paket, Conan, vcpkg and Deno files.

Not read, and not listed in the report: Maven and Gradle build plugins, and the Go standard library.

## Config (optional): `.wrkr.yml`

```yaml
security:
  ignore: [vendor/, "**/generated/**"]
  disable_rules: [weak-hash]
  min_severity: low
  fail_on: high
  include_tests: false
  dependencies: true
  secrets: true
```

## JSON

`--json` prints the one report envelope every check of the wrkr prints, `wrkr.report/v1`
(JSON Schema: [schema/wrkr-report-v1.json](../../review/schema/wrkr-report-v1.json)): `check: "security"`,
`tool`, `target {path, base, head, pr}`, `summary {findings, bySeverity}` and `findings[]` with
`id: "security:<fingerprint>"`, `severity`, `title`, `message`, `file`, `line`, `endLine`, `rule`,
`category` (code | secret | dependency), `cwe: "CWE-89"`, `evidence` (the masked sink line), `fix.description`,
plus the engine's own `confidence`, `risk`, `attack`, `source`, `trace`, `dependency`, `ai`. Unreachable
advisories, dismissed findings, dependencies that were not checked, stats and notes are under `details`.

How the wrkr CLI and its MCP tool `scan_security` call it:

```
wrkr-security --json --path <repo dir> [--base <ref>] [--pr <number|url>] [--diff -]   # diff on stdin
```

`--format native` prints the engine's own JSON below (`wrkr.security/v1`, used by AI triage); `render`,
`--baseline` and `bench --report` read either form.

### Engine JSON (`schema: "wrkr.security/v1"`, `--format native`)

```jsonc
{
  "schema": "wrkr.security/v1",
  "tool": "wrkr-security", "version": "0.1.0",
  "root": "/abs/path", "mode": "repo" | "diff:<base>",
  "findings": [Finding],          // ranked, highest risk first
  "unreachable": [Finding],       // dependency advisories not reachable from shipped code
  "dismissed": [Finding],         // present after AI triage: what the reading dropped, each with why
  "unchecked": [ { "file", "ecosystem", "reason", "packages": [] } ],   // dependencies not checked for known vulnerabilities
  "stats": { "files_scanned": 0, "functions_analyzed": 0, "dependencies_checked": 0, "elapsed_ms": 0 },
  "cost":  { "usd": 0.0, "model_calls": 0, "input_tokens": 0, "output_tokens": 0 },
  "notes": ["..."]
}
// Finding
{
  "id": "16 hex chars",           // stable fingerprint (no line numbers): use for dedupe / "new issues only"
  "rule": "sql-injection", "cwe": 89,
  "kind": "code" | "secret" | "dependency",
  "title": "SQL injection",
  "severity": "critical" | "high" | "medium" | "low",
  "confidence": "verified" | "reachable" | "suspected",
  "risk": 0..1000,
  "file": "relative/path", "line": 1, "column": 1, "end_line": 1,
  "snippet": "the sink line (secrets masked)",
  "message": "what is wrong, in plain words",
  "source": { "file": "", "line": 0, "note": "where attacker input enters" },   // taint findings
  "trace": [ { "file": "", "line": 0, "note": "" } ],                           // source -> ... -> sink
  "attack": "concrete input and what it does",
  "fix": "how to fix it",
  "dependency": { "ecosystem", "package", "version", "advisory", "aliases", "fixed_in", "manifest", "imported_by", "dev_only", "declared_in" },
  "ai": { "verdict": "true_positive" | "false_positive" | "uncertain", "confidence": 0..100, "reason", "exploit", "fix", "model" }
}
```

Other outputs: `--format sarif | markdown | comments` (comments = `[{id, path, line, severity, body}]` for PR bots); `wrkr-security render report.json --format ...` re-renders any saved report.

For an MCP server: `scan_repo` -> `wrkr-security --json --path <path>`; `scan_diff` -> `wrkr-security --json --path <path> --base <base>` (or `--diff -` with the diff on stdin); `explain_finding` / `fix_finding` -> `npx @thewrkr/security explain --report <report.json> --id <id>` (returns `{finding, ai, cost}`). Exit codes: 0 ok, 1 `--fail-on` threshold hit, 2 error.

## AI triage

Your own AI decides what the engine's findings are worth. Each goes as a suspicion into the reading that also settles
those of a code review (`engine/reading`): one reader for a file walks it through the code, looks up what is missing in the
whole project, and says what happens, to whom and when. What does harm stays a finding; a missing protection behind which
little gets out is less important, and listed apart; what a named line stops is dropped (kept under `dismissed`, with that line); what
nobody could tell is shown as not settled, with why. Who may call each request handler is read a page of handlers at a time, and what
looks wrong is tried on a copy of the project ([bench/access](../bench/access/README.md)). Numbers and cost:
[bench/settle](../bench/settle/README.md). Budget for one scan: `WRKR_AI_MAX_USD` (default 0.50). `WRKR_MODEL` picks
another model than Claude Haiku 5.5. The report's `cost` has the exact spend. The key comes from the environment only
(`ANTHROPIC_API_KEY`), or your coding agent runs it and there is none.

## Benchmark

`wrkr-security bench --benchmark <BenchmarkJava or BenchmarkPython checkout> [--other semgrep=semgrep.sarif]` scores against the OWASP Benchmark expected results with the official rule (a test counts as detected when a result with its CWE is in its file; score = TPR - FPR per category, averaged).

Results (2026-12-10, static engine, no AI unless noted; Semgrep CE 1.189.0 with `p/java`/`p/python` + `p/owasp-top-ten`, scored by the same code):

| Benchmark | wrkr | Semgrep CE |
|---|---|---|
| OWASP Benchmark Java v1.2 (2740 tests) | +100.0 (TP 1415, FP 0, FN 0) | +17.7 (TPR 59%, FPR 39%) |
| OWASP Benchmark Python v0.1 (1230 tests), first blind run | +36.2 | |
| BenchmarkPython after tuning on the even-numbered half: even (dev) / odd (held out) | +78.8 / +82.4 | |
| BenchmarkPython, all 1230 | +80.2 (TPR 90%, FPR 2.8%) | -0.8 (TPR 4%, FPR 2%; some misses are CWE-tag mismatches) |
| BenchmarkPython, all, with the AI triage before December 23 | +78.9 (TP 385, FP 2; precision 94.9% -> 99.5%) for $1.05 / 1171 findings | |

Read the Java number with care: the engine was developed against BenchmarkJava, so +100 shows the engine models every pattern that benchmark uses, not how it does on code it has never seen. The Python numbers are the honest generalisation signal: +36 blind, +82 on the held-out half after fixing general gaps found on the other half.

## Supply chain

```
wrkr-security sbom [PATH] [--format cyclonedx|spdx] [-o FILE] [--offline]
```

Writes a software bill of materials (CycloneDX 1.5 or SPDX 2.3 JSON) of every dependency the scan sees (the files in [Dependency files](#dependency-files); what is not in the bill, or only in part, is said on stderr), with package URLs and licences. Licences come from the lockfile or installed package, then from deps.dev (cached for a week; `--offline` skips the lookup).

Licence policy, in `.wrkr.yml`:

```yaml
security:
  licenses:
    deny: [GPL-3.0, AGPL-*]   # high-severity finding for any shipped dependency
    warn: [LGPL-*, MPL-2.0]   # low-severity finding
    include_dev: false        # dev-only dependencies are not judged unless true
```

Patterns match SPDX ids (`GPL-3.0` also matches `GPL-3.0-only` and `-or-later`; `*` at the end is a prefix). For `A OR B` you may pick either, so it is denied only when every alternative is; for `A AND B` every licence applies.
