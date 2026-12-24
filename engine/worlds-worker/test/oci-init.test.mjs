import test from 'node:test'
import assert from 'node:assert/strict'
import { compileWorkloadPack, verifyPlan, stateCompatibilityDigest } from '@thewrkr/worlds-core/core/workload'
import { canonicalJson } from '@thewrkr/worlds-core/core/kernel'
import { digest } from '@thewrkr/worlds-store/core/persistence'
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci'
const image = 'sha256:' + 'a'.repeat(64)
const pack = () => ({ apiVersion: 'worlds.dev/v1alpha1', kind: 'WorkloadPack', metadata: { name: 'init-fixture' }, revisions: { baseline: 'a', candidate: 'b' }, components: [{ id: 'app', image, provides: ['app'] }], claims: [{ id: 'ready', requiresCapabilities: ['app'] }] })
test('optional init is preserved and bound into immutable launch and checkpoint identities', () => {
  const input = pack(), original = compileWorkloadPack(input)
  assert.equal(Object.hasOwn(original.components[0], 'init'), false)
  input.components[0].init = false; const disabled = compileWorkloadPack(input)
  input.components[0].init = true; const enabled = compileWorkloadPack(input)
  assert.equal(disabled.components[0].init, false); assert.equal(enabled.components[0].init, true)
  assert.notEqual(enabled.digest, disabled.digest)
  assert.notEqual(stateCompatibilityDigest(enabled), stateCompatibilityDigest(disabled))
  assert.equal(verifyPlan(enabled), enabled)
})
test('compiler and externally supplied plans reject nonboolean init values', () => {
  for (const value of ['true', 'false', 1, 0, null, [], {}]) {
    const input = pack(); input.components[0].init = value
    assert.throws(() => compileWorkloadPack(input), /init must be a boolean/)
  }
  const malformed = structuredClone(compileWorkloadPack(pack())); malformed.components[0].init = 'true'; delete malformed.digest; malformed.digest = digest(canonicalJson(malformed))
  assert.throws(() => verifyPlan(malformed), /init must be a boolean/)
})
test('Docker daemon init is opt-in and leaves entrypoint, argv and isolation restrictions intact', async () => {
  const backend = new DockerBackend(); let args
  backend.run = async argv => { args = argv; return 'owned-cell' }
  const component = { ...pack().components[0], entrypoint: ['/usr/bin/env'], command: ['pnpm', 'vite', '--host'] }
  for (const init of [undefined, false, true]) {
    await backend.create('owned-init-world', { ...component, ...(init === undefined ? {} : { init }) }, 'sha256:' + 'b'.repeat(64))
    assert.equal(args.includes('--init'), init === true)
    assert.deepEqual(args.slice(-4), [image, 'pnpm', 'vite', '--host'])
    assert.equal(args[args.indexOf('--entrypoint') + 1], '/usr/bin/env')
    assert.equal(args[args.indexOf('--network') + 1], 'pw-owned-init-world')
    assert.ok(args.includes('--read-only')); assert.equal(args[args.indexOf('--cap-drop') + 1], 'ALL')
    assert.equal(args.includes('--privileged'), false)
  }
})


test('checkpoint migration launch context is runtime-owned and absent context clears inherited image values', async () => {
  for(const field of ['env','secretEnv']){
    const input=pack();input.components[0][field]={WORLDS_CHECKPOINT_MIGRATION_DIGEST:field==='env'?'sha256:'+'b'.repeat(64):'pwsecret:v1:00000000-0000-0000-0000-000000000000'};
    assert.throws(()=>compileWorkloadPack(input),/environment/);
  }
  const backend=new DockerBackend();let args;backend.run=async argv=>{args=argv;return 'cell';};
  await backend.create('world',pack().components[0],image);
  assert(args.includes('WORLDS_CHECKPOINT_MIGRATION_DIGEST='));
  const marker='sha256:'+'b'.repeat(64);
  await backend.create('world',pack().components[0],image,{parentWorldId:'parent',checkpointMigrationDigest:marker});
  assert(args.includes('WORLDS_CHECKPOINT_MIGRATION_DIGEST='+marker));
  await assert.rejects(backend.create('world',pack().components[0],image,{checkpointMigrationDigest:'invalid'}),/migration identity/);
});
