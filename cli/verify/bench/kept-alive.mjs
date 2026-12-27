// What keeps a test process alive once its tests are over: every half minute what is open in it, by Node's own account, and
// the processes there are. It keeps nothing alive itself. Run:
//   NODE_OPTIONS="--import file://$PWD/cli/verify/bench/kept-alive.mjs" node --test cli/verify/reach.test.mjs
import { spawnSync } from 'node:child_process';

// Only the process that runs the tests, not the one that waits for it, and nothing that is started from it.
if (process.env.NODE_TEST_CONTEXT && process.argv[1]?.endsWith('.test.mjs')) {
  delete process.env.NODE_OPTIONS;
  const t0 = Date.now(), say = (x) => process.stderr.write(`ALIVE ${((Date.now() - t0) / 1000).toFixed(0)} s: ${x}\n`);
  const about = (h) => [h.constructor?.name, h.spawnfile, h.pid, h.exitCode ?? h.signalCode, h.remoteAddress && `${h.remoteAddress}:${h.remotePort}`, h.path ?? h._pipeName, h._handle?.fd, h.destroyed && 'destroyed', h.spawnargs?.join(' ').slice(0, 200)].filter((x) => x !== undefined && x !== null && x !== false).join(' ');
  const all = () => (process.platform === 'win32' ? '' : spawnSync('ps', ['-eo', 'pid,ppid,pgid,etime,args'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => !/\[[^\]]+\]$/.test(l)).map((l) => l.slice(0, 220)).join('\n'));
  setInterval(() => say([process.getActiveResourcesInfo().join(' '), ...process._getActiveHandles().map((h) => `  ${about(h)}`), ...process._getActiveRequests().map((h) => `  request ${h.constructor?.name}`), all()].join('\n')), 30_000).unref();
  process.on('exit', (code) => say(`gone, with ${code}`));
}
