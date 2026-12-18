// `wrkr login`: sign in to the wrkr Cloud with a device code (like `gh auth login`): the browser
// opens the Cloud's /device page with the code filled in, you approve and pick the org, and this
// terminal gets a token, kept in the OS keychain (cli/credentials.js). `wrkr logout` forgets it.
//   POST {api}/v1/device/code  {client}        -> {device_code, user_code, verification_uri, verification_uri_complete?, interval, expires_in}
//   POST {api}/v1/device/token {device_code}   -> {access_token, org?, user?} | {error: authorization_pending|slow_down|expired_token|access_denied}
import { spawn } from 'node:child_process';
import { saveCredentials, clearCredentials, readCredentials, DEFAULT_API } from './credentials.js';

export class LoginError extends Error {}

async function post(fetchImpl, url, body) {
  let res;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
  } catch (e) { throw new LoginError(`The wrkr Cloud (${new URL(url).origin}) could not be reached: ${e.message ?? e}`); }
  let data = null;
  try { data = await res.json(); } catch { /* below */ }
  return { status: res.status, ok: res.ok, data: data ?? {} };
}

export function openBrowser(url) {
  const [bin, args] = process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { const p = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true }); p.on('error', () => {}); p.unref(); return true; } catch { return false; }
}

/**
 * The device flow. onCode({user_code, url}) is called once the code is known (the CLI prints it,
 * the local ui shows it). Resolves with { org, user, api } once approved.
 */
export async function deviceLogin({ api = process.env.WRKR_API_URL || DEFAULT_API, env = process.env, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), onCode = () => {}, open = openBrowser } = {}) {
  api = api.replace(/\/+$/, '');
  const start = await post(fetchImpl, `${api}/v1/device/code`, { client: 'wrkr-cli' });
  if (!start.ok || !start.data.device_code) { const why = start.data.error?.message ?? start.data.detail ?? start.data.title ?? (typeof start.data.error === 'string' ? start.data.error : ''); throw new LoginError(`The wrkr Cloud did not start a sign-in (${start.status}${why ? `: ${why}` : ''}).`); }
  const { device_code, user_code, verification_uri, verification_uri_complete } = start.data;
  let interval = Math.max(1, Number(start.data.interval ?? 5)) * 1000;
  const deadline = now() + Math.max(30, Number(start.data.expires_in ?? 600)) * 1000;
  const url = verification_uri_complete ?? verification_uri;
  const opened = url ? open(url) : false;
  onCode({ user_code, url, verification_uri, opened });
  for (;;) {
    if (now() > deadline) throw new LoginError('The sign-in code expired before it was approved. Run `wrkr login` again.');
    await sleep(interval);
    const r = await post(fetchImpl, `${api}/v1/device/token`, { device_code });
    if (r.ok && r.data.access_token) {
      const rec = saveCredentials({ api, token: r.data.access_token, org: r.data.org ?? null, user: r.data.user ?? null }, env);
      return { api, org: rec.org, user: rec.user, store: rec.store };
    }
    // RFC 8628 puts the code in `error` (a string); the wrkr Cloud's problem+json puts it in
    // `error.code` and `code`.
    const err = typeof r.data.error === 'string' ? r.data.error : r.data.error?.code ?? r.data.code;
    const why = r.data.error?.message ?? r.data.detail ?? r.data.title ?? '';
    if (err === 'authorization_pending') continue;
    if (err === 'slow_down') { interval += 5000; continue; }
    if (err === 'access_denied') throw new LoginError('The sign-in was turned down in the browser.');
    if (err === 'expired_token') throw new LoginError('The sign-in code expired before it was approved. Run `wrkr login` again.');
    throw new LoginError(`The wrkr Cloud answered the sign-in with ${r.status}${err ? ` (${err}${why ? `: ${why}` : ''})` : why ? ` (${why})` : ''}.`);
  }
}

export function logout(env = process.env) { return clearCredentials(env); }

export function whoami(env = process.env) {
  const c = readCredentials(env);
  if (env.WRKR_API_KEY) return { via: 'key', text: 'Using the org key in WRKR_API_KEY.' };
  if (!c) return { via: null, text: 'Not logged in to the wrkr Cloud (`wrkr login`).' };
  if (!c.token) return { via: null, text: `Logged in to ${c.api} once, but the token is gone from the ${c.store}. Run \`wrkr login\` again.` };
  return { via: 'login', org: c.org, text: `Logged in to ${c.api}${c.org?.name ? ` as org ${c.org.name}` : ''}${c.user?.email ? ` (${c.user.email})` : ''}; token in the ${c.store === 'file' ? 'credentials file' : c.store}.` };
}
