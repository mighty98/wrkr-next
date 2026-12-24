import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {sealModuleTierReceipt, validateModuleGuestAudit} from '@thewrkr/worlds-contracts/module-tier';
import {dotnetModuleAdapter} from '../src/module-tier/dotnet.mjs';
import {answeringPorts, dotnetCliFixture, dotnetCliTier} from './fixtures/module-world/dotnet-cli-tier.mjs';

/**
 * The .NET installer on the real SDK and runtime images: the adapter's own
 * build stages publish the cli fixture, rewrite its anchored static and
 * instance calls to bridges and add the startup hook, which replaces the
 * registered gateway when the generic host is built. Opt in with
 * WORLDS_MODULE_WORLD_E2E=1 (Docker; pulls the .NET images).
 */
const enabled = process.env.WORLDS_MODULE_WORLD_E2E === '1' && (process.env.WORLDS_MODULE_WORLD_LANGUAGES ?? 'dotnet').split(',').includes('dotnet');
const docker = (args, options = {}) => execFileSync('docker', args, {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...options});
const recorded = new URL('./fixtures/module-world/dotnet-cli.audit.json', import.meta.url);

function build(guestPlan) {
  const stage = fs.mkdtempSync(path.join(os.homedir(), '.pw-dotnet-guest-'));
  fs.cpSync(dotnetCliFixture, stage, {recursive: true});
  const dockerfile = [...dotnetModuleAdapter.buildStages({cuts: guestPlan.cuts, sdkImage: 'mcr.microsoft.com/dotnet/sdk:8.0-alpine', project: 'Billing.Cli.csproj', restore: 'dotnet restore --ignore-failed-sources Billing.Cli.csproj', framework: 'net8.0'}),
    'FROM mcr.microsoft.com/dotnet/aspnet:8.0-alpine', 'WORKDIR /app', 'COPY --from=build /out .', ...dotnetModuleAdapter.runtimeStage(guestPlan.cuts), 'CMD ["dotnet", "billing.dll"]', ''].join('\n');
  fs.writeFileSync(path.join(stage, 'Dockerfile'), dockerfile);
  const tag = `pw-dotnet-module-guest:${process.pid}`;
  try { docker(['build', '-q', '-t', tag, stage]); } finally { fs.rmSync(stage, {recursive: true, force: true}); }
  return tag;
}

function run(tag, guestPlan) {
  const name = `pw-dotnet-module-run-${process.pid}-${Date.now()}`;
  const stage = fs.mkdtempSync(path.join(os.homedir(), '.pw-dotnet-run-'));
  try {
    const env = guestPlan ? ['-e', 'WORLDS_MODULE_PLAN=/worlds-world/module-plan.json', '-e', 'WORLDS_MODULE_AUDIT=/worlds-world/module-audit.json'] : [];
    docker(['create', '--name', name, '--network', 'none', ...env, tag]);
    fs.mkdirSync(path.join(stage, 'worlds-world'));
    if (guestPlan) fs.writeFileSync(path.join(stage, 'worlds-world', 'module-plan.json'), JSON.stringify(guestPlan));
    docker(['cp', path.join(stage, 'worlds-world'), `${name}:/`]);
    let stdout;
    try { stdout = docker(['start', '-a', name]); } catch (error) { stdout = error.stdout; }
    let audit = null;
    try { docker(['cp', `${name}:/worlds-world/module-audit.json`, path.join(stage, 'audit.json')]); audit = JSON.parse(fs.readFileSync(path.join(stage, 'audit.json'), 'utf8')); } catch {}
    return {stdout, audit};
  } finally {
    try { docker(['rm', '-f', name]); } catch {}
    fs.rmSync(stage, {recursive: true, force: true});
  }
}

test('the .NET startup hook and IL rewrite answer every cut from its port, refuse a mismatched mode and pass through without a plan', {skip: !enabled && 'set WORLDS_MODULE_WORLD_E2E=1', timeout: 1_800_000}, () => {
  const answering = dotnetCliTier(answeringPorts);
  const tag = build(answering.guestPlan);
  try {
    const answered = run(tag, answering.guestPlan);
    assert.equal(answered.stdout, 'receipt=ch_1 status=succeeded\ntax=0.09\n');
    const audit = validateModuleGuestAudit(answered.audit);
    if (process.env.WORLDS_UPDATE_GOLDEN === '1') fs.writeFileSync(recorded, `${JSON.stringify(answered.audit, null, 2)}\n`);
    assert.deepEqual(audit.installed.map(item => [item.candidateId, item.sites, item.method]).sort(), [
      [answering.id('AuditLog'), 1, 'call-site-redirect'], [answering.id('IPaymentGateway'), 1, 'di-override'], [answering.id('TaxTable'), 1, 'call-site-redirect']].sort());
    assert.deepEqual(audit.refused, []);
    assert.deepEqual(audit.guest.mechanism, 'startup-hook');
    const receipt = sealModuleTierReceipt({admission: answering.admission, inventory: answering.inventory, guestAudit: audit});
    assert.deepEqual(receipt.cuts.map(cut => [cut.mechanism, cut.installed, cut.calls, cut.unused.length, cut.unexpected.length]), Array(3).fill(['startup-hook', true, 1, 0, 0]));
    assert.deepEqual(audit.audit.events.map(event => [event.controlId, event.operation]), [['gateway', 'ChargeAsync'], ['log', 'Write'], ['tax', 'RateFor']]);

    // A throw outcome fails the call with exactly its message.
    const declining = dotnetCliTier({...answeringPorts, gateway: {mode: 'async', outcomes: [{kind: 'throw', error: 'card declined', ambiguity: 'clear-failure', ticks: 0}]}});
    const declined = run(tag, declining.guestPlan);
    assert.equal(declined.stdout, 'declined=card declined\ntax=0.09\n');
    assert.deepEqual(sealModuleTierReceipt({admission: declining.admission, inventory: declining.inventory, guestAudit: validateModuleGuestAudit(declined.audit)}).cuts.find(cut => cut.candidateId === declining.id('AuditLog')).unused, [{operation: 'Write', remaining: 1}]);

    // A plan whose mode does not match the program's signature is refused, and the real code answers.
    const mismatched = dotnetCliTier({...answeringPorts, gateway: {mode: 'sync', outcomes: [{kind: 'return', value: {id: 'x', status: 'x'}, committed: true, ticks: 0}]}, tax: {mode: 'async', outcomes: [{kind: 'return', value: 1, committed: false, ticks: 0}]}});
    const refused = run(tag, mismatched.guestPlan);
    assert.equal(refused.stdout, 'receipt=real-order-1 status=live\ntax=0.21\n');
    const refusedAudit = validateModuleGuestAudit(refused.audit);
    assert.deepEqual(refusedAudit.refused.map(item => item.candidateId).sort(), [mismatched.id('IPaymentGateway'), mismatched.id('TaxTable')].sort());
    assert.match(refusedAudit.refused.find(item => item.candidateId === mismatched.id('TaxTable')).reason, /sync in the program but async in the plan/u);
    assert.deepEqual(refusedAudit.escapes.map(item => [item.coordinate.exportName, item.attempts]), [['TaxTable', 1]], 'a redirected site of a refused cut reaches the real method and is an escape');
    const refusedReceipt = sealModuleTierReceipt({admission: mismatched.admission, inventory: mismatched.inventory, guestAudit: refusedAudit});
    assert.deepEqual(refusedReceipt.cuts.filter(cut => !cut.installed).map(cut => cut.candidateId).sort(), [mismatched.id('IPaymentGateway'), mismatched.id('TaxTable')].sort());

    // Without the plan the guest installs nothing and every redirected site calls the real method.
    const plain = run(tag, null);
    assert.equal(plain.stdout, 'receipt=real-order-1 status=live\ntax=0.21\n');
    assert.equal(plain.audit, null);
  } finally {
    try { docker(['rmi', '-f', tag]); } catch {}
  }
});
