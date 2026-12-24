/** Worker image aliases accepted by launch ownership; no caller registry names. */
export function isOwnedImageTag(value) {
  return typeof value === 'string' && (
    /^worlds-(?:source|sanitized|launch):[a-f0-9]{12,64}(?:-[a-f0-9]{16})?$/.test(value) ||
    /^worlds-sanitized:[a-f0-9]{40}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
  );
}
export function sanitizedImageTag(sourceDigest, uniqueId) {
  if (!/^sha256:[a-f0-9]{64}$/.test(sourceDigest ?? '')) throw new Error('Invalid sanitizer source digest');
  const tag = `worlds-sanitized:${sourceDigest.slice(7, 47)}-${uniqueId}`;
  if (!isOwnedImageTag(tag)) throw new Error('Invalid sanitizer image identity');
  return tag;
}
