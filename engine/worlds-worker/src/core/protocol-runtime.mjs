import {createHash} from 'node:crypto';
import {cp, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// The runtime image is built from the worlds packages only: packages/worlds and packages/worlds-* (no tests), a
// generated workspace package.json, and images/Dockerfile.provider. Repository bytes never enter it.
const packagesRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const dockerfilePath = join(packagesRoot, 'worlds-worker', 'images', 'Dockerfile.provider');
const RUNTIME_PACKAGE = `${JSON.stringify({name: 'wrkr-worlds-runtime', private: true, type: 'module', workspaces: ['packages/*']}, null, 2)}\n`;
const runtimePackages = async () => (await readdir(packagesRoot, {withFileTypes: true})).filter(entry => entry.isDirectory() && /^worlds(-|$)/u.test(entry.name)).map(entry => entry.name).sort();
const skipped = name => name === 'node_modules' || name === 'test';
const sha = value => `sha256:${createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)).digest('hex')}`;
const image = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const hash = image;
const commands = Object.freeze({
  provider: Object.freeze(['node', 'packages/worlds-boundary/cells/provider-cell.mjs']),
  'grpc-replay': Object.freeze(['node', 'packages/worlds-cells/bin/grpc-replay-cell.mjs']),
  'grpc-recorder': Object.freeze(['node', 'packages/worlds-cells/bin/grpc-recorder-cell.mjs']),
  'opaque-tls-replay': Object.freeze(['node', 'packages/worlds-cells/bin/opaque-tls-replay-cell.mjs']),
  'opaque-tls-recorder': Object.freeze(['node', 'packages/worlds-cells/bin/opaque-tls-recorder-cell.mjs']),
  'network-world': Object.freeze(['node', 'packages/worlds-cells/bin/network-world-cell.mjs']),
  'network-world-route': Object.freeze(['python3', 'packages/worlds-cells/bin/network-world-route.py']),
});
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

async function inventory(directory, prefix = '') {
  const entries = await readdir(directory, {withFileTypes: true});
  const rows = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (skipped(entry.name)) continue;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) rows.push(...await inventory(join(directory, entry.name), name));
    else if (entry.isFile()) rows.push({path: name, digest: sha(await readFile(join(directory, entry.name)))});
    else throw new Error(`Protocol runtime source contains unsupported entry: ${name}`);
  }
  return rows;
}
async function sourceClosure() {
  const files = [{path: 'package.json', digest: sha(RUNTIME_PACKAGE)}, {path: 'Dockerfile', digest: sha(await readFile(dockerfilePath))}];
  for (const name of await runtimePackages()) files.push(...await inventory(join(packagesRoot, name), `packages/${name}`));
  return Object.freeze(files.sort((a, b) => a.path.localeCompare(b.path)));
}
function bodyFor({sourceDigest, dockerfileDigest, image: builtImage}) {
  return {kind: 'WorldsOwnedSimulatorRuntime', version: 2, status: 'materialized', sourceDigest, dockerfileDigest, image: builtImage, commands};
}
/** Materialize the only simulator image accepted by universal composition.
 * The build context is copied solely from the wrkr’s own reviewed sources;
 * repository bytes and developer images never enter it. */
export async function ensureOwnedProtocolRuntime({backend} = {}) {
  if (!backend || typeof backend.run !== 'function') throw new Error('Owned OCI backend required for protocol runtime');
  const closure = await sourceClosure();
  const sourceDigest = sha({kind: 'WorldsProtocolRuntimeSourceClosure', version: 1, files: closure});
  const dockerfileDigest = closure.find(entry => entry.path === 'Dockerfile')?.digest;
  const tag = `worlds-protocol-runtime:${sourceDigest.slice(7, 31)}`;
  const inspect = async () => {
    try { return JSON.parse(await backend.run(['image', 'inspect', tag]))[0]; }
    catch (error) { if (/No such image|not found/i.test(error.message)) return null; throw error; }
  };
  let info = await inspect();
  if (!info) {
    const directory = await mkdtemp(join(tmpdir(), 'worlds-protocol-runtime-'));
    try {
      await writeFile(join(directory, 'package.json'), RUNTIME_PACKAGE);
      for (const name of await runtimePackages()) await cp(join(packagesRoot, name), join(directory, 'packages', name), {recursive: true, filter: source => !skipped(basename(source))});
      await cp(dockerfilePath, join(directory, 'Dockerfile'));
      try { await backend.run(['build', '--label', `dev.worlds.protocol-runtime-source=${sourceDigest}`, '--label', `dev.worlds.protocol-runtime-dockerfile=${dockerfileDigest}`, '-t', tag, directory], {timeout: 600000}); }
      catch (error) {
        // Another worker may have won the final content-addressed tag write.
        // Reuse only after inspecting its exact worker provenance; any other
        // collision remains a hard failure rather than a silent substitution.
        info = await inspect();
        if (!info) throw error;
      }
      info ??= await inspect();
    } finally { await rm(directory, {recursive: true, force: true}); }
  }
  if (!image(info?.Id) || info?.Config?.Labels?.['dev.worlds.protocol-runtime-source'] !== sourceDigest || info?.Config?.Labels?.['dev.worlds.protocol-runtime-dockerfile'] !== dockerfileDigest) throw new Error('Owned protocol runtime image provenance mismatch');
  const body = bodyFor({sourceDigest, dockerfileDigest, image: info.Id});
  return Object.freeze({...body, digest: sha(body)});
}
export function verifyOwnedProtocolRuntime(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.kind !== 'WorldsOwnedSimulatorRuntime' || value.version !== 2 || value.status !== 'materialized' || !hash(value.sourceDigest) || !hash(value.dockerfileDigest) || !image(value.image) || !value.commands || typeof value.commands !== 'object' || JSON.stringify(Object.keys(value.commands).sort()) !== JSON.stringify(Object.keys(commands).sort()) || !Object.entries(commands).every(([cell, command]) => same(value.commands[cell], command)) || !hash(value.digest)) throw new Error('Invalid owned protocol runtime receipt');
  const {digest, ...body} = value;
  if (sha(body) !== digest) throw new Error('Owned protocol runtime receipt digest mismatch');
  return Object.freeze({...body, digest});
}
export function ownedProtocolRuntimeCommand(runtime, cell) {
  const verified = verifyOwnedProtocolRuntime(runtime);
  if (!Object.hasOwn(commands, cell)) throw new Error('Unknown owned protocol cell');
  return [...verified.commands[cell]];
}
