// The worlds runner's container entry. It runs in a Linux container beside the Docker engine it drives (the engine's
// socket is mounted), so `wrkr verify` works the same from macOS, Windows or Linux, and repository paths never have
// to exist on the Docker host.
//
// stdin: one JSON object { entry, runtimeId?, authored, trees: { base: [{ path, mode, data }], head: [...] } }
//        (data is base64). stdout: one JSON object { sides: { base, head } } (see world.mjs `runWorld`). Progress
//        goes to stderr.
import './trace.mjs';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describeWorld, discoverWorld, planWorld, runWorld } from './world.mjs';

const log = message => process.stderr.write(`${message}\n`);
const read = async () => { const chunks = []; for await (const c of process.stdin) chunks.push(c); return JSON.parse(Buffer.concat(chunks).toString('utf8')); };

const request = await read();
const work = mkdtempSync(join(tmpdir(), 'wrkr-world-'));
const repository = join(work, 'repo');
mkdirSync(repository);
const date = '2026-01-01T00:00:00Z';
const git = (...args) => execFileSync('git', ['-C', repository, '-c', 'user.name=the wrkr', '-c', 'user.email=verify@thewrkr.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
git('init', '-q');
const revisions = {};
for (const side of ['base', 'head']) {
  git('rm', '-r', '-q', '--ignore-unmatch', '.');
  for (const file of request.trees[side]) {
    const target = join(repository, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(file.data, 'base64'));
    if (file.mode === '100755') chmodSync(target, 0o755);
  }
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', side);
  revisions[side] = git('rev-parse', 'HEAD');
}

// The materialization cache (images, BuildKit state) is keyed by content and lives across gates in the mounted
// directory, so a base that was built before, or a dependency layer that did not change, is not built again.
const cacheDirectory = process.env.WRKR_WORLD_CACHE || '/tmp/wrkr-worlds/cache';
mkdirSync(cacheDirectory, { recursive: true });

const sides = {};
const runSide = async (side) => {
    const source = { repository, revision: revisions[side], repositoryId: 'wrkr-verify', cacheDirectory };
    const discovery = discoverWorld(source, request.entry);
    const world = await planWorld(discovery, request.authored);
    const summary = await runWorld({ source, entry: request.entry, runtimeId: request.runtimeId ?? 'container:Dockerfile', world, discovery, log: m => log(`${side}: ${m}`) });
    sides[side] = { ...summary, discovered: describeWorld(discovery) };
    log(`${side}: ${summary.status}${summary.agreed === false ? ' (the two instances disagreed)' : ''} in ${summary.seconds} s`);
};
try {
  // Base and head are independent worlds: run them side by side (WRKR_WORLD_SERIAL=1 runs one after the other).
  if (process.env.WRKR_WORLD_SERIAL === '1') for (const side of ['base', 'head']) await runSide(side);
  else await Promise.all(['base', 'head'].map(runSide));
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify({ sides })}\n`);
