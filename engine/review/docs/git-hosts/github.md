# GitHub and GitHub Enterprise Server

Use the Action ([template](../../ci/github-workflow.yml)). It needs `pull-requests: write` and `checks: write`.

- Findings arrive as one review with line comments. Fixes are `suggestion` blocks you can commit from the PR.
- One summary comment, updated on every run.
- A `wrkr review` check run with annotations. It fails only at or above `fail_on`.
- Replies: `@wrkr explain`, `@wrkr dismiss <reason>`, and `@wrkr review` on the PR.

**Enterprise Server:** nothing to set. Actions passes `GITHUB_API_URL` (`https://<host>/api/v3`). Outside Actions, set `WRKR_GIT_URL=https://<host>` and `WRKR_GIT_TOKEN`.

**Other CI on a GitHub repository** (Jenkins, Buildkite and so on): run `npx -y @thewrkr/review pr`, with `WRKR_GIT_HOST=github`, `WRKR_GIT_TOKEN` (a fine-grained token with Pull requests and Checks: read and write) and `WRKR_PR`.
