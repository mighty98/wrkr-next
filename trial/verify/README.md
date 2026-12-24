# Does verify notice the bugs?

`wrkr verify` runs an app before and after a change and reports what a user would see go wrong. The files here measure
it on real apps: how many bugs it notices, and how often it raises an alarm where nothing is wrong.

- `cases.json`: 19 apps and 145 cases. A case is one small change to one app. 78 are `broken` (a user would call the
  result a bug), 67 are `same` (the code is written in other words and the app behaves as before).
- `run.mjs`: plays the cases on one or more versions of wrkr and makes the tables.
- `api.mjs`: a small stand-in for the server one of the apps needs. It serves made-up data.
- `loaded.mjs`: writes down which files a run loaded, to be sure that each version ran its own code.

## Run it

On GitHub: the workflow "Trial", started by hand. It shares the cases out over up to 20 jobs and ends with one table,
on the page of the run. A branch or tag is played, and named in the table, as the commit it was at when the round began.
A case whose job was lost is in the table too, as not finished.

On your machine (Node 22 and git; on Windows from Git Bash), with this repository cloned from GitHub:

    node trial/verify/run.mjs --versions npm:1.0.2,main --only word-peaks:b1+s1

This puts the versions, the app and their packages into a folder in your temp directory (`trial-...`), which you can
delete afterwards, and lets Playwright install the Chromium they use. A case takes from half a minute to several minutes
for each version. The tables are in `out/RESULTS.md`, everything a run said is in `out/results.json`.

## An app against itself

    node trial/verify/run.mjs --itself 3 --slow 6 --versions main --only word-peaks

A page also changes with the time, with chance and with the speed of the computer. verify must not take that for the work
of a change. So each app is played against itself: the change is one space at the end of a line of code, which the app
cannot notice, and any finding is a failure. In the first round both sides are equally fast, in the second the old side
has a processor so many times slower, in the third the new one, and so on (on GitHub: the inputs "itself" and "slow").

The table shows for each round what was found and how many steps were taken, the first step at which two rounds did not do
the same, and the first at which the two sides were not at the same moment of the page's own time. The last two need a
version that writes down its steps (`trace` in each of `walks`); for an older one the steps are read from its log, where
long ones are cut off, and the table says so.

## How it counts

- A `broken` case is right when verify reports anything at all on it, a `same` case when it reports nothing.
- A case that crashes, where nothing could be compared, or that has no result after 12 minutes is "not finished". It is
  never counted as right, and it stays in the table.
- A page that verify could not compare is not a quiet page. The totals are there twice: with all cases, and without
  those where a page was not compared.
- All versions run on the same machine, case by case in turn, and none of them uses an AI.

## How far to trust it

- The cases were written from the source of the apps before verify first ran on them, and none was changed because of a
  result. A case would be taken out only if it is wrong in itself, and the reason would be said here.
- These apps are known by now: verify has been worked on with their results in sight. A number from here says whether a
  version got better or worse. It does not say how verify does on an app it has never met. For that we keep other cases,
  and they are not in this folder.
- Every bug here was put in on purpose, one to a change, and the apps are small web apps.

## The apps

Nothing of the apps is in this repository, except the few lines in `cases.json` that a case finds and replaces. Each app
is cloned from its own repository, at one commit, while the cases run, and it stays under its own licence:

- [gabrielecirulli/2048](https://github.com/gabrielecirulli/2048), MIT
- [tastejs/todomvc](https://github.com/tastejs/todomvc), MIT, see its license.md: todomvc-es6 and todomvc-vue
- [mutoe/vue3-realworld-example-app](https://github.com/mutoe/vue3-realworld-example-app), MIT: vue-realworld
- [WebDevSimplified/react-habit-tracker](https://github.com/WebDevSimplified/react-habit-tracker), MIT
- [Pustur/genshin-impact-team-randomizer](https://github.com/Pustur/genshin-impact-team-randomizer), MIT
- [vincenzo-afk/Ledgerly](https://github.com/vincenzo-afk/Ledgerly), MIT
- [hallucinogen/gogo-invoice](https://github.com/hallucinogen/gogo-invoice), MIT
- [barelyhuman/mark](https://github.com/barelyhuman/mark), MIT
- [StephenGunn/game-of-life-svelte](https://github.com/StephenGunn/game-of-life-svelte), MIT
- [jakearchibald/svgomg](https://github.com/jakearchibald/svgomg), MIT
- [shangzhenyang/calculator](https://github.com/shangzhenyang/calculator), MIT
- [sakihet/trellith](https://github.com/sakihet/trellith), MIT
- [Jack-Li-Npu/pomodoro-timer](https://github.com/Jack-Li-Npu/pomodoro-timer), MIT
- [santiago-pan/mortgage-calculator](https://github.com/santiago-pan/mortgage-calculator), MIT
- [antfu/vue-minesweeper](https://github.com/antfu/vue-minesweeper), MIT
- [fimion/vue-solitaire](https://github.com/fimion/vue-solitaire), MIT
- [vegeta897/word-peaks](https://github.com/vegeta897/word-peaks), MIT
- [huffmanks/tools-nextjs](https://github.com/huffmanks/tools-nextjs), MIT
