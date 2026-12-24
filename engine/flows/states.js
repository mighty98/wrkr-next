// Page states for flows: a plain URL, or a state the state engine explored
// (engine/state: route x stored login x response variant), opened the way
// the explorer rendered it (render.js openInWorld).
//
// An explored state can also be opened with one endpoint answering an error
// status (withResponse): flows use it for "the server rejected what the
// form sent", with 422 (RFC 9110 15.5.22: the server understood the content
// and cannot process it).
import { readFileSync } from 'node:fs';
import { openInWorld } from '../state/render.js';
import { worldOfState } from '../state/explore.js';

export const REJECTED = 422;
// Run-time budget: attempts to open an explored state until it goes idle.
const OPEN_ATTEMPTS = 3;

export function urlState(url, { prepare = null } = {}) {
  return {
    id: url, url,
    async open(context) {
      if (prepare) await prepare(context);
      const page = await context.newPage();
      // A page whose load event never comes (a request that hangs) is used as it is.
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      return { page };
    },
  };
}

export function exploredStates(reportOrPath) {
  const report = typeof reportOrPath === 'string' ? JSON.parse(readFileSync(reportOrPath, 'utf8')) : reportOrPath;
  const origin = new URL(report.app).origin;
  return report.states.map((s) => {
    const world = worldOfState(report, s);
    const make = (w, suffix = '') => ({
      id: `${s.route} · ${s.auth ? 'signed in' : 'signed out'} · ${s.variant ?? 'base'}${suffix} (state ${s.id})`,
      explored: s.id, route: s.route, auth: !!s.auth, variant: s.variant ?? null,
      url: new URL(origin + s.route).href,
      // A render that did not go idle (a busy machine) is repeated, like the
      // explorer repeats timed-out renders, before it is used.
      async open(context) {
        let r;
        for (let i = 0; i < OPEN_ATTEMPTS; i++) {
          r = await openInWorld(context, origin, s.route, w);
          if (r.idle) break;
          if (i < OPEN_ATTEMPTS - 1) await r.page.close().catch(() => {});
        }
        return { page: r.page, idle: r.idle };
      },
      withResponse: (endpoint, status) => make({ ...w, override: { endpoint, status } }, ` · ${endpoint} answers ${status}`),
    });
    return make(world);
  });
}
