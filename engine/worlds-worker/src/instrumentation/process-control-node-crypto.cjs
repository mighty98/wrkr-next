'use strict';
/*
 * the wrkr process control guest for a Node whose OpenSSL predates 3 (a
 * module preloaded through NODE_OPTIONS=--require).
 *
 * Such a Node cannot load the OpenSSL RAND provider guest, and its OpenSSL
 * DRBG mixes its own address, thread identity and time into every nonce, so
 * seeding getrandom under it never makes crypto deterministic. This guest
 * replaces the JavaScript crypto entry points that hand randomness to the
 * program (randomBytes, pseudoRandomBytes, randomFill, randomFillSync,
 * randomUUID, randomInt, getRandomValues and webcrypto.getRandomValues) with
 * implementations that read the world's seeded stream through the random
 * device, which the preloaded guest answers. Math.random is seeded by the V8
 * seed flag, as on every Node.
 *
 * What it cannot reach stays inside OpenSSL: key generation, Diffie-Hellman,
 * signature and encryption padding, and TLS draw from the unseeded DRBG.
 * The host refuses a random cut whose discovered operations need them.
 *
 * It installs itself only in a world with a random cut, and records itself
 * by opening the state path with the suffix ".runtime-guest", which only the
 * preloaded guest answers.
 */
(() => {
  const state = process.env.WORLDS_PROCESS_STATE, seed = process.env.WORLDS_RANDOM_SEED;
  if (!state || !/^[0-9]{1,10}$/u.test(seed ?? '')) return;
  const fs = require('fs'), builtins = require('module');
  let crypto;
  try { crypto = require('crypto'); } catch { return; }
  const DEVICE_BYTES = 256 * 1024;
  let pool = Buffer.alloc(0), at = 0;
  /** The next `length` bytes of the world stream, as this process reads them. */
  function take(length) {
    const out = Buffer.allocUnsafe(length);
    for (let filled = 0; filled < length;) {
      if (at >= pool.length) refill();
      const count = Math.min(length - filled, pool.length - at);
      pool.copy(out, filled, at, at + count);
      filled += count; at += count;
    }
    return out;
  }
  function refill() {
    const fd = fs.openSync('/dev/urandom', 'r'), chunk = Buffer.allocUnsafe(DEVICE_BYTES);
    let got = 0;
    try { for (let read; got < chunk.length && (read = fs.readSync(fd, chunk, got, chunk.length - got, null)) > 0;) got += read; }
    finally { fs.closeSync(fd); }
    if (!got) throw new Error('The world random device returned no bytes');
    pool = chunk.subarray(0, got); at = 0;
  }
  const typeError = (code, message) => Object.assign(new TypeError(message), {code});
  const rangeError = (code, message) => Object.assign(new RangeError(message), {code});
  const MAX_SIZE = 2 ** 31 - 1;
  function size(value, name) {
    if (typeof value !== 'number') throw typeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type number. Received ${typeof value}`);
    if (!Number.isInteger(value) || value < 0 || value > MAX_SIZE) throw rangeError('ERR_OUT_OF_RANGE', `The value of "${name}" is out of range. It must be >= 0 && <= ${MAX_SIZE}. Received ${value}`);
    return value;
  }
  function callback(value) {
    if (value !== undefined && typeof value !== 'function') throw typeError('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function');
    return value;
  }
  function view(buffer) {
    if (ArrayBuffer.isView(buffer)) return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (buffer instanceof ArrayBuffer || (typeof SharedArrayBuffer === 'function' && buffer instanceof SharedArrayBuffer)) return new Uint8Array(buffer);
    throw typeError('ERR_INVALID_ARG_TYPE', 'The "buf" argument must be an instance of ArrayBuffer or ArrayBufferView');
  }
  function fill(buffer, offset = 0, length) {
    const bytes = view(buffer), elements = ArrayBuffer.isView(buffer) && buffer.BYTES_PER_ELEMENT ? buffer.BYTES_PER_ELEMENT : 1;
    const start = size(offset, 'offset') * elements;
    if (start > bytes.length) throw rangeError('ERR_OUT_OF_RANGE', 'The value of "offset" is out of range');
    const count = length === undefined ? bytes.length - start : size(length, 'size') * elements;
    if (start + count > bytes.length) throw rangeError('ERR_OUT_OF_RANGE', 'The value of "size + offset" is out of range');
    bytes.set(take(count), start);
    return buffer;
  }
  function randomBytes(length, done) {
    size(length, 'size'); callback(done);
    const bytes = take(length);
    if (!done) return bytes;
    process.nextTick(done, null, bytes);
  }
  function randomFillSync(buffer, offset, length) { return fill(buffer, offset, length); }
  function randomFill(buffer, ...rest) {
    const done = rest.pop();
    if (typeof done !== 'function') throw typeError('ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function');
    fill(buffer, ...rest);
    process.nextTick(done, null, buffer);
  }
  function randomUUID(options) {
    if (options !== undefined && (options === null || typeof options !== 'object')) throw typeError('ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object');
    const bytes = take(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  // Node's algorithm: 48-bit draws, rejecting those above the largest multiple of the range.
  const RAND_MAX = 0xffffffffffff;
  function randomInt(min, max, done) {
    if (typeof max === 'undefined' || typeof max === 'function') { done = max; max = min; min = 0; }
    callback(done);
    if (!Number.isSafeInteger(min)) throw typeError('ERR_INVALID_ARG_TYPE', 'The "min" argument must be a safe integer');
    if (!Number.isSafeInteger(max)) throw typeError('ERR_INVALID_ARG_TYPE', 'The "max" argument must be a safe integer');
    if (max <= min) throw rangeError('ERR_OUT_OF_RANGE', `The value of "max" is out of range. It must be greater than the value of "min" (${min}). Received ${max}`);
    const range = max - min;
    if (range > RAND_MAX) throw rangeError('ERR_OUT_OF_RANGE', `The value of "max - min" is out of range. It must be <= ${RAND_MAX}. Received ${range}`);
    const limit = RAND_MAX - (RAND_MAX % range);
    let value;
    do value = take(6).readUIntBE(0, 6); while (value >= limit);
    value = min + (value % range);
    if (!done) return value;
    process.nextTick(done, null, value);
  }
  const INTEGER_ARRAYS = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array'];
  function getRandomValues(array) {
    const type = ArrayBuffer.isView(array) && !(array instanceof DataView) ? Object.prototype.toString.call(array).slice(8, -1) : null;
    if (!INTEGER_ARRAYS.includes(type)) throw Object.assign(new TypeError('The data argument must be an integer-type TypedArray'), {name: 'TypeMismatchError', code: 17});
    if (array.byteLength > 65536) throw Object.assign(new RangeError(`The ArrayBufferView's byte length (${array.byteLength}) exceeds the number of bytes of entropy available via this API (65536)`), {name: 'QuotaExceededError', code: 22});
    return fill(array);
  }
  const replace = (target, name, value) => {
    if (!target || typeof target[name] !== 'function') return;
    Object.defineProperty(target, name, {value, writable: true, configurable: true, enumerable: Object.getOwnPropertyDescriptor(target, name)?.enumerable ?? false});
  };
  replace(crypto, 'randomBytes', randomBytes);
  replace(crypto, 'pseudoRandomBytes', randomBytes);
  replace(crypto, 'prng', randomBytes);
  replace(crypto, 'rng', randomBytes);
  replace(crypto, 'randomFill', randomFill);
  replace(crypto, 'randomFillSync', randomFillSync);
  replace(crypto, 'randomUUID', randomUUID);
  replace(crypto, 'randomInt', randomInt);
  replace(crypto, 'getRandomValues', getRandomValues);
  replace(crypto.webcrypto, 'getRandomValues', getRandomValues);
  if (globalThis.crypto && globalThis.crypto !== crypto.webcrypto) replace(globalThis.crypto, 'getRandomValues', getRandomValues);
  if (typeof builtins.syncBuiltinESMExports === 'function') builtins.syncBuiltinESMExports();
  try { fs.closeSync(fs.openSync(`${state}.runtime-guest`, 'r')); } catch {}
})();
