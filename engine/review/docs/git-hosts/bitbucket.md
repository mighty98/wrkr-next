# Bitbucket Cloud and Bitbucket Data Center

## Cloud

Use the [template](../../ci/bitbucket-pipelines.yml). It runs on pull requests.

**Token:** Pipelines has no built-in API token. Create a repository access token with **Pull requests: write** and save it as the secured variable `WRKR_GIT_TOKEN`. To use an Atlassian API token instead, also set `WRKR_GIT_USER` to the account email.

- One summary comment, edited in place on every run.
- Line comments on the exact lines.
- Pass/fail: a `wrkr-review` build status (merge checks count it) and a Code Insights report, with one annotation per finding in the diff view.
- Fixes are shown as a code block to copy. The wrkr does not rely on Bitbucket Cloud rendering suggestion blocks from the API.
- Bitbucket shows HTML as text, so the summary uses plain headings.

## Data Center / Server

There is no built-in CI, so run the CLI from Jenkins, Bamboo or another runner on pull request builds:

```sh
WRKR_GIT_HOST=bitbucket-server \
WRKR_GIT_URL=https://bitbucket.example.com \
WRKR_GIT_REPO=PROJ/repo \
WRKR_PR=$PULL_REQUEST_ID \
WRKR_GIT_TOKEN=$BITBUCKET_HTTP_TOKEN \
npx -y @thewrkr/review pr --fail-on high
```

The repository and server are read from an `https://host/scm/proj/repo.git` or `ssh://git@host:7999/proj/repo.git` remote when not set. The token is an HTTP access token with repository write.

- Comments and line comments, as on Cloud. Fixes are `suggestion` blocks, which Data Center 8.x renders with **Apply suggestion**.
- Pass/fail: a build status and a Code Insights report with annotations. A required-report merge check can block on it.
