import {bindJvmModuleSelectors} from '@thewrkr/worlds-worker/jvm/jvm-module-selectors';
import fs from 'node:fs/promises';
import path from 'node:path';
import {MODULE_GUEST_ENV, moduleGuestPlan, moduleTierWorldEvidence, sealModuleTierReceipt, validateModuleGuestAudit} from '@thewrkr/worlds-contracts/module-tier';

/**
 * The language-neutral part of running a module tier inside a process world:
 * the guest plan the world hands its guest, the environment and files the
 * run adds, and the receipt sealed from the audit the guest left behind.
 * The language's installer is compiled into the program (build-time
 * adapters) or loaded by the run (`runtimeGuest`: files, env and launcher
 * arguments of a java agent or a .NET startup hook).
 *
 * The same tier attaches to a CLI's process world and to an HTTP service
 * session; only how the run is launched differs.
 */

/** After the image is materialized: checks a compiled-in installer by its label and loads a runtime guest, and returns the prepared run. */
export async function prepareModuleTierGuest(tier, {imageConfig, backend, cacheDirectory, allowNetwork, signal, source, runtime, options}) {
  if (tier.build && imageConfig?.Labels?.[tier.adapter.label] !== tier.adapter.buildDigest(tier.build.cuts)) throw new Error('The materialized program was not built with the admitted module cuts');
  const runtimeGuest = typeof tier.adapter.runtimeGuest === 'function' ? await tier.adapter.runtimeGuest({backend, cacheDirectory, allowNetwork, signal, imageConfig, guestPlan: tier.guestPlan, bindings: tier.discovered.bindings ?? {}}) : null;
  const compiler = await bindJvmModuleSelectors(tier, {source, runtime, options, signal});
  return prepareModuleTierRun({inventory: tier.discovered.inventory, admission: tier.admitted.module, language: tier.discovered.language, runtimeGuest, compiler});
}

/** The evidence of one run's module tier and the receipt set binding it to its peers' receipts. */
export function moduleTierRunEvidence(tier, prepared, collected, peerReceipts = {}) {
  return Object.freeze({
    moduleTier: {kind: 'WorldsModuleTierEvidence', version: 1, inventory: tier.discovered.inventory, plan: tier.admitted.module.plan, receipt: collected.receipt, guestAudit: collected.guestAudit},
    moduleTierSet: moduleTierWorldEvidence({admission: tier.admitted, moduleReceipt: collected.receipt, peerReceipts}),
    ...(prepared.runtimeGuest ? {moduleGuest: prepared.runtimeGuest} : {}),
    ...(prepared.compilerBinding ? {moduleCompilerBinding: prepared.compilerBinding} : {}),
  });
}

/** Writes the world files a run's guest reads into `directory` (copied to /worlds-world). */
export async function writeModuleTierFiles(prepared, directory) {
  for (const file of prepared.files) {
    const target = path.join(directory, file.name);
    if (file.path) await fs.copyFile(file.path, target); else await fs.writeFile(target, file.content);
    await fs.chmod(target, file.executable ? 0o755 : 0o644);
  }
}

const SHELLS = /^(?:sh|bash|dash|ash)$/u, SHELL_WORDS = /^[A-Za-z0-9_./:=@%+,-]+(?: +[A-Za-z0-9_./:=@%+,-]+)*$/u;
/**
 * A service command with its launcher's program replaced by the world's
 * launcher (`{program, path}` from the runtime guest), or null when the
 * command does not start that program: an argv (after an image entrypoint
 * that execs it) whose executable is the program, or a shell's `-c` text of
 * plain words whose first command word is.
 * Anything else (quoting, pipes, variables) is left as the image has it.
 */
export function moduleTierLaunch(command, launcher) {
  if (!launcher || !Array.isArray(command) || !command.length) return null;
  const isProgram = word => path.posix.basename(word) === launcher.program;
  // An image entrypoint (docker-php-entrypoint) execs the command after it, so the command may follow one.
  for (let index = 0; index < command.length; index += 1) {
    if (isProgram(command[index])) return [...command.slice(0, index), launcher.path, ...command.slice(index + 1)];
    if (SHELLS.test(path.posix.basename(command[index]))) return index + 3 === command.length ? launchThroughShell(command, index, isProgram, launcher) : null;
  }
  return null;
}
function launchThroughShell(command, index, isProgram, launcher) {
  const [shell, flag, text] = command.slice(index);
  if (!['-c', '-lc'].includes(flag) || !SHELL_WORDS.test(text.trim())) return null;
  // Leading variable assignments (PHP_CLI_SERVER_WORKERS=4 php -S ...) and exec stay in front of the program.
  const words = text.trim().split(/ +/u);
  let first = 0;
  while (first < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[first])) first += 1;
  if (words[first] === 'exec') first += 1;
  if (first >= words.length || !isProgram(words[first])) return null;
  return [...command.slice(0, index), shell, flag, [...words.slice(0, first), launcher.path, ...words.slice(first + 1)].join(' ')];
}

/**
 * The environment a long-running service takes the guest through. A service
 * keeps its own launcher, so a java agent's launcher options reach the JVM
 * through JAVA_TOOL_OPTIONS, which every JVM reads at startup.
 */
export function moduleTierServiceEnvironment(prepared) {
  if (!prepared.arguments.length) return {...prepared.env};
  if (prepared.language !== 'jvm' || prepared.arguments.some(item => /\s/u.test(item))) throw new Error(`A ${prepared.language} service cannot take its module guest's launcher arguments`);
  return {...prepared.env, JAVA_TOOL_OPTIONS: prepared.arguments.join(' ')};
}
export function prepareModuleTierRun({inventory, admission, language, runtimeGuest = null, compiler = null}) {
  const original = moduleGuestPlan(admission, inventory);
  const guestPlan = compiler ? {...original, compilerFactsDigest: compiler.facts.digest, cuts: original.cuts.map(cut=>({...cut, compilerSelectors: compiler.selectors.get(cut.candidateId)}))} : original;
  for (const name of Object.keys(runtimeGuest?.env ?? {})) if (Object.hasOwn(MODULE_GUEST_ENV, name)) throw new Error(`Module guest env ${name} is the world's own`);
  return Object.freeze({
    inventory, admission, language, guestPlan, compilerBinding: compiler?.binding ?? null,
    env: Object.freeze({...MODULE_GUEST_ENV, ...(runtimeGuest?.env ?? {})}),
    files: Object.freeze([{name: 'module-plan.json', content: JSON.stringify(guestPlan)}, ...(runtimeGuest?.files ?? [])]),
    arguments: Object.freeze([...(runtimeGuest?.arguments ?? [])]),
    runtimeGuest: runtimeGuest ? Object.freeze({kind: runtimeGuest.kind, digest: runtimeGuest.digest}) : null,
    launcher: runtimeGuest?.launcher ? Object.freeze({...runtimeGuest.launcher}) : null,
  });
}

/**
 * Seals the module receipt of one run from the guest's audit. A run that left
 * no audit never loaded the guest: every cut is refused, so none counts as
 * installed and the proof is refused downstream.
 */
export function collectModuleTierRun(prepared, auditBytes) {
  const {admission, inventory, guestPlan, language} = prepared;
  let guestAudit;
  if (auditBytes === null) {
    guestAudit = {kind: 'WorldsModuleGuestAudit', version: 1, planDigest: guestPlan.planDigest, guest: {language, mechanism: guestPlan.mechanism, runtime: 'not-loaded'}, installed: [],
      refused: guestPlan.cuts.map(cut => ({candidateId: cut.candidateId, reason: 'The module guest never wrote its audit: it did not load into the program.'})), audit: {events: [], unused: [], unexpected: [], pending: []}, escapes: []};
  } else {
    try { guestAudit = validateModuleGuestAudit(JSON.parse(Buffer.from(auditBytes).toString('utf8'))); }
    catch (error) { throw Object.assign(new Error(`The module guest left an invalid audit: ${error.message}`), {code: 'MODULE_GUEST_AUDIT_INVALID'}); }
    if (guestAudit.guest.language !== language || guestAudit.guest.mechanism !== guestPlan.mechanism) throw Object.assign(new Error('The module audit was written by a guest of another language or mechanism'), {code: 'MODULE_GUEST_AUDIT_INVALID'});
  }
  const receipt = sealModuleTierReceipt({admission, inventory, guestAudit});
  return Object.freeze({receipt, guestAudit: structuredClone(guestAudit)});
}
