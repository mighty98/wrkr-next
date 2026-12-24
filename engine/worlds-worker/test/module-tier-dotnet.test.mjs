import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {validateModuleAdapterManifest} from '@thewrkr/worlds-contracts/module-adapter';
import {sealModuleTierReceipt, validateModuleGuestAudit} from '@thewrkr/worlds-contracts/module-tier';
import {DOTNET_MODULE_TIER_LABEL, dotnetModuleAdapter, dotnetModuleGuestProject} from '../src/module-tier/dotnet.mjs';
import {moduleTierAdapterFor, moduleTierBuildAdapter} from '../src/module-tier/adapters.mjs';
import {collectModuleTierRun, prepareModuleTierRun} from '@thewrkr/worlds-worker/module/module-tier-runtime';
import {answeringPorts, dotnetCliTier} from './fixtures/module-world/dotnet-cli-tier.mjs';

const recorded = JSON.parse(fs.readFileSync(new URL('./fixtures/module-world/dotnet-cli.audit.json', import.meta.url), 'utf8'));
const build = cuts => dotnetModuleAdapter.buildStages({cuts, sdkImage: 'mcr.microsoft.com/dotnet/sdk:8.0-alpine', project: 'Billing.Cli.csproj', restore: 'dotnet restore --ignore-failed-sources Billing.Cli.csproj', framework: 'net8.0'});

test('the .NET module adapter declares the startup-hook mechanism and installs at build time', () => {
  const manifest = validateModuleAdapterManifest(dotnetModuleAdapter.manifest);
  assert.equal(manifest.mechanism, 'startup-hook');
  assert.deepEqual(manifest.operationModes, ['async', 'sync']);
  assert.deepEqual(manifest.entryHooks, ['dotnet-startup-hooks']);
  assert.equal(moduleTierAdapterFor('dotnet'), dotnetModuleAdapter);
  assert.equal(moduleTierBuildAdapter('dotnet'), dotnetModuleAdapter);
});

test('the build stages publish the program, build the guest without packages, rewrite /out and add the hook', () => {
  const {guestPlan} = dotnetCliTier(answeringPorts);
  const stages = build(guestPlan.cuts);
  assert.equal(stages[0], 'FROM mcr.microsoft.com/dotnet/sdk:8.0-alpine AS build');
  assert.ok(stages.includes('RUN dotnet restore --ignore-failed-sources Billing.Cli.csproj && dotnet publish --no-restore -c Release -o /out Billing.Cli.csproj'));
  assert.match(stages.at(-1), /Worlds\.ModuleGuest\.dll rewrite \/tmp\/pw-dotnet-module-guest\/cuts\.json \/out && cp /u);
  const project = dotnetModuleGuestProject('net8.0').find(file => file.name.endsWith('.csproj')).content;
  assert.doesNotMatch(project, /PackageReference/u, 'the guest uses only the SDK and its shared frameworks');
  const runtime = dotnetModuleAdapter.runtimeStage(guestPlan.cuts);
  assert.deepEqual(runtime[0], 'ENV DOTNET_STARTUP_HOOKS=/app/Worlds.ModuleGuest.dll');
  assert.equal(runtime[1], `LABEL ${DOTNET_MODULE_TIER_LABEL}="${dotnetModuleAdapter.buildDigest(guestPlan.cuts)}"`);
  const other = dotnetCliTier({...answeringPorts, tax: {mode: 'sync', outcomes: [{kind: 'return', value: 1, committed: false, ticks: 0}]}}).guestPlan.cuts;
  assert.equal(dotnetModuleAdapter.buildDigest(other), dotnetModuleAdapter.buildDigest(guestPlan.cuts), 'answers are not built in; only the cuts are');
  assert.notEqual(dotnetModuleAdapter.buildDigest(guestPlan.cuts.slice(1)), dotnetModuleAdapter.buildDigest(guestPlan.cuts));
  assert.throws(() => dotnetModuleAdapter.buildStages({cuts: [], sdkImage: 'mcr.microsoft.com/dotnet/sdk:8.0-alpine', project: 'a.csproj', restore: 'dotnet restore a.csproj'}), /at least one cut/u);
});

test('an audit the .NET guest wrote validates and seals the module receipt (recorded from the Docker guest test)', () => {
  const world = dotnetCliTier(answeringPorts);
  const audit = validateModuleGuestAudit(recorded);
  assert.equal(audit.planDigest, world.admission.planDigest, 'the recording is of this exact plan');
  assert.deepEqual(audit.guest.language, 'dotnet');
  const receipt = sealModuleTierReceipt({admission: world.admission, inventory: world.inventory, guestAudit: audit});
  assert.deepEqual(receipt.cuts.map(cut => [cut.mechanism, cut.installed, cut.calls]), Array(3).fill(['startup-hook', true, 1]));
  const prepared = prepareModuleTierRun({inventory: world.inventory, admission: world.admission, language: 'dotnet'});
  assert.equal(collectModuleTierRun(prepared, Buffer.from(JSON.stringify(recorded))).receipt.digest, receipt.digest);
});
