import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {RUST_MODULE_GUEST_DIRECTORY, RUST_MODULE_GUEST_IMAGE} from '../src/module-tier/rust.mjs';

/**
 * The Rust guest control runtime against every control-runtime conformance
 * vector. Opt in with WORLDS_MODULE_GUEST_VECTORS=1. It builds the
 * vector runner with the local cargo when there is one, otherwise (or with
 * WORLDS_MODULE_GUEST_DOCKER=1) in the guest's compiler image under Docker.
 */
const enabled = process.env.WORLDS_MODULE_GUEST_VECTORS === '1';
const vectors = fileURLToPath(new URL('../../worlds-contracts/conformance/control-runtime/', import.meta.url));
const localCargo = process.env.WORLDS_MODULE_GUEST_DOCKER !== '1' && spawnSync('cargo', ['--version']).status === 0;

/** Copies the guest and the vectors into a fresh compiler container (no bind mounts) and runs the vector runner there. */
function inDocker(guest) {
  const name = `pw-rust-guest-vectors-${process.pid}-${Date.now()}`;
  execFileSync('docker', ['create', '--name', name, '-w', '/guest', '-e', 'CARGO_TARGET_DIR=/tmp/target', RUST_MODULE_GUEST_IMAGE, 'cargo', 'run', '--quiet', '--offline', '--example', 'vectors', '--', '/vectors']);
  try {
    execFileSync('docker', ['cp', `${guest}/.`, `${name}:/guest`]);
    execFileSync('docker', ['cp', `${vectors}.`, `${name}:/vectors`]);
    return execFileSync('docker', ['start', '-a', name], {encoding: 'utf8'});
  } finally {
    spawnSync('docker', ['rm', '-f', name]);
  }
}

test('the Rust guest control runtime passes every control-runtime conformance vector', {skip: !enabled, timeout: 1_200_000}, () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rust-guest-vectors-'));
  try {
    fs.cpSync(RUST_MODULE_GUEST_DIRECTORY, path.join(work, 'guest'), {recursive: true});
    const output = localCargo
      ? execFileSync('cargo', ['run', '--quiet', '--offline', '--example', 'vectors', '--', vectors], {cwd: path.join(work, 'guest'), encoding: 'utf8', env: {...process.env, CARGO_TARGET_DIR: path.join(work, 'target')}})
      : inDocker(path.join(work, 'guest'));
    const count = fs.readdirSync(vectors).filter(name => name.endsWith('.json')).length;
    assert.match(output, new RegExp(`^${count} of ${count} vectors passed$`, 'mu'), output);
  } finally {
    fs.rmSync(work, {recursive: true, force: true});
  }
});
