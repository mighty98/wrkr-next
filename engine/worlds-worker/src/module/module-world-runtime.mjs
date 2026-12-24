import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {moduleWorldReceipt, validateControlAudit, validateModuleGuestReport, validateModuleObservation} from '@thewrkr/worlds-contracts/module-world';
import {containerFile, WORLD_ROOT} from '@thewrkr/worlds-worker/process/process-world-runtime';

/**
 * Runs one admitted module world: installs each cut at its proven import
 * binding through the language's guest, enters the function, and observes
 * the guest's report. The world runs twice; reports that differ mean
 * something outside the cuts reached the result, and the world is refused.
 *
 * The guest reaches the process through the language's own entry hook
 * (sitecustomize, RUBYOPT, auto_prepend_file), so the same installation also
 * holds under a test runner or an application server.
 */
export const MODULE_GUEST_ROOT = `${WORLD_ROOT}/module`;
const WORLD_FILE = `${WORLD_ROOT}/module-world.json`;
const AUDIT_FILE = `${WORLD_ROOT}/module-audit.json`;
const GUESTS = new URL('../module-guests/', import.meta.url);

/** How each language's guest is copied in, reaches the process, and enters a function. */
export const MODULE_GUESTS = Object.freeze({
  python: Object.freeze({
    files: ['worlds_controls.py', 'worlds_module_guest.py', 'worlds_module_runner.py', 'sitecustomize.py'],
    environment: imageEnv => ({PYTHONPATH: [MODULE_GUEST_ROOT, imageEnv.PYTHONPATH].filter(Boolean).join(':'), PYTHONDONTWRITEBYTECODE: '1'}),
    invocation: ({workdir, entryPath, symbol}) => ['python3', `${MODULE_GUEST_ROOT}/worlds_module_runner.py`, workdir, entryPath, symbol],
  }),
  ruby: Object.freeze({
    files: ['worlds_controls.rb', 'worlds_module_guest.rb', 'worlds_module_runner.rb'],
    environment: imageEnv => ({RUBYOPT: [`-r${MODULE_GUEST_ROOT}/worlds_module_guest.rb`, imageEnv.RUBYOPT].filter(Boolean).join(' ')}),
    invocation: ({workdir, entryPath, symbol}) => ['ruby', `${MODULE_GUEST_ROOT}/worlds_module_runner.rb`, workdir, entryPath, symbol],
  }),
  // An ini file in an extra scan directory (the leading ':' keeps the image's own) prepends the guest to every PHP process.
  php: Object.freeze({
    files: ['WorldsControls.php', 'worlds_module_guest.php', 'worlds_module_runner.php', 'ini/worlds.ini'],
    environment: imageEnv => ({PHP_INI_SCAN_DIR: `${imageEnv.PHP_INI_SCAN_DIR ?? ''}:${MODULE_GUEST_ROOT}/ini`}),
    invocation: ({workdir, entryPath, symbol}) => ['php', `${MODULE_GUEST_ROOT}/worlds_module_runner.php`, workdir, entryPath, symbol],
  }),
});

/** The installer's description of the world for the guest: one entry per cut, at the importer's absolute path. */
export function moduleWorldConfiguration({admission, inventory, bindings, workdir}) {
  const candidates = new Map(inventory.candidates.map(candidate => [candidate.id, candidate]));
  const cuts = admission.plan.cuts.map(cut => {
    const candidate = candidates.get(cut.candidateId), binding = bindings[cut.candidateId];
    if (!candidate || !binding) throw new Error(`Module cut ${cut.candidateId} has no discovered binding`);
    if (admission.mechanisms[cut.candidateId] !== 'module-loader') throw new Error(`Module cut ${cut.candidateId} needs the module-loader mechanism`);
    return {...binding, candidateId: cut.candidateId, importerPath: path.posix.join(workdir, candidate.coordinate.importer), specifier: candidate.coordinate.specifier, exportName: candidate.coordinate.exportName,
      controlId: cut.controlId, operations: [...candidate.operations]};
  });
  return {kind: 'WorldsModuleWorldInstallation', version: 1, auditPath: AUDIT_FILE, arguments: admission.plan.inputs.arguments, controls: admission.plan.controls, cuts};
}

/** Observe: the guest's report becomes the observation, the audit and the receipt. */
export function observeModuleWorld({admission, inventory, report}) {
  let parsed;
  try { parsed = JSON.parse(Buffer.isBuffer(report) ? report.toString('utf8') : report); }
  catch { throw Object.assign(new Error('The module world guest wrote an unreadable report'), {code: 'MODULE_WORLD_GUEST_REPORT_INVALID'}); }
  if (!parsed || parsed.kind !== 'WorldsModuleGuestAudit' || parsed.version !== 1) throw Object.assign(new Error('The module world guest wrote no report'), {code: 'MODULE_WORLD_GUEST_REPORT_INVALID'});
  const guest = validateModuleGuestReport({guest: parsed.guest, loads: parsed.loads, installed: parsed.installed, escapes: parsed.escapes, ...(parsed.providers === undefined ? {} : {providers: parsed.providers})});
  const audit = validateControlAudit(parsed.control);
  if (parsed.result === null) throw Object.assign(new Error('The module world ended before the function returned'), {code: 'MODULE_WORLD_NO_RESULT'});
  const observation = validateModuleObservation(parsed.result);
  const receipt = moduleWorldReceipt(admission, inventory, audit, guest);
  return Object.freeze({observation, observationDigest: assuranceDigest(observation), audit, guest, receipt});
}

/** Runs the world `runs` times and returns what every run agreed on. */
export async function runModuleWorld(options) {
  const {runs = 2} = options;
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 3) throw new Error('Module world runs must be 1 to 3');
  const results = [];
  for (let index = 0; index < runs; index += 1) results.push(await runOnce(options));
  const digests = new Set(results.map(result => assuranceDigest({observation: result.observation, audit: result.audit, guest: result.guest})));
  if (digests.size !== 1) throw Object.assign(new Error('The module world is not deterministic: two identical runs observed different calls or results. Something outside the admitted cuts reached the result.'), {code: 'MODULE_WORLD_NONDETERMINISTIC'});
  return Object.freeze({...results[0], runs});
}

async function runOnce({backend, image, imageConfig, language, inventory, admission, bindings, workdir, timeoutMs, memoryMiB, cpus, createLease, cacheDirectory, signal, verifyEntry = null}) {
  const guest = MODULE_GUESTS[language];
  if (!guest) throw new Error(`No module world guest for ${language}`);
  const imageEnv = Object.fromEntries((imageConfig?.Env ?? []).map(item => [item.slice(0, item.indexOf('=')), item.slice(item.indexOf('=') + 1)]));
  const environment = {HOME: `${WORLD_ROOT}/home`, ...guest.environment(imageEnv), WORLDS_MODULE_WORLD: WORLD_FILE};
  const argv = guest.invocation({workdir, entryPath: inventory.entry.path, symbol: inventory.entry.symbol});
  const name = `pw-assurance-module-world-${randomUUID()}`;
  const stage = await fs.mkdtemp(path.join(cacheDirectory, 'module-world-'));
  let lease;
  try {
    const world = path.join(stage, 'world');
    await fs.mkdir(path.join(world, 'module'), {recursive: true});
    await fs.mkdir(path.join(world, 'home'), {recursive: true});
    for (const directory of [world, path.join(world, 'home')]) await fs.chmod(directory, 0o777);
    for (const file of guest.files) {
      const target = path.join(world, 'module', file);
      await fs.mkdir(path.dirname(target), {recursive: true});
      await fs.chmod(path.dirname(target), 0o755);
      await fs.copyFile(new URL(`${language}/${file}`, GUESTS), target);
      await fs.chmod(target, 0o644);
    }
    await fs.writeFile(path.join(world, 'module-world.json'), JSON.stringify(moduleWorldConfiguration({admission, inventory, bindings, workdir})), {mode: 0o644});
    lease = await createLease(name);
    await backend.run(['create', ...lease.createArguments, '--name', name, '--network', 'none', ...Object.entries(environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', `${memoryMiB}m`, '--memory-swap', `${memoryMiB}m`, '--cpus', String(cpus), '--pids-limit', '256',
      '--workdir', workdir, '--entrypoint', argv[0], image, ...argv.slice(1)], {signal});
    if (verifyEntry) {
      // The cuts were proven on the pinned bytes; the image must run exactly those.
      const entry = await containerFile(backend, name, verifyEntry.path, signal);
      if (`sha256:${createHash('sha256').update(entry).digest('hex')}` !== verifyEntry.digest) throw Object.assign(new Error('Materialized entry differs from pinned source'), {code: 'MODULE_WORLD_ENTRY_CHANGED'});
    }
    await backend.run(['cp', `${world}/.`, `${name}:${WORLD_ROOT}`], {signal});
    const deadline = Date.now() + timeoutMs;
    await backend.run(['start', name], {signal});
    await backend.run(['wait', name], {signal, timeout: Math.max(1, deadline - Date.now())});
    const state = JSON.parse(await backend.run(['inspect', '--format', '{{json .State}}', name], {signal}));
    if (state.Running || state.OOMKilled || state.Error || !Number.isSafeInteger(state.ExitCode)) throw new Error(`Module world did not finish cleanly: ${state.OOMKilled ? 'memory limit exceeded' : state.Error || 'invalid terminal state'}`);
    let report;
    try { report = await containerFile(backend, name, AUDIT_FILE, signal); }
    catch {
      const logs = await backend.run(['logs', name], {signal, includeStderr: true, maxBuffer: 1024 * 1024}).catch(() => '');
      throw Object.assign(new Error(`The module world guest did not report (exit ${state.ExitCode}): ${String(logs).slice(-4096)}`), {code: 'MODULE_WORLD_GUEST_SILENT'});
    }
    return {...observeModuleWorld({admission, inventory, report}), exitCode: state.ExitCode};
  } finally {
    try { if (lease) await lease.close(); else await backend.run(['rm', '-f', name]).catch(() => {}); }
    finally { await fs.rm(stage, {recursive: true, force: true}); }
  }
}
