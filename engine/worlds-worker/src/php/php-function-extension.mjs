import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const sources = ['config.m4', 'worlds_observer.c'];
const sourceRoot = new URL('../instrumentation/php-function-observer/', import.meta.url);
const built = new Map();

/** Compile only inside the immutable application image. Images without phpize,
 * a C compiler, or a compatible noninteractive build keep inclusion-only
 * observation. The guest is never fetched from a network or repository. */
export async function buildPhpFunctionExtension({backend, image, signal}) {
  if (built.has(image)) return built.get(image);
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'pw-php-extension-'));
  const name = `pw-php-extension-${randomUUID()}`;
  let createStarted = false;
  try {
    await fs.chmod(stage, 0o777);
    for (const file of sources) await fs.writeFile(path.join(stage, file), await fs.readFile(new URL(file, sourceRoot)), {mode: 0o666});
    createStarted = true;
    await backend.run(['create', '--name', name, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '1024m', '--memory-swap', '1024m', '--cpus', '1', '--pids-limit', '256', '--entrypoint', 'sh', image, '-c', 'cd /tmp/worlds-extension && phpize && ./configure --enable-worlds_observer && make -j1'], {signal});
    await backend.run(['cp', `${stage}/.`, `${name}:/tmp/worlds-extension`], {signal});
    await backend.run(['start', '--attach', name], {signal, timeout: 120000, maxBuffer: 2 * 1024 * 1024});
    const output = path.join(stage, 'worlds_observer.so');
    await backend.run(['cp', `${name}:/tmp/worlds-extension/modules/worlds_observer.so`, output], {signal});
    const bytes = await fs.readFile(output);
    if (bytes.length < 4096 || bytes.length > 4 * 1024 * 1024 || !bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return null;
    if (built.size >= 4) built.delete(built.keys().next().value);
    built.set(image, bytes);
    return bytes;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  } finally {
    let cleanupError;
    if (createStarted) try { await backend.run(['rm', '-f', name]); }
    catch (error) { if (!/No such container/u.test(String(error?.message))) cleanupError = Object.assign(new Error('PHP observer build container cleanup could not be confirmed', {cause: error}), {code: 'CLEANUP_UNCONFIRMED'}); }
    try { await fs.rm(stage, {recursive: true, force: true}); }
    catch (error) { cleanupError ??= Object.assign(new Error('PHP observer build staging cleanup could not be confirmed', {cause: error}), {code: 'CLEANUP_UNCONFIRMED'}); }
    if (cleanupError) { built.delete(image); throw cleanupError; }
  }
}
