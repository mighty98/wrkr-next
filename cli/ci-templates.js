// CI files for `wrkr init` on hosts other than GitHub (GitHub uses the one Action thewrkr/wrkr@v1,
// written by start.js). Each runs one job on pull requests: `wrkr check --post`, which runs the
// checks .wrkr.yml turns on and puts the result on the pull request the same way on every host:
// one status named "the wrkr", one summary comment edited in place, at most 10 inline comments.
// Set WRKR_UPLOAD to true (with WRKR_API_KEY) to keep the results in your org's history.
// Templates also ship in ci/ for copying by hand (`npm run ci-templates` rewrites them).

// Playwright's image has Node 22 and the browser libraries; the tag follows the bundled Playwright.
const IMAGE = 'mcr.microsoft.com/playwright:v1.64.1-noble';
const CHECK = 'npx -y thewrkr check --post --out wrkr-out';
const VARS = `#   WRKR_URL           the preview URL for accessibility and agent readiness (optional)
#   ANTHROPIC_API_KEY  your own model key for code review; or WRKR_AI_URL (an OpenAI-compatible endpoint);
#                      or WRKR_API_KEY (the wrkr credits). Without any, review runs the checks that need no AI.
#   WRKR_UPLOAD        true: upload the results to your org's history in the wrkr Cloud (needs WRKR_API_KEY)`;

export function gitlabCi() {
  return `# The wrkr on every merge request: code review, security, accessibility, agent readiness.
# Written by \`npx thewrkr init\`. Add to .gitlab-ci.yml:   include: { local: .gitlab/wrkr.yml }
# CI/CD variables (masked; not protected, so merge request pipelines see them):
#   GITLAB_TOKEN       project access token, role Developer, scope api (CI_JOB_TOKEN cannot comment)
${VARS}
the-wrkr:
  stage: test
  image: ${IMAGE}
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  variables:
    GIT_DEPTH: "0"
    WRKR_PREVIEW_URL: $WRKR_URL
  script:
    - ${CHECK}
  artifacts:
    when: always
    paths: [wrkr-out/]
`;
}

export function bitbucketPipelines() {
  return `# The wrkr on every pull request: code review, security, accessibility, agent readiness.
# Written by \`npx thewrkr init\`. Repository variables (secured):
#   WRKR_GIT_TOKEN     repository access token with "Pull requests: write"
${VARS}
pipelines:
  pull-requests:
    '**':
      - step:
          name: the wrkr
          image: ${IMAGE}
          clone:
            depth: full
          script:
            - export WRKR_PREVIEW_URL="$WRKR_URL"
            - ${CHECK}
          artifacts:
            - wrkr-out/**
`;
}

export function azurePipelines() {
  return `# The wrkr on every pull request: code review, security, accessibility, agent readiness.
# Written by \`npx thewrkr init\`. Azure Repos: add this pipeline as Build validation in the branch policy.
# Repository security: "<Project> Build Service" needs "Contribute to pull requests".
# Pipeline variables (secrets marked secret):
${VARS}
trigger: none
jobs:
  - job: the_wrkr
    displayName: the wrkr
    pool:
      vmImage: ubuntu-latest
    container: ${IMAGE}
    steps:
      - checkout: self
        fetchDepth: 0
      - script: ${CHECK}
        displayName: the wrkr
        env:
          SYSTEM_ACCESSTOKEN: $(System.AccessToken)
          WRKR_PREVIEW_URL: $(WRKR_URL)
          ANTHROPIC_API_KEY: $(ANTHROPIC_API_KEY)
          WRKR_API_KEY: $(WRKR_API_KEY)
          WRKR_UPLOAD: $(WRKR_UPLOAD)
      - publish: wrkr-out
        artifact: wrkr-out
        condition: always()
`;
}

export function giteaActions(kind = 'gitea') {
  const forgejo = kind === 'forgejo';
  const checkout = forgejo ? 'https://code.forgejo.org/actions/checkout@v4' : 'actions/checkout@v4';
  const tokenVar = forgejo ? 'FORGEJO_TOKEN' : 'GITEA_TOKEN';
  return `# The wrkr on every pull request: code review, security, accessibility, agent readiness.
# Written by \`npx thewrkr init\`. The job token posts the results. Variables (vars) and secrets:
${VARS}
on:
  pull_request:
    types: [opened, synchronize, reopened]
jobs:
  the-wrkr:
    runs-on: ${forgejo ? 'docker' : 'ubuntu-latest'}
    container:
      image: ${IMAGE}
    steps:
      - uses: ${checkout}
        with:
          fetch-depth: 0
      - run: ${CHECK}
        env:
          WRKR_GIT_HOST: ${kind}
          ${tokenVar}: \${{ secrets.GITHUB_TOKEN }}
          WRKR_PREVIEW_URL: \${{ vars.WRKR_URL }}
          WRKR_UPLOAD: \${{ vars.WRKR_UPLOAD }}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          WRKR_API_KEY: \${{ secrets.WRKR_API_KEY }}
`;
}

/**
 * Where the CI file goes for each host, and what to tell the person. GitLab and Bitbucket have one
 * pipeline file per repository, so an existing one is never overwritten: GitLab gets an include,
 * Bitbucket gets a file to merge.
 */
export function ciFileFor(kind, { exists = () => false } = {}) {
  switch (kind) {
    case 'gitlab': return { path: '.gitlab/wrkr.yml', text: gitlabCi(), next: 'add `include: { local: .gitlab/wrkr.yml }` to .gitlab-ci.yml, and set the GITLAB_TOKEN CI/CD variable (WRKR_URL and a model key are optional)' };
    case 'bitbucket': return exists('bitbucket-pipelines.yml')
      ? { path: '.wrkr/bitbucket-pipelines.yml', text: bitbucketPipelines(), next: 'merge .wrkr/bitbucket-pipelines.yml into your bitbucket-pipelines.yml, and set the WRKR_GIT_TOKEN repository variable' }
      : { path: 'bitbucket-pipelines.yml', text: bitbucketPipelines(), next: 'set the WRKR_GIT_TOKEN repository variable (WRKR_URL and a model key are optional)' };
    case 'azure-devops': return { path: 'azure-pipelines.wrkr.yml', text: azurePipelines(), next: 'create a pipeline from azure-pipelines.wrkr.yml and add it as Build validation on the target branch' };
    case 'gitea': return { path: '.gitea/workflows/wrkr.yml', text: giteaActions('gitea'), next: 'optional: set the WRKR_URL variable and a model key secret' };
    case 'forgejo': return { path: '.forgejo/workflows/wrkr.yml', text: giteaActions('forgejo'), next: 'optional: set the WRKR_URL variable and a model key secret' };
    case 'bitbucket-server': return null; // no built-in CI: docs/git-hosts/bitbucket.md shows the Jenkins/Bamboo command
    default: return null;
  }
}

/** The files in ci/ (kept equal to what `wrkr init` writes; a test checks it). */
export const CI_FILES = {
  'gitlab-ci.yml': gitlabCi,
  'bitbucket-pipelines.yml': bitbucketPipelines,
  'azure-pipelines.yml': azurePipelines,
  'gitea-actions.yml': () => giteaActions('gitea'),
  'forgejo-actions.yml': () => giteaActions('forgejo'),
};
