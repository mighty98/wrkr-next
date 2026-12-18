# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue, pull request or discussion.

Use GitHub's private vulnerability reporting on this repository: the **Security** tab, then
**Report a vulnerability**. Only the maintainers see the report.

Or email **security@thewrkr.com**. Repository: <https://github.com/thewrkr/wrkr>.

Please include what you found, the version or commit, how to reproduce it, and what an attacker could
do with it. We will acknowledge the report, keep you informed while we work on a fix, and credit you
in the release notes unless you ask us not to. Please give us a reasonable time to release a fix
before you disclose the problem publicly.

## Supported versions

Security fixes go into the latest release. Older releases are not patched.

## Scope

In scope: the wrkr command line, engine, fix agent, report generator, the scan API and web viewer in
this repository, and the GitHub Action (`action.yml`).

Worth knowing when you assess a report:

- The wrkr loads the pages you point it at in a local browser and, in `wrkr map` and `--explore`,
  answers the app's own API calls with mock data. It never signs in to a real account.
- `--repo` builds untrusted repositories inside a gVisor sandbox (`builder/`, `infra/setup-gvisor.sh`).
  An escape from that sandbox is in scope.
- An installed copy reads only `WRKR_*` settings from a project's `.env`, never its API keys. A model
  key for the fix agent (BYOK) is taken from the shell environment. A path by which the wrkr could leak
  a key (into a report, a log, a patch or a model prompt) is in scope.
- The scan API (`api/`) refuses private and localhost addresses unless `WRKR_ALLOW_PRIVATE=1`; a way
  around that is in scope.

Out of scope: findings in third-party dependencies that have no impact on the wrkr (report those
upstream), and denial of service by scanning very large sites on your own machine.
