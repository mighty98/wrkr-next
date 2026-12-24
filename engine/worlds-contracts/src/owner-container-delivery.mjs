import {assuranceDigest} from './assurance-json.mjs';

/** Inputs the owner approved for a committed Dockerfile image. This describes
 * delivery at the container boundary, never a source-read boundary. */
export function admitOwnerContainerDelivery(value) {
  const plain = item => item !== null && typeof item === 'object' && !Array.isArray(item);
  const bounded = (items, max) => Array.isArray(items) && items.length <= max && items.every(item => typeof item === 'string' && item.length <= 4096 && !item.includes('\0'));
  const relative = name => typeof name === 'string' && name.length > 0 && name.length <= 1024 && !name.startsWith('/') && !name.includes('\\') && !name.split('/').some(part => !part || part === '.' || part === '..');
  if (!plain(value) || Object.keys(value).sort().join() !== 'argv,entry,environment,files,kind,stdin,version'
    || value.kind !== 'OwnerContainerDelivery' || value.version !== 1 || !plain(value.entry)
    || value.entry.mode !== 'image-default' && value.entry.mode !== 'explicit'
    || value.entry.mode === 'image-default' && Object.keys(value.entry).sort().join() !== 'mode'
    || value.entry.mode === 'explicit' && (Object.keys(value.entry).sort().join() !== 'command,mode' || !bounded(value.entry.command, 32) || !value.entry.command.length || !value.entry.command[0])
    || !bounded(value.argv, 64) || !plain(value.environment) || Object.keys(value.environment).length > 32
    || Object.entries(value.environment).some(([name, content]) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name) || /^(?:LD_|DYLD_|WORLDS_|HOME$)/u.test(name) || typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > 4096)
    || value.stdin !== null && (typeof value.stdin !== 'string' || Buffer.byteLength(value.stdin) > 65536)
    || !Array.isArray(value.files) || value.files.length > 32
    || value.files.some(file => !plain(file) || Object.keys(file).sort().join() !== 'content,path' || !relative(file.path) || file.path === 'worlds-world' || file.path.startsWith('worlds-world/') || typeof file.content !== 'string' || Buffer.byteLength(file.content) > 65536)
    || new Set(value.files.map(file => file.path)).size !== value.files.length
    || value.files.some(file => value.files.some(other => other !== file && other.path.startsWith(`${file.path}/`)))
    || Buffer.byteLength(JSON.stringify(value)) > 256 * 1024)
    throw new Error('Owner container delivery is invalid or exceeds its bounded review contract.');
  return Object.freeze(structuredClone(value));
}

/** Derive the exact command the worker must pass to Docker from inspected image
 * configuration and the reviewed entry. Appended args need an ENTRYPOINT; for
 * a CMD-only image the owner supplies an explicit command to avoid ambiguity. */
export function ownerContainerInvocation(deliveryValue, imageConfig) {
  const delivery = admitOwnerContainerDelivery(deliveryValue);
  const array = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0 && !item.includes('\0'));
  const entrypoint = imageConfig?.Entrypoint ?? [], command = imageConfig?.Cmd ?? [];
  if (!array(entrypoint) || !array(command)) throw new Error('Image entry configuration is invalid.');
  if (delivery.entry.mode === 'explicit') return Object.freeze([...delivery.entry.command, ...delivery.argv]);
  if (delivery.argv.length && !entrypoint.length) throw Object.assign(
    new Error('CMD-only images need an explicit reviewed command when adding arguments.'),
    {code: 'OWNER_DELIVERY_EXPLICIT_ENTRY_REQUIRED'},
  );
  const result = [...entrypoint, ...(delivery.argv.length ? delivery.argv : command)];
  if (!result.length) throw new Error('The image has no entry command; review one explicitly.');
  return Object.freeze(result);
}

export function ownerDeliveryExpectedDigests(delivery, invocation) {
  const admitted = admitOwnerContainerDelivery(delivery);
  return Object.freeze({caseDigest: assuranceDigest(admitted), invocationDigest: assuranceDigest(invocation),
    environment: Object.fromEntries(Object.entries(admitted.environment).map(([name, value]) => [name, assuranceDigest(value)])),
    files: admitted.files.map(file => ({path:file.path,digest:assuranceDigest(file.content)})).sort((a,b)=>a.path.localeCompare(b.path)),
    stdinDigest: admitted.stdin === null ? null : assuranceDigest(admitted.stdin)});
}
