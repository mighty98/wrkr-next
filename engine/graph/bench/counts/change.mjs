// One pull request as one version of the engine sees it, without any AI: what is certain, what is not decided.
// node change.mjs <folder of the engine> <folder of the project> <base> <head>
const [, , root, dir, base, head] = process.argv, from = (p) => import(new URL(`file://${process.platform === 'win32' ? '/' : ''}${root.replaceAll('\\', '/')}/engine/review/src/${p}`));
const [{ analyzeChange }, { Repo }, { parseDiff }, { diffText }] = await Promise.all(['graph/analyze.js', 'source/repo.js', 'source/diff.js', 'source/git.js'].map(from));
const t = performance.now(), a = await analyzeChange(new Repo({ root: dir, base, head }), parseDiff(diffText(dir, base, head)));
const f = (x) => ({ kind: x.kind, file: x.file, line: x.line, symbol: x.symbol, detail: x.detail, why: x.why, stops: x.stops });
process.stdout.write(`${JSON.stringify({ facts: a.facts.map(f), undecided: (a.undecided || []).map(f), unchecked: a.unchecked || [], s: Math.round((performance.now() - t) / 1000), MB: Math.round(process.resourceUsage().maxRSS / 1024) })}\n`, () => process.exit(0));
