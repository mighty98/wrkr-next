# the wrkr on every git host

`wrkr-review pr` reviews the pull request (merge request on GitLab) of the CI build it runs in and posts the result back to the host. It works out the host, repository, PR number and token from the CI system's own variables, or from the `origin` remote.

| Host | Page | CI template |
|---|---|---|
| GitHub, GitHub Enterprise Server | [github.md](github.md) | [github-workflow.yml](../../ci/github-workflow.yml) (or the Action) |
| GitLab.com, GitLab self-managed | [gitlab.md](gitlab.md) | [gitlab-ci.yml](../../ci/gitlab-ci.yml) |
| Bitbucket Cloud, Bitbucket Data Center | [bitbucket.md](bitbucket.md) | [bitbucket-pipelines.yml](../../ci/bitbucket-pipelines.yml) |
| Azure DevOps Services, Azure DevOps Server | [azure-devops.md](azure-devops.md) | [azure-pipelines.yml](../../ci/azure-pipelines.yml) |
| Gitea, Forgejo (Codeberg) | [gitea-forgejo.md](gitea-forgejo.md) | [gitea-actions.yml](../../ci/gitea-actions.yml), [forgejo-actions.yml](../../ci/forgejo-actions.yml) |

## What you get on each host

|  | GitHub | GitLab | Bitbucket Cloud | Bitbucket DC | Azure DevOps | Gitea / Forgejo |
|---|---|---|---|---|---|---|
| One summary comment, updated in place | yes | yes | yes | yes | yes (a closed thread) | yes |
| Comments on the exact lines | yes | yes | yes | yes | yes | yes |
| Fix you can apply with one click | yes | yes | no: a code block to copy | yes (8.x+) | yes | no: a code block to copy |
| Pass/fail | check run with annotations | commit status | build status + Code Insights report | build status + Code Insights report | PR status (a branch policy can require it) | commit status |
| Only new lines reviewed on each push | yes | yes | yes | yes | yes | yes |
| `@wrkr explain` / `@wrkr dismiss` replies | yes | not yet | not yet | not yet | not yet | not yet |
| Collapsible sections | yes | yes | no: plain headings | no: plain headings | no: plain headings | yes |

Where a host shows HTML as text (Bitbucket, Azure DevOps), the wrkr uses plain Markdown: headings instead of collapsible sections, and its bookkeeping goes in a hidden Markdown reference (`[//]: # (...)`) instead of an HTML comment.

## Settings

| Variable | What it does |
|---|---|
| `WRKR_GIT_TOKEN` | The token the wrkr posts with. Takes precedence over the host's own variable (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `SYSTEM_ACCESSTOKEN`, `GITEA_TOKEN`, `FORGEJO_TOKEN`). |
| `WRKR_GIT_HOST` | Force the host: `github`, `gitlab`, `bitbucket`, `bitbucket-server`, `azure-devops`, `gitea`, `forgejo`. |
| `WRKR_GIT_URL` | The server address for a self-managed host, e.g. `https://gitlab.example.com`, `https://bitbucket.example.com`, `https://tfs.example.com/tfs/DefaultCollection`. |
| `WRKR_GIT_REPO` | `owner/repo`, `group/sub/repo`, `PROJECT/repo` or `project/repo` when it cannot be worked out. |
| `WRKR_PR` | The PR number, when the CI system does not say it. |
| `WRKR_GIT_USER` | With Basic authentication (Bitbucket API tokens or app passwords): the account. |
| `WRKR_GIT_AUTH` | `bearer` or `basic`, to override the default for the host. |

The token is only ever sent in the `Authorization` header. It is never printed or put in a URL.

The checkout needs the full history (`fetch-depth: 0`, `GIT_DEPTH: 0`, `clone: depth: full`), because the review diffs against the merge base.
