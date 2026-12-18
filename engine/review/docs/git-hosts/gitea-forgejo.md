# Gitea and Forgejo (Codeberg too)

Use the Actions template for [Gitea](../../ci/gitea-actions.yml) or [Forgejo](../../ci/forgejo-actions.yml). The job token posts everything; no extra secret is needed beyond the model key.

- One summary comment, edited in place on every run.
- Line comments come in one review.
- Pass/fail is a `wrkr review` commit status. It is `warning` when there are findings below the gate.
- Fixes are shown as a code block to copy. If your server renders `suggestion` blocks, set `WRKR_SUGGESTIONS=github`.

**Other CI** (Woodpecker, Drone): set `WRKR_GIT_HOST=gitea` (or `forgejo`), `WRKR_GIT_URL`, `WRKR_GIT_REPO`, `WRKR_PR` and `WRKR_GIT_TOKEN`. The token needs repository and issue write.
