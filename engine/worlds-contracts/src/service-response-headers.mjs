/** Reviewed HTTP metadata only: representation, caching, redirect, authentication challenge and
 * cross-origin (CORS) headers. Response credentials (Set-Cookie) and arbitrary application headers are
 * never evidence. A challenge names the scheme a client must use; it carries no credential. */
export const serviceResponseHeaderNames = Object.freeze([
  'access-control-allow-credentials', 'access-control-allow-headers', 'access-control-allow-methods', 'access-control-allow-origin',
  'access-control-expose-headers', 'access-control-max-age', 'allow', 'cache-control', 'content-encoding', 'content-language',
  'content-length', 'content-type', 'location', 'vary', 'www-authenticate',
]);
const allowed = new Set(serviceResponseHeaderNames);
const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
function name(value) {
  if (typeof value !== 'string' || !allowed.has(value.toLowerCase())) throw new Error('Response header is not approved metadata');
  return value.toLowerCase();
}
function valueText(value) {
  if (typeof value !== 'string' || value.length > 512 || /[\r\n\0]/.test(value)) throw new Error('Response header value exceeds the review contract');
  return value;
}
function mediaType(value) {
  const parts = valueText(value).trim().split(';');
  const pair = parts.shift().trim().split('/');
  if (pair.length !== 2 || pair.some(part => !token.test(part)) || value.includes(',') || parts.some(part => !/^\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+\s*=\s*(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+|"[^"\r\n\0,]*")\s*$/.test(part))) throw new Error('Content-Type requires one valid media type');
  return pair.join('/').toLowerCase();
}
export function validateResponseHeaderNames(value = []) {
  if (!Array.isArray(value) || value.length > serviceResponseHeaderNames.length) throw new Error('Response header capture must be a bounded reviewed list');
  const names = value.map(name);
  if (new Set(names).size !== names.length) throw new Error('Response header names must be unique');
  return names.sort();
}
export function validateResponseHeaderExpectations(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Response header expectations must be an object');
  const entries = Object.entries(value);
  validateResponseHeaderNames(entries.map(([key]) => key));
  return Object.fromEntries(entries.map(([key, expected]) => {
    const normalized = name(key);
    if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length !== 2 || !Object.hasOwn(expected, 'value') || !Object.hasOwn(expected, 'match') || !['exact', 'media-type'].includes(expected.match)) throw new Error('Invalid response header expectation');
    valueText(expected.value);
    if (expected.match === 'media-type' && normalized !== 'content-type') throw new Error('Media type matching is only supported for Content-Type');
    if (normalized === 'content-type') mediaType(expected.value);
    if (expected.match === 'media-type' && expected.value.includes(';')) throw new Error('Media type expectations must omit parameters; use exact matching for parameter claims');
    return [normalized, {value: expected.value, match: expected.match}];
  }).sort(([left], [right]) => left.localeCompare(right)));
}
function observed(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Observed response headers must be an object');
  const entries = Object.entries(value);
  validateResponseHeaderNames(entries.map(([key]) => key));
  return Object.fromEntries(entries.map(([key, value]) => {
    const normalized = name(key);
    if (value !== null) valueText(value);
    return [normalized, value];
  }));
}
export function captureResponseHeaders(headers, requested) {
  return observed(Object.fromEntries(validateResponseHeaderNames(requested).map(key => [key, headers.get(key)])));
}
export function matchesResponseHeaders(actual, expected) {
  const expectations = validateResponseHeaderExpectations(expected);
  const values = actual === undefined ? {} : observed(actual);
  return Object.entries(expectations).every(([key, expectation]) => Object.hasOwn(values, key) && values[key] !== null && (expectation.match === 'media-type' ? matchesMediaType(values[key], expectation.value) : values[key] === expectation.value));
}

function matchesMediaType(actual, expected) {
  try { return mediaType(actual) === mediaType(expected); }
  catch { return false; }
}
