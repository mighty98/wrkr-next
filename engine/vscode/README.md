# the wrkr for VS Code and Cursor

Code review, security, accessibility, agent readiness and test & verify, for the change you are making: findings inline in the editor, with **Fix**, **Explain** and **Not a problem** on each one.

It is a thin front end for the `wrkr` command. It adds no engine and no AI of its own.

## Install

1. `npm i -g thewrkr` (or `npm i -D thewrkr` in your project).
2. Install the extension: from the Marketplace or Open VSX (Cursor, VSCodium, Windsurf use Open VSX), or from the file: **Extensions → … → Install from VSIX**.

## Use

| You do | What happens |
|---|---|
| **the wrkr: Check my change** (or the button in Source Control) | runs `wrkr check --json` on your working tree |
| **the wrkr: Check this branch against its base** | the same, with `--base` (setting `wrkr.base`) |
| **the wrkr: Check: choose which checks to run** | pick any of review, security, accessibility, agent readiness, verify |
| Findings | red and yellow squiggles in the editor and the Problems view; Fix · Explain · Not a problem above the line (CodeLens) and in the quick-fix menu (`Ctrl+.`) |
| **Fix** | `wrkr fix <id> --json`: the AI writes a patch, the wrkr proves it, the diff opens beside your file, and it is applied only when you press **Apply** |
| **Explain** | why it is a problem, how it was checked, how sure |
| **Not a problem** | asks why, then `wrkr dismiss`: learned for this repository (`.wrkr/learnings.json`), not raised again |
| **Findings panel** (activity bar, or **Open the findings panel**) | the same three panes as the web app: checks and severity, the list, the details |

## Who runs the AI

You do. The extension never picks an AI itself: it runs `wrkr`, and `wrkr` uses your coding agent over ACP (Claude Code, Codex, Gemini, Copilot…), your API key, or your endpoint, in the order it documents (`wrkr ai` shows it; **the wrkr: Who runs the AI here?** shows what applies in this folder).

- `wrkr.ai` is passed as `--ai` (`auto`, `agent`, `agent:claude`, `key`, `endpoint:URL`, `credits`, `none`). `auto` passes nothing.
- **`ai.allow` in `.wrkr.yml` (and your organisation's policy) always wins.** The setting can only choose among what is allowed. A source that is not allowed fails with the CLI's own message; there is no silent fallback.

## Settings

`wrkr.path`, `wrkr.ai`, `wrkr.checks`, `wrkr.base`, `wrkr.url` (accessibility, agent readiness, verify), `wrkr.verifyStart`, `wrkr.showCodeLens`.

`wrkr.path` and `wrkr.verifyStart` are machine settings: a repository cannot set them, so opening a repository cannot make this extension run a program of its choosing. The extension does nothing in a workspace you have not trusted.

## Build, test, package

```
npm install
npm test             # model, CLI runner and panel (node:test, no editor needed)
npm run test:host    # starts the installed VS Code with the extension and a fake wrkr (set VSCODE_EXE to choose one)
npm run package      # thewrkr-vscode-1.0.0.vsix
```

Publish (not done here): `npx vsce publish` for the Marketplace, `npx ovsx publish` for Open VSX.

Apache-2.0.
