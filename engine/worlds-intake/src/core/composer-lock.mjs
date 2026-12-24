import {createHash} from 'node:crypto';

/**
 * The Composer lock of one manifest. Composer pins an install to the lock's
 * packages and records in `content-hash` which manifest the lock was made
 * for (Composer\Package\Locker::getContentHash): the md5 of PHP's
 * json_encode of the manifest's resolution-relevant keys, sorted. A lock whose
 * hash is not its manifest's was made for another manifest and pins nothing.
 */
const RELEVANT = ['name', 'version', 'require', 'require-dev', 'conflict', 'replace', 'provide', 'minimum-stability', 'prefer-stable', 'repositories', 'extra'];

export function composerContentHash(manifest) {
  const relevant = {};
  for (const key of RELEVANT) if (Object.hasOwn(manifest, key)) relevant[key] = manifest[key];
  if (manifest.config && typeof manifest.config === 'object' && Object.hasOwn(manifest.config, 'platform')) relevant.config = {platform: manifest.config.platform};
  const sorted = Object.fromEntries(Object.keys(relevant).sort().map(key => [key, relevant[key]]));
  return createHash('md5').update(phpJsonEncode(sorted)).digest('hex');
}

/** The validated lock of a manifest: its pinned packages, or the reason it pins nothing. */
export function composerLock(manifestText, lockText) {
  let manifest, lock;
  try { manifest = JSON.parse(manifestText); } catch { return {locked: false, reason: 'composer.json is not valid JSON'}; }
  if (lockText === undefined || lockText === null) return {locked: false, reason: 'no composer.lock is committed beside composer.json'};
  try { lock = JSON.parse(lockText); } catch { return {locked: false, reason: 'composer.lock is not valid JSON'}; }
  if (!lock || typeof lock['content-hash'] !== 'string' || !Array.isArray(lock.packages)) return {locked: false, reason: 'composer.lock has no content hash or package list'};
  if (lock['content-hash'] !== composerContentHash(manifest)) return {locked: false, reason: 'composer.lock was made for another composer.json (its content hash differs)'};
  const packages = lock.packages.map(item => ({name: String(item?.name), version: String(item?.version)}));
  if (lock.packages.some(item => typeof item?.name !== 'string' || typeof item?.version !== 'string' || !item.dist && !item.source)) return {locked: false, reason: 'a package in composer.lock has no pinned version or source'};
  return {locked: true, packages};
}

/** PHP json_encode($value, 0) of a value PHP decoded as associative arrays. */
export function phpJsonEncode(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(value);
  if (typeof value === 'string') return phpString(value);
  if (Array.isArray(value)) return `[${value.map(phpJsonEncode).join(',')}]`;
  const keys = Object.keys(value);
  // A decoded JSON object is a PHP array: an empty one, or one keyed 0..n-1, encodes as a list.
  if (!keys.length || keys.every((key, index) => key === String(index))) return `[${keys.map(key => phpJsonEncode(value[key])).join(',')}]`;
  return `{${keys.map(key => `${phpString(key)}:${phpJsonEncode(value[key])}`).join(',')}}`;
}
function phpString(text) {
  let out = '"';
  for (const char of text) {
    const code = char.codePointAt(0);
    if (char === '"') out += '\\"';
    else if (char === '\\') out += '\\\\';
    else if (char === '/') out += '\\/';
    else if (char === '\b') out += '\\b';
    else if (char === '\f') out += '\\f';
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (code < 0x20 || code > 0x7e) for (let index = 0; index < char.length; index += 1) out += `\\u${char.charCodeAt(index).toString(16).padStart(4, '0')}`;
    else out += char;
  }
  return `${out}"`;
}
