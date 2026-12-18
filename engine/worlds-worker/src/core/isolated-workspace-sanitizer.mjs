import { createHash } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { basename, isAbsolute, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';

const sensitiveNames = new Set(['.env', '.env.local', '.env.development.local', '.env.production.local', '.env.test.local', '.env.selfhosted.local', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.netrc', 'ngrok.yaml', 'ngrok.yml']);
const digest = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Remove configuration that setup copied from outside immutable source.
 * Only ignored/untracked regular files with recognized secret-bearing names
 * are eligible; tracked target source is never removed. */
export async function sanitizeIsolatedWorkspace({ workspace } = {}) {
  if (typeof workspace !== 'string' || !workspace || !isAbsolute(workspace) || workspace.includes('\0')) throw Error('Absolute isolated workspace required');
  const root = resolve(workspace);
  const listed = await git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--']);
  const candidates = listed.stdout.split(/\r?\n/u).filter(Boolean).map(path => path.replace(/\\/gu, '/')).sort();
  const removed = [];
  for (const relative of candidates) {
    const path = resolve(root, relative);
    if (path === root || !path.startsWith(root + sep)) throw Error('Workspace sanitizer path escaped its owned root');
    if (!sensitiveNames.has(basename(path))) continue;
    const stat = await lstat(path).catch(() => null);
    if (!stat || stat.isDirectory() || stat.isSymbolicLink()) throw Error('Workspace sanitizer refuses non-regular secret-bearing path');
    await rm(path, { force: true });
    removed.push(relative);
  }
  const body = { kind: 'WorldsIsolatedWorkspaceSanitizationReceipt', version: 1, workspace: root, inspected: candidates.length, removed, trackedSourceUntouched: true };
  return Object.freeze({ ...body, digest: digest(body) });
}


function git(cwd, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += String(data); });
    child.stderr.on('data', data => { stderr += String(data); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolvePromise({ stdout, stderr }) : reject(Error('Isolated workspace Git inventory failed: ' + (stderr || 'exit ' + code))));
  });
}
