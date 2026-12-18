# Azure DevOps (Services and Server)

Use the [template](../../ci/azure-pipelines.yml). For Azure Repos, add it as **Build validation** in the target branch's policy.

**Token:** the template maps `SYSTEM_ACCESSTOKEN: $(System.AccessToken)`. Give "<Project> Build Service (<org>)" the **Contribute to pull requests** permission on the repository. A PAT (Code: read & write) in `WRKR_GIT_TOKEN` works too.

- The summary is one PR thread, created as closed so that it never blocks "all comments resolved". It is edited in place on every run.
- Line comments are active threads on the exact lines. Fixes are `suggestion` blocks you can apply from the PR.
- Pass/fail is a PR status, `thewrkr/wrkr-review`. Add it as a required status check in the branch policy to block merges.
- Azure DevOps shows HTML as text, so the summary uses plain headings.

**Server (on-premises):** the pipeline gets `SYSTEM_COLLECTIONURI`. Outside Pipelines, set `WRKR_GIT_URL=https://tfs.example.com/tfs/DefaultCollection`. The wrkr calls REST API 7.0 (Server 2022 and later).
