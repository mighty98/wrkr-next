import { createHash, randomUUID } from 'node:crypto';
import { IdentityAuthority } from '@thewrkr/worlds-boundary/core/identity';

const text = (value, name, maximum = 512) => {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) throw new Error(`Invalid ${name}`);
  return value;
};
const object = (value, name) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${name}`);
  return value;
};
const storage = (value, name) => {
  const entries = Object.entries(object(value, name));
  if (entries.length > 64) throw new Error(`${name} has too many entries`);
  for (const [key, item] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(key) || typeof item !== 'string' || Buffer.byteLength(item) > 100_000) throw new Error(`Invalid ${name} entry`);
  }
  return Object.fromEntries(entries);
};

/**
 * the wrkr's synthetic identity authority for a browser world. It deliberately
 * knows nothing about an application's cookies or storage schema; a repository
 * adapter maps this identity to that application's documented local session
 * boundary.
 */
export function issueSyntheticBrowserIdentity({ directory, worldId, target, revision, actor, tenant = 'worlds', roles = [], audience = 'browser' } = {}) {
  text(directory, 'identity directory', 4096); text(worldId, 'world id'); text(target, 'target'); text(revision, 'revision');
  const subject = text(actor, 'actor'); const realm = text(tenant, 'tenant'); text(audience, 'audience');
  if (!Array.isArray(roles) || roles.some(role => typeof role !== 'string' || !role.trim() || role.length > 128)) throw new Error('Invalid identity roles');
  const authority = new IdentityAuthority({ directory, worldId, target, revision });
  authority.registerActor({ actor: subject, tenant: realm, roles });
  const token = authority.issue({ actor: subject, tenant: realm, audience, mode: 'first-party-session' });
  const fingerprint = createHash('sha256').update(JSON.stringify({ issuer: authority.issuer, worldId, target, revision, actor: subject, tenant: realm, audience })).digest('hex');
  return Object.freeze({
    issuer: authority.issuer, worldId, target, revision, actor: subject, tenant: realm, roles: Object.freeze([...roles]), audience, token, fingerprint,
    dispose: async () => authority.stop(),
  });
}

/** Install an adapter-provided local browser session at one exact origin. */
export async function installSyntheticBrowserSession(page, { baseUrl, sessionStorage = {}, localStorage = {} } = {}) {
  if (!page || typeof page.addInitScript !== 'function' || typeof page.goto !== 'function') throw new Error('Browser page bridge is required');
  const origin = new URL(text(baseUrl, 'browser base URL')).origin;
  const session = storage(sessionStorage, 'session storage'), local = storage(localStorage, 'local storage');
  await page.addInitScript(({ expectedOrigin, sessionEntries, localEntries }) => {
    if (window.location.origin !== expectedOrigin && window.location.href !== 'about:blank') throw new Error('Browser session origin changed before installation');
    for (const [key, value] of Object.entries(sessionEntries)) window.sessionStorage.setItem(key, value);
    for (const [key, value] of Object.entries(localEntries)) window.localStorage.setItem(key, value);
  }, { expectedOrigin: origin, sessionEntries: session, localEntries: local });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  return Object.freeze({ origin, sessionKeys: Object.freeze(Object.keys(session).sort()), localKeys: Object.freeze(Object.keys(local).sort()), installationId: `PWLOGIN-${randomUUID()}` });
}

/** Clear and read back exactly the keys the wrkr installed. */
export async function clearBrowserSession(page, { sessionKeys = [], localKeys = [], clearAll = false } = {}) {
  if (!page || !page.context || typeof page.evaluate !== 'function') throw new Error('Browser page bridge is required');
  if (typeof clearAll !== 'boolean' || !Array.isArray(sessionKeys) || !Array.isArray(localKeys) || [...sessionKeys, ...localKeys].some(key => typeof key !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(key))) throw new Error('Invalid browser storage keys');
  await page.context().clearCookies();
  const url = page.url();
  if (!url.startsWith('http://') && !url.startsWith('https://')) return Object.freeze({ cleared: true, opaquePage: true });
  const remaining = await page.evaluate(({ sessionKeys, localKeys, clearAll }) => {
    if (clearAll) { window.sessionStorage.clear(); window.localStorage.clear(); }
    else { for (const key of sessionKeys) window.sessionStorage.removeItem(key); for (const key of localKeys) window.localStorage.removeItem(key); }
    return { session: clearAll ? Array.from({ length: window.sessionStorage.length }, (_, index) => window.sessionStorage.key(index)) : Object.fromEntries(sessionKeys.map(key => [key, window.sessionStorage.getItem(key)])), local: clearAll ? Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index)) : Object.fromEntries(localKeys.map(key => [key, window.localStorage.getItem(key)])), cookie: document.cookie };
  }, { sessionKeys, localKeys, clearAll });
  if (clearAll ? remaining.session.length || remaining.local.length || remaining.cookie !== '' : Object.values(remaining.session).some(value => value !== null) || Object.values(remaining.local).some(value => value !== null) || remaining.cookie !== '') throw new Error('Browser session cleanup could not be independently verified');
  return Object.freeze({ cleared: true, opaquePage: false });
}
