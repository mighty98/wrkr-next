# GitLab (gitlab.com and self-managed)

Use the [template](../../ci/gitlab-ci.yml). It runs in merge request pipelines.

**Token:** GitLab's job token (`CI_JOB_TOKEN`) cannot write comments. Create a project access token (role Developer, scope `api`) and save it as the masked CI/CD variable `GITLAB_TOKEN`.

- One summary note on the merge request, edited in place on every run.
- Line comments are diff discussions on the exact line. Fixes are `suggestion:-a+b` blocks, so **Apply suggestion** works.
- Pass/fail is a `wrkr review` commit status on the merge request's head commit, and the job's exit code (`--fail-on`).

**Self-managed:** nothing to set. The job gets `CI_API_V4_URL`. Outside GitLab CI, set `WRKR_GIT_URL=https://gitlab.example.com`.

**Not yet:** `@wrkr explain` and `@wrkr dismiss` replies.
