// Server data the client consumes when it navigates. A server-rendered app
// that hydrates (SvelteKit, Next Pages Router, Nuxt) draws every page with
// code shipped to the browser, and on a client-side navigation it fetches
// the page's server data from a channel of its own instead of the HTML. A
// guarded page (signed in only) redirects a cold load to its sign-in page,
// but reached by client navigation its data is one more response to mock:
// answered with synthesized data, including the session object the app's
// code reads, it draws signed in, with no real sign-in and no backend.
//
// The world of a signed-in render on such an app carries
//   serverData: { channel, keys, boot }
// and render.js boots the app at `boot` (a page that renders), navigates
// client-side to the route, and answers the channel from the world:
//   sveltekit   <route>/__data.json: one node per layout and the page (as many
//               as the request's x-sveltekit-invalidated flags), each node's
//               data handed to the app through the probe (probe.js); a
//               redirect the server would answer is answered with data
//   next-pages  /_next/data/<build>/<route>.json: a JSON payload like any other
//   nuxt        <route>/_payload.json: devalue, handed over like SvelteKit's nodes
// Next App Router (RSC) is not here: its server components' markup is never
// shipped (SERVER-APPS.md).
//
// SvelteKit copies node data into the page's data object with a spread, so
// the page's own reads of top-level fields can't be recorded; nested values
// keep their recorders. The top-level fields are learned from the app's own
// client code instead: every `.data.<field>` it reads (`keys`), seeded into
// each node, and the engine learns what is read inside them.
import { collectChunks } from '../static/extract-routes.mjs';

/** The app's server-data channel and the top-level data fields its client code reads, or null. */
export async function serverDataOf(appUrl) {
  const got = await collectChunks(appUrl, { max: 400 }).catch(() => null);
  if (!got) return null;
  const { html, code } = got;
  const channel = /__sveltekit_\w+|data-sveltekit-/.test(html) ? 'sveltekit'
    : /id="__NEXT_DATA__"/.test(html) ? 'next-pages'
      : /window\.__NUXT__|id="__NUXT_DATA__"/.test(html) ? 'nuxt' : null;
  if (!channel) return null;
  const keys = new Set();
  for (const c of code.values()) {
    if (!c) continue;
    for (const m of c.matchAll(/\.data(?:\(\))?\.([A-Za-z_$][\w$]*)/g)) keys.add(m[1]);
    // (Svelte 5 reads a prop through a getter: `a=prop(c,"data",7)`, then `a().profile`.)
    for (const g of c.matchAll(/([\w$]+)=[\w$]+\([\w$]+,"data",\d+\)/g)) {
      for (const m of c.matchAll(new RegExp(`(?<![\\w$.])${g[1].replace(/\$/g, '\\$')}\\(\\)\\.([A-Za-z_$][\\w$]*)`, 'g'))) keys.add(m[1]);
    }
  }
  // (Signed out, a world is mocked too, with the session fields a server answers null when no
  // one is signed in null: SvelteKit's from its root layout; Nuxt's none, read no further.)
  return { channel, keys: [...keys].sort(), ...(channel === 'sveltekit' && { signedOut: await svelteKitSignedOut(appUrl) }), ...(channel === 'nuxt' && { signedOut: [] }) };
}

// Signed out, the world's data is the engine's too, but a session is no one's:
// the root layout's fields the real server answers null when nothing signs
// in (`user: null`) are null in a signed-out world (in every node: the app
// merges them into one data object), all else mocked. One GET of the root
// layout's data, the request a cold load already makes; null when it can't
// be read (signed-out passes are then not mocked).
export async function svelteKitSignedOut(appUrl) {
  try {
    const u = new URL(appUrl);
    const res = await fetch(`${u.origin}/__data.json?x-sveltekit-invalidated=1`, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const node = (await res.json())?.nodes?.[0];
    if (node?.type !== 'data' || !Array.isArray(node.data)) return null;
    const [root] = node.data;
    const nulls = root && typeof root === 'object' ? Object.keys(root).filter((k) => node.data[root[k]] === null) : [];
    return nulls;
  } catch { return null; }
}

/** Which kind of server-data request this is on the channel: 'sveltekit', 'json', 'devalue' or null. */
export function channelRequest(url, channel) {
  const { pathname } = new URL(url);
  if (channel === 'sveltekit' && pathname.endsWith('/__data.json')) return 'sveltekit';
  if (channel === 'next-pages' && pathname.includes('/_next/data/')) return 'json';
  if (channel === 'nuxt' && pathname.endsWith('/_payload.json')) return 'devalue';
  return null;
}

/** The ids of a SvelteKit __data.json request's nodes: its layouts by depth, then the page (the request's own endpoint). */
export function svelteKitNodes(url, endpoint) {
  const u = new URL(url);
  const n = Math.max(1, (u.searchParams.get('x-sveltekit-invalidated') ?? '').length);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? endpoint : `SVELTEKIT ${u.host} #layout${i}`));
}

/** Where a client navigation to `route` starts: the app's start page, or (to reach the start page itself) a page that doesn't exist, which still boots the app. */
export const bootFor = (route, start) => (route === start ? `${start.replace(/[^/]*$/, '')}__wrkr-boot` : start);

/** Navigate the booted app to `href` with its own router. */
export function clientNavigate(page, channel, href) {
  return page.evaluate(([channel, href]) => {
    if (channel === 'sveltekit') {
      // (SvelteKit routes clicks on links inside its root element.)
      const a = document.createElement('a');
      a.href = href;
      (document.body.firstElementChild ?? document.body).appendChild(a);
      a.click();
      a.remove();
    } else if (channel === 'next-pages') window.next?.router?.push(href);
    // (Vue Router reads a string as a path: the route's path, not origin + path, which went to
    // /https://movies.nuxt.space/genre/18/movie.)
    else if (channel === 'nuxt') { const u = new URL(href, location.href); document.querySelector('#__nuxt')?.__vue_app__?.config.globalProperties.$router?.push(u.pathname + u.search + u.hash); }
  }, [channel, href]).catch(() => {});
}
