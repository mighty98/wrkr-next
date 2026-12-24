import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, access } from 'node:fs/promises'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureHelperImage } from '@thewrkr/worlds-worker/container/helper-image'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = await readFile(join(root, 'Dockerfile.helper')), sourceDigest = `sha256:${createHash('sha256').update(source).digest('hex')}`, id = `sha256:${'a'.repeat(64)}`
const info = { Id: id, Config: { Labels: { 'dev.worlds.helper-source': sourceDigest } } }

test('public helper reuses only a matching source identity and valid immutable image ID', async () => {
  let calls = 0
  const backend = { run: async args => { calls++; assert.deepEqual(args.slice(0, 2), ['image', 'inspect']); return JSON.stringify([info]) } }
  assert.equal(await ensureHelperImage(backend), id); assert.equal(calls, 1)
  await assert.rejects(ensureHelperImage({ run: async () => JSON.stringify([{ ...info, Id: 'mutable-tag' }]) }), /identity mismatch/)
  await assert.rejects(ensureHelperImage({ run: async () => JSON.stringify([{ ...info, Config: { Labels: {} } }]) }), /identity mismatch/)
})

test('missing helper builds one isolated public recipe context for concurrent callers then removes it', async () => {
  let available = false, builds = 0, context
  const backend = { run: async args => {
    if (args[0] === 'image') { if (!available) throw new Error('No such image'); return JSON.stringify([info]) }
    assert.equal(args[0], 'build'); builds++; context = args.at(-1)
    assert.deepEqual(await readdir(context), ['Dockerfile']); assert.deepEqual(await readFile(join(context, 'Dockerfile')), source)
    assert.match(source.toString(), /FROM \$\{NODE_IMAGE\}/); assert.match(source.toString(), /node@sha256:[a-f0-9]{64}/)
    assert.ok(args.includes(`dev.worlds.helper-source=${sourceDigest}`)); available = true; return ''
  } }
  assert.deepEqual(await Promise.all([ensureHelperImage(backend), ensureHelperImage(backend), ensureHelperImage(backend)]), [id, id, id]); assert.equal(builds, 1)
  await assert.rejects(access(context), error => error.code === 'ENOENT')
})

test('unavailable daemon does not trigger build; failed builds clean temporary context and allow retry', async () => {
  let calls = 0
  await assert.rejects(ensureHelperImage({ run: async () => { calls++; throw new Error('daemon unavailable') } }), /daemon unavailable/); assert.equal(calls, 1)
  let context, fail = true, built = false
  const backend = { run: async args => {
    if (args[0] === 'image') { if (!built) throw new Error('No such image'); return JSON.stringify([info]) }
    context = args.at(-1); if (fail) throw new Error('build failed'); built = true; return ''
  } }
  await assert.rejects(ensureHelperImage(backend), /build failed/); await assert.rejects(access(context), error => error.code === 'ENOENT')
  fail = false; assert.equal(await ensureHelperImage(backend), id)
})
