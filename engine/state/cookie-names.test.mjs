// Cookie names an app declares (no browser):
//   node --test engine/state/cookie-names.test.mjs
// Mealie keeps its session token in a cookie named by its Nuxt runtime
// config (AUTH_TOKEN:"mealie.access_token", read by useCookie with that
// setting): the stack's string arguments never show the name, and the page
// never decodes the value (it sends it as a header). Found where the app
// declares it; with it planted the page fetches /api/users/self.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { cookieNamesIn } = await import('./explore.js');

test('a cookie name from an auth setting in the inline config, and from a cookie helper\'s literal', () => {
  const html = '<script>window.__NUXT__={};window.__NUXT__.config={public:{apiUrl:"https://x.test/api",AUTH_TOKEN:"mealie.access_token",SUB_PATH:"",i18n:{locale:"en"}},app:{baseURL:"/"}}</script>';
  assert.deepEqual(cookieNamesIn(html, []), ['mealie.access_token']);
  const code = ["const t=useCookie('auth._token.local');const j=Cookies.get(\"jwt\");document.title='x'", 'getCookie(`sid`)'];
  assert.deepEqual(cookieNamesIn('', code).sort(), ['auth._token.local', 'jwt', 'sid']);
  // (A URL, a flag, or a setting not about sessions is no cookie name.)
  assert.deepEqual(cookieNamesIn('{authUrl:"https://id.test/",tokenRefresh:"true",theme:"dark"}', []), []);
});
