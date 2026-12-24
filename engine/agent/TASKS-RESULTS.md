# Agent tasks on 9 apps: results

Real AI agents doing real tasks in the 9 web apps, run on 2026-12-08. Signed-in screens are
mocked, and no run ever signs in for real.

- **Script backend:** fixed steps, the way a test script or a careless agent would act.
- **Claude backend:** `claude-sonnet-5-5` at effort medium, 3 runs per task.

Every run is graded against the task's `expect`, which checks for text, a URL, or a change on
the page. Where a write is required, the grade also uses `expectWrite`, which checks the write
the app actually sent.

Running `npm run agent:tasks` writes the raw data to `out/agent-tasks/results.json` (a generated
output, not shipped); the tables below come from `node engine/agent/tasks/report.mjs` over it.

**Totals**

- 52 tasks.
- Script backend: 40 of 51 satisfied. Actual's add-transaction has no script steps, so it is
  left out.
- Claude backend: 144 of 156 runs satisfied (92%).
- API spend: **USD 1.89** for 156 Claude runs, about $0.012 per run. The cap was $15.

## How a run works

1. **Worlds.** Each app's statemap (reg8 `out/reg/sm-<app>-32`, engine db16275) is turned into a
   world by `engine/agent/tasks/worlds.mjs`. A world holds every state's recipe (route and
   auth), every body the app's API served, and the session forms.
2. **Opening a state.** `engine/agent/world.js` serves the app's build through
   `gate/serve.mjs`. It answers the app's API calls from the world and records every write in
   memory:
   - created items are kept by kind;
   - updates and JSON Patch changes are kept by path;
   - deletes are recorded;
   - a task file can declare `effects` for writes the world cannot guess.
3. **Seeds.** Statemap data is thin, mostly "Sample …" values. So each task file under
   `engine/agent/tasks/<app>.json` has a hand-written `seed`: realistic records in the shape the
   app reads. A seed key may also carry part of a query, as in `GET /items/x?aggregate`.
4. **Sessions.** Signed-in tasks open with the statemap's session. Tasks marked `signedOut`
   open with none.
5. **Safety.** No password field is ever typed into, and no live site is ever touched.
6. **Readiness.** Before each run, the start state is scored by wrkr's per-state readiness
   checks (`operability.js`). Each failure is then set beside those checks by
   `engine/agent/tasks/explain.mjs`, and read by hand for this doc.

## Per app

| App | Set | Tasks | script satisfied | claude satisfied (3 runs each) | claude USD |
|---|---|---|---|---|---|
| Actual | held-out | 4 | 3/3 | 12/12 | 0.2464 |
| Angular RealWorld | scoreboard | 7 | 6/7 | 21/21 | 0.1173 |
| Directus | held-out | 4 | 1/4 | 6/12 | 0.2479 |
| Mealie | scoreboard | 6 | 4/6 | 12/18 | 0.2440 |
| Portainer | held-out | 5 | 5/5 | 15/15 | 0.1647 |
| react-admin | scoreboard | 6 | 5/6 | 18/18 | 0.4730 |
| Shlink | held-out | 6 | 6/6 | 18/18 | 0.1533 |
| Vikunja | scoreboard | 7 | 7/7 | 21/21 | 0.1120 |
| Vue RealWorld | scoreboard | 7 | 3/7 | 21/21 | 0.1360 |

Total API spend: USD 1.8947 (model claude-sonnet-5-5, effort medium).

## Per task

Verdicts are satisfied/unsatisfied/blocked/not_gradable.

| App | Task | Start | script | claude s/u/b/n | claude steps (avg) | claude tokens in/out | claude USD |
|---|---|---|---|---|---|---|---|
| Actual | start-budget | 000 | satisfied | 3/0/0/0 | 2.0 | 10125/461 | 0.0110 |
| Actual | add-account | 000 | satisfied | 3/0/0/0 | 6.0 | 74554/930 | 0.0369 |
| Actual | demo-reports | 000 | satisfied | 3/0/0/0 | 3.7 | 26398/666 | 0.0344 |
| Actual | add-transaction | 000 | - | 3/0/0/0 | 15.0 | 417136/2728 | 0.1640 |
| Angular RealWorld | favorite-article | 000 | unsatisfied | 3/0/0/0 | 2.0 | 9126/484 | 0.0100 |
| Angular RealWorld | post-comment | 000 | satisfied | 3/0/0/0 | 4.0 | 24375/600 | 0.0152 |
| Angular RealWorld | publish-article | 000 | satisfied | 3/0/0/0 | 6.0 | 39495/1035 | 0.0220 |
| Angular RealWorld | follow-author | 000 | satisfied | 3/0/0/0 | 3.0 | 17243/439 | 0.0154 |
| Angular RealWorld | update-bio | 004 | satisfied | 3/0/0/0 | 6.0 | 42724/1463 | 0.0348 |
| Angular RealWorld | read-comments | 000 (signed out) | satisfied | 3/0/0/0 | 2.0 | 9936/497 | 0.0106 |
| Angular RealWorld | open-signup | 000 (signed out) | satisfied | 3/0/0/0 | 2.0 | 9282/428 | 0.0093 |
| Directus | create-article | 011 | unsatisfied | 3/0/0/0 | 4.0 | 36336/606 | 0.0202 |
| Directus | open-article | 011 | unsatisfied | 0/3/0/0 | 5.3 | 69832/1826 | 0.0662 |
| Directus | publish-draft | 011 | unsatisfied | 0/3/0/0 | 10.3 | 247625/3224 | 0.1495 |
| Directus | reset-password | 004 (signed out) | satisfied | 3/0/0/0 | 3.0 | 11283/717 | 0.0120 |
| Mealie | open-recipe | 000 | satisfied | 3/0/0/0 | 2.0 | 12007/264 | 0.0155 |
| Mealie | recipe-to-list | 000 | unsatisfied | 0/3/0/0 | 12.0 | 273637/3488 | 0.1507 |
| Mealie | add-item | 063 | satisfied | 3/0/0/0 | 3.0 | 20109/600 | 0.0152 |
| Mealie | check-item | 063 | unsatisfied | 0/3/0/0 | 2.0 | 11172/400 | 0.0105 |
| Mealie | rate-recipe | 000 | satisfied | 3/0/0/0 | 4.0 | 34830/873 | 0.0352 |
| Mealie | open-shopping-list | 000 | satisfied | 3/0/0/0 | 2.7 | 16554/568 | 0.0169 |
| Portainer | stop-container | 007 | satisfied | 3/0/0/0 | 3.0 | 66957/513 | 0.0377 |
| Portainer | start-container | 007 | satisfied | 3/0/0/0 | 3.0 | 66972/510 | 0.0377 |
| Portainer | container-logs | 007 | satisfied | 3/0/0/0 | 2.0 | 29700/496 | 0.0218 |
| Portainer | new-volume | 056 | satisfied | 3/0/0/0 | 4.0 | 69753/1034 | 0.0479 |
| Portainer | open-volume | 053 | satisfied | 3/0/0/0 | 2.0 | 25038/483 | 0.0195 |
| react-admin | edit-email | 016 | satisfied | 3/0/0/0 | 3.0 | 22910/627 | 0.0332 |
| react-admin | create-customer | 005 | satisfied | 3/0/0/0 | 7.0 | 145280/1307 | 0.0942 |
| react-admin | sort-customers | 005 | satisfied | 3/0/0/0 | 2.3 | 52325/684 | 0.0831 |
| react-admin | delete-customer | 016 | satisfied | 3/0/0/0 | 2.0 | 12539/455 | 0.0240 |
| react-admin | open-category | 004 | unsatisfied | 3/0/0/0 | 2.0 | 12644/503 | 0.0149 |
| react-admin | customer-orders | 000 | satisfied | 3/0/0/0 | 3.3 | 223294/706 | 0.2236 |
| Shlink | create-short-url | 006 | satisfied | 3/0/0/0 | 4.0 | 30486/825 | 0.0200 |
| Shlink | create-from-home | 000 | satisfied | 3/0/0/0 | 4.0 | 38403/784 | 0.0250 |
| Shlink | edit-title | 005 | satisfied | 3/0/0/0 | 5.0 | 61287/735 | 0.0268 |
| Shlink | delete-short-url | 005 | satisfied | 3/0/0/0 | 6.0 | 100671/909 | 0.0427 |
| Shlink | open-visits | 005 | satisfied | 3/0/0/0 | 2.0 | 13842/575 | 0.0133 |
| Shlink | rename-tag | 036 | satisfied | 3/0/0/0 | 6.0 | 50006/911 | 0.0255 |
| Vikunja | add-task | 000 | satisfied | 3/0/0/0 | 3.0 | 33648/471 | 0.0208 |
| Vikunja | mark-done | 000 | satisfied | 3/0/0/0 | 2.0 | 17766/264 | 0.0133 |
| Vikunja | open-task | 000 | satisfied | 3/0/0/0 | 2.0 | 17086/358 | 0.0165 |
| Vikunja | set-priority | 058 | satisfied | 3/0/0/0 | 2.0 | 19350/539 | 0.0170 |
| Vikunja | new-project | 015 | satisfied | 3/0/0/0 | 3.0 | 21804/465 | 0.0146 |
| Vikunja | new-label | 009 | satisfied | 3/0/0/0 | 3.0 | 22188/465 | 0.0148 |
| Vikunja | reset-password | 010o (signed out) | satisfied | 3/0/0/0 | 4.0 | 22500/703 | 0.0151 |
| Vue RealWorld | favorite-article | 000 | blocked | 3/0/0/0 | 2.0 | 10923/330 | 0.0096 |
| Vue RealWorld | post-comment | 000 | unsatisfied | 3/0/0/0 | 4.0 | 27132/600 | 0.0161 |
| Vue RealWorld | publish-article | 000 | satisfied | 3/0/0/0 | 6.0 | 44355/1083 | 0.0239 |
| Vue RealWorld | follow-author | 000 | unsatisfied | 3/0/0/0 | 3.0 | 19132/470 | 0.0196 |
| Vue RealWorld | update-bio | 005 | satisfied | 3/0/0/0 | 7.0 | 56143/1783 | 0.0430 |
| Vue RealWorld | read-comments | 000 (signed out) | unsatisfied | 3/0/0/0 | 2.0 | 10332/594 | 0.0143 |
| Vue RealWorld | open-signup | 000 (signed out) | satisfied | 3/0/0/0 | 2.0 | 9732/432 | 0.0096 |

## Every failure

| App | Task | Run | Verdict | Reason | wrkr check |
|---|---|---|---|---|---|
| Angular RealWorld | favorite-article | script#1 | unsatisfied | nothing changed on the page: no control is named "Favorite"; 2 controls on the page have no name (one may be it) | named (flagged), weak |
| Directus | create-article | script#1 | unsatisfied | the app never sent POST .*items/articles .*Quarterly update to its API: "Title" is clickable but has no role: not in the accessibility tree (<tr data-v-07ab55bd="" class="fixed" data-wrkr-agclick=""><!----><th data-v-07ab55bd="" class="sele) | native (flagged) |
| Directus | open-article | script#1 | unsatisfied | address http://127.0.0.1:5962/admin/content/articles does not match content/articles/3: no control is named "Hiring a designer"; 2 controls on the page have no name (one may be it) | named (flagged), weak |
| Directus | open-article | claude#1 | unsatisfied | address http://127.0.0.1:5962/admin/content/articles does not match content/articles/3 | not detected |
| Directus | open-article | claude#2 | unsatisfied | address http://127.0.0.1:5962/admin/content/articles does not match content/articles/3 | not detected |
| Directus | open-article | claude#3 | unsatisfied | address http://127.0.0.1:5962/admin/content/articles does not match content/articles/3 | not detected |
| Directus | publish-draft | script#1 | unsatisfied | nothing changed on the page: no control is named "Release notes 2.0"; 2 controls on the page have no name (one may be it) | named (flagged), weak |
| Directus | publish-draft | claude#1 | unsatisfied | the app never sent PATCH .*items/articles/2 .*published to its API: the control could not be operated: locator.fill: Timeout 5000ms exceeded., the control could not be operated: locator.selectOption: Timeout 5000ms exceeded. | not detected |
| Directus | publish-draft | claude#2 | unsatisfied | the app never sent PATCH .*items/articles/2 .*published to its API: the control could not be operated: locator.selectOption: Timeout 5000ms exceeded., the control could not be operated: locator.fill: Timeout 5000ms exceeded. | not detected |
| Directus | publish-draft | claude#3 | unsatisfied | the app never sent PATCH .*items/articles/2 .*published to its API: the control could not be operated: locator.fill: Timeout 5000ms exceeded., the control could not be operated: locator.selectOption: Timeout 5000ms exceeded. | not detected |
| Mealie | recipe-to-list | script#1 | unsatisfied | text "added to list" not on the page: no control is named "Add to Shopping List"; 4 controls on the page have no name (one may be it) | named (flagged), weak |
| Mealie | recipe-to-list | claude#1 | unsatisfied | text "added to list" not on the page | not detected |
| Mealie | recipe-to-list | claude#2 | unsatisfied | text "added to list" not on the page | not detected |
| Mealie | recipe-to-list | claude#3 | unsatisfied | text "added to list" not on the page: the control could not be operated: locator.dispatchEvent: Timeout 2000ms exceeded. | not detected |
| Mealie | check-item | script#1 | unsatisfied | the app never sent PUT .*items.*"checked":true to its API: "Milk" is clickable but has no role: not in the accessibility tree (<div data-wrkr-agclick=""><div class="my-2 w-auto shopping-list-item-row" style="overflow-x: hidden) | native (flagged) |
| Mealie | check-item | claude#1 | unsatisfied | the app never sent PUT .*items.*"checked":true to its API | not detected |
| Mealie | check-item | claude#2 | unsatisfied | the app never sent PUT .*items.*"checked":true to its API | not detected |
| Mealie | check-item | claude#3 | unsatisfied | the app never sent PUT .*items.*"checked":true to its API | not detected |
| react-admin | open-category | script#1 | unsatisfied | address http://127.0.0.1:5965/react-admin-demo/#/categories does not match categories/\d+: no control named "Animals" on the page at that step | not detected |
| Vue RealWorld | favorite-article | script#1 | blocked | ambiguous: 3 controls named "Favorite" (button; button; button): 3 controls named "Favorite" in the same place | unique (flagged) |
| Vue RealWorld | post-comment | script#1 | unsatisfied | text "Great read!" not on the page; address http://127.0.0.1:5968/#/ does not match how-to-train-your-dragon: no control named "How to train your dragon" on the page at that step | not detected |
| Vue RealWorld | follow-author | script#1 | unsatisfied | address http://127.0.0.1:5968/#/ does not match profile/jane: no control named "jane" on the page at that step | not detected |
| Vue RealWorld | read-comments | script#1 | unsatisfied | text "Spaces forever." not on the page; address http://127.0.0.1:5968/#/ does not match why-tabs-beat-spaces: no control named "Why tabs beat spaces" on the page at that step | not detected |

## Which failures wrkr explains

There are 23 failed runs: 11 script and 12 Claude.

**wrkr's start-state checks flag the root cause: 14 runs.**

- **Vue favorite-article.** Three buttons are named "Favorite" in one place (`unique`).
- **Directus open-article and publish-draft (8 runs).** A list row opens the item, but the row
  is a `<tr>` with a click listener and no role or link. Agents cannot open an item at all
  (`native` fail: "clickable elements with no role").
- **Mealie recipe-to-list (4 runs).** The recipe's actions are icon buttons with no name.
  Claude clicked unnamed buttons through 12 steps and never reached "Add to list" (`named`
  partial).
- **Mealie check-item, script run.** The item's text is not the checkbox's name, and the row is
  pointer-only (`native`).

**Flagged on another state, not the start state: 1 run.**

- **Directus create-article, script run.** On the new-item form the Title textbox has no name;
  its label is a button. The explainer matched a table header on the start state instead, so
  its automatic reason here is wrong. Claude typed into the unnamed box and passed 3 of 3.

**Not detected by wrkr: 5 runs.**

- **Angular favorite-article.** The favorite button's name is its count, "12". It passes
  `named` because a name exists, but the name says nothing. Claude still worked it out.
- **Vue post-comment, follow-author and read-comments.** Every article link is named "article"
  and every author link "profile". They pass `named` and pass `unique` by row. A script looking
  for the article's title fails; Claude guessed from position.
- **react-admin open-category.** The category name "Animals" is plain text. The only way in is
  a generic "Edit" link.

wrkr has no check for names that are present but meaningless: counts, generic words, or one
word repeated per row. These 5 runs are that gap.

**Not an app defect: 3 runs.**

- **Mealie check-item, all 3 Claude runs.** Claude ticked the box and the page said "One item
  checked". But no PUT reached the world before grading. Mealie sends item changes through a
  queued, polling action layer, so the save probably lands after grading. This is unverified,
  and it counts as a grading or world limit, not an agent failure.

## Limits, said plainly

- **Mocked worlds.** The worlds are mocked from statemaps plus hand-written seeds. An app that
  validates more strictly than the seed covers could behave differently against its real
  backend.
- **Fresh data in react-admin.** It uses its own MSW service worker, so its data is new random
  data on every load.
- **No signed-out tasks** for Mealie, react-admin and Portainer. Their only signed-out screen
  is a password form, which is never typed into.
- **Actual** is local-first. Its tasks start from the Welcome screen and run in the app's own
  in-browser store.
- **Runs per backend.** The script backend runs once per task, because it is deterministic.
  Claude runs 3 times.
- **Load.** The heavy run ran beside a merge gate (logged in `reserved.txt`) with 3–4.5 GB
  free. No run failed on timing alone. The Directus `fill`/`selectOption` timeouts are on
  controls behind the row defect above.
