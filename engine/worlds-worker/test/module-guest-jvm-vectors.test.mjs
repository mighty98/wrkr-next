import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {JVM_MODULE_RUNTIME_SOURCES, JVM_MODULE_AGENT_BUILDER} from '../src/module-tier/jvm.mjs';

/**
 * The JVM guest control runtime against every control-runtime conformance
 * vector. Opt in with WORLDS_MODULE_GUEST_VECTORS=1; it compiles with the
 * local JDK when there is one (javac 11 or later) and in the agent's builder
 * image otherwise.
 */
const enabled = process.env.WORLDS_MODULE_GUEST_VECTORS === '1';
const vectors = fileURLToPath(new URL('../../worlds-contracts/conformance/control-runtime/', import.meta.url));
const runner = fileURLToPath(new URL('./module-guest-jvm/VectorRunner.java', import.meta.url));

function localJdk() {
  try { return /\b(?:1[1-9]|[2-9]\d)\b/u.test(execFileSync('javac', ['-version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})); } catch { return false; }
}

function run(stage, args) {
  const sources = [...JVM_MODULE_RUNTIME_SOURCES.map(url => path.basename(url.pathname)), 'VectorRunner.java'];
  const build = `javac --release 11 -Xlint:all -Werror -d classes ${sources.slice(0, -1).join(' ')} && javac -d classes -cp classes VectorRunner.java`;
  if (localJdk()) {
    execFileSync('sh', ['-c', build], {cwd: stage});
    return execFileSync('java', ['-cp', 'classes', 'worlds.module.VectorRunner', ...args], {cwd: stage, encoding: 'utf8'});
  }
  return execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${stage}:/w`, '-w', '/w', JVM_MODULE_AGENT_BUILDER, 'sh', '-c', `${build} && java -cp classes worlds.module.VectorRunner ${args.map(arg => arg.replace(stage, '/w')).join(' ')}`], {encoding: 'utf8'});
}

function stage() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jvm-vectors-'));
  for (const url of JVM_MODULE_RUNTIME_SOURCES) fs.copyFileSync(url, path.join(directory, path.basename(url.pathname)));
  fs.copyFileSync(runner, path.join(directory, 'VectorRunner.java'));
  fs.cpSync(vectors, path.join(directory, 'vectors'), {recursive: true});
  return directory;
}

test('the JVM guest control runtime passes every control-runtime conformance vector', {skip: !enabled, timeout: 600_000}, () => {
  const directory = stage();
  try {
    const output = run(directory, [path.join(directory, 'vectors')]);
    const names = fs.readdirSync(vectors).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort();
    assert.deepEqual(output.trim().split('\n').filter(line => line.startsWith('PASS ')).map(line => line.slice(5)), names, output);
    assert.match(output, new RegExp(`ALL ${names.length} VECTORS PASS`, 'u'));
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('the JVM guest writes numbers, strings and key order exactly as JSON.stringify does', {skip: !enabled, timeout: 600_000}, () => {
  const directory = stage();
  try {
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const numbers = [0, -0, 1, -1, 0.1, 0.2 + 0.1, 1e21, 1e-7, 123456789012345680000, 5e-324, 1.7976931348623157e308, 2 ** 53, 2 ** -1074 * 3, 1 / 3, 100, 1e6, 0.000001, 4.35, 2 ** 60, 9007199254740993];
    for (let index = 0; index < 400; index += 1) numbers.push((next() - 0.5) * 10 ** Math.floor(next() * 60 - 30), Math.floor(next() * 1e9) / 1000, new Float64Array(new BigUint64Array([BigInt(Math.floor(next() * 2 ** 32)) << 32n | BigInt(Math.floor(next() * 2 ** 32))]).buffer)[0]);
    const values = [...numbers.filter(Number.isFinite), 'héllo 😀', '\u0000\u001f"\\\b\f\n\r\t ', '\ud800x\udc00', {b: 1, a: 2, 10: 3, 2: 4, '01': 5, 4294967295: 6, 4294967294: 7}, [1, 'x', null, true, {z: [], y: {}}]];
    const file = path.join(directory, 'values.json');
    fs.writeFileSync(file, JSON.stringify(values));
    const lines = run(directory, ['--stringify', file]).split('\n').filter(Boolean);
    const canonical = value => JSON.stringify(value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])])) : canonicalValue(value));
    const canonicalValue = value => Array.isArray(value) ? value.map(canonicalValue) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])])) : value;
    assert.equal(lines.length, values.length);
    values.forEach((value, index) => assert.equal(lines[index], `${JSON.stringify(value)}\t${canonical(value)}`, `value ${index}`));
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});
