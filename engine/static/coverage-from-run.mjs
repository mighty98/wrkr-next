// Turn an exploration run's states.json into a route-coverage report.
//
// GODMODE-PLAN Phase 1c wiring: joins the dynamic engine's output (which routes
// it REACHED) to the static denominator (which routes EXIST) and prints
// "reached X of Y; here are the Z we missed": the miss-nothing number, per app,
// from the URL alone.
//
// Reached = each kept state's `at` (where the page ended up after client
// redirects, per engine/state) that rendered cleanly (see brokenReason). Routes
// only visited, or reached only as crashed or blank states, are not counted. Split
// by `auth` so signed-in and signed-out coverage are separate.
//
// Usage: node engine/static/coverage-from-run.mjs <states.json> [appUrl] [--routes FILE]

import { extractRoutes } from './extract-routes.mjs';
import { coverageReport, normalizePath, plantedForms, routeToMatcher } from './coverage.mjs';
import { readFileSync } from 'node:fs';

// A state counts as reaching its route only if the route actually rendered:
// the page threw nothing, shows text, and isn't an error or not-found screen.
// A crashed or blank render proves nothing about the route's UI, and counting
// it (or counting routes merely visited) is how coverage overstated reach.
// (And a page whose content failed: Vikunja's "Loading failed, please try
// again", "Server error occurred", and "Project response is missing an id",
// what it shows when the data it got isn't one.)
const ERROR_SCREEN = /something went wrong|could not find (?:this|that|the) |an? (client |unexpected )?error (has )?occurred|server error occurred|page not found|(?<![$.,\d])\b404\b(?![.,]\d)|internal (server )?error|method not allowed|loading failed|failed to load|response is missing an? \w+/i;
// (A 404 that names a kind of thing, Shlink's "Regular 404 redirect" column, is a label, not a
// status: one a lowercase word follows, other than error, page or not. Case-sensitive, so apart.)
const LABEL_404 = /\b404(?=\s+(?!error\b|page\b|not\b)[a-z])/g;
// A short page that says "not found" ("Not found!" under the app's links) is
// the app's not-found screen; a long page that mentions it is a page.
const NOT_FOUND = /\bnot found\b/i;
const SHORT_PAGE = 200;
const DENIED = /\bno (?:app )?access\b|\baccess denied\b|\b(?:is|are)n[’']?t allowed\b|\bnot allowed to\b|\bpermission denied\b|\bforbidden\b|\bnot authori[sz]ed\b|\bunauthori[sz]ed\b|\b(?:do|does)n[’']?t have (?:the )?(?:permission|access|rights)\b|\binsufficient (?:permissions?|privileges|rights)\b/i;
const ERROR_PAGE = 600;
// What a value of the wrong kind prints (engine/state/infer.js GARBAGE): a
// date that isn't one, an object turned to text, a number that isn't one. A
// page showing it isn't the page a user sees (refine's Order Received
// screen with "Order Date: Invalid Date"): degraded, not counted, like a
// crash. (Not "undefined" or "null": a page can say those as words.)
const GARBAGE_SHOWN = /Invalid Date|\[object Object\]|(?<![\w.])NaN(?![\w.])/;
// An error the app shows over a page (a toast, an alert), anywhere on it: the
// page rendered with an error, not cleanly (Vikunja's "Task response is
// missing an id" toast at the end of a long page, slot 101). Only wording an
// app's own error machinery prints, not words a page's data may say ("an
// error occurred in shipping", "failed to load" in a task's notes).
const ERROR_SHOWN = /\b\w+ response is missing an? \w+|\berror (?:loading|fetching|getting) \w+|\b(?:could not|couldn't|unable to|failed to) (?:load|fetch|get) (?:the|your) \w+|\b[\w$.()]+ is not a function\b|cannot read propert(?:y|ies) of (?:undefined|null)|something went wrong|server error occurred|internal server error/i;
// (The engine judges a render by it too: a typing candidate whose page shows
// one is as wrong as one that throws, engine/state/infer.js decide.)
export const shownError = (text) => String(text ?? '').replace(/\s+/g, ' ').match(ERROR_SHOWN)?.[0] ?? null;
const REFUSAL_ROUTE = /[/#](?:access[-_]?denied|forbidden|unauthori[sz]ed|no[-_]?access|not[-_]?allowed|permission[-_]?denied|403)(?:[/?#]|$)/i;
const ALERT_ERROR =/\b(?:errors?|failed|failure|fails?|refus\w*|denied|forbidden|unauthori[sz]ed|invalid|unable|cannot|can't|could ?n[o']t|went wrong|expired|not allowed|not found)\b/i;
const JUNK = new Set(['undefined', 'null', 'NaN', '[object Object]', 'Invalid Date']);
const junkSegment = (at) => { try { return decodeURIComponent(at ?? '').split(/[/#@?=&]/).find((s) => JUNK.has(s)) ?? null; } catch { return null; } };
export function brokenReason(st) {
  // (A loading or partial snapshot (the session renderer keeps them as states
  // of their own, explore keep) is the page on its way, not the page: what it
  // settles into is judged. Vikunja's /share/:share/auth was counted by its
  // "Authenticating…" snapshot, settled it shows "Server error occurred"; its
  // /user/settings/webhooks by a snapshot taken before "e.map is not a
  // function" was shown, gate-full-20261117-123045.)
  if (st.phase && st.phase !== 'settled') return `a ${st.phase} snapshot, not the settled page`;
  if (st.errors?.length) return `page threw: ${String(st.errors[0]).slice(0, 80)}`;
  const shown = screenOf(st).match(GARBAGE_SHOWN);
  if (shown) return `shows ${shown[0]} (a value of the wrong kind)`;
  // (A value the engine didn't know, printed as JSON: "{}". The render counts the ones it printed,
  // engine/state/probe.js; a page's own "{}", an empty JSON field, isn't counted.)
  if (st.printedUnknown) return `shows {} (a value the engine didn't know, printed ${st.printedUnknown}×)`;
  // (An address built from a value that isn't one, /profile/@undefined: a junk URL, whatever its
  // screen shows. A user is never sent there by data the app really has.)
  const junk = junkSegment(st.at);
  if (junk) return `junk URL ${st.at} (built from ${junk})`;
  // (A page's server data answering an error, engine/state/serverdata.js, draws the framework's error page.)
  if (st.data?.status >= 400 && /__data\.json|_payload\.json|\/_next\/data\/|^SVELTEKIT /.test(st.endpoint ?? '')) return `its server data answered ${st.data.status}`;
  const text = screenOf(st);
  if (text.length < 20) return 'blank';
  // (Its whole text a loading message, "Loading Portainer...": the app never got past its start.
  // An answer that hung Portainer there was taken as landing and lent to every Docker page.)
  if (text.length < 80 && /^(?:loading|please wait|initiali[sz]ing|starting)\b[^.!?…]{0,30}(?:\.{1,3}|…)?$/i.test(text)) return 'still loading';
  // (An error screen is short, or says so first: a long page's data, a
  // $404.64 order or a review that mentions an error, is the page's.)
  if (ERROR_SCREEN.test((text.length < ERROR_PAGE ? text : text.slice(0, 160)).replace(LABEL_404, ''))) return 'error or not-found screen';
  if (complete(st) && text.length < SHORT_PAGE && NOT_FOUND.test(text)) return 'not-found screen';
  const shownError = text.match(ERROR_SHOWN);
  if (shownError) return `rendered with an error ("${shownError[0]}")`;
  // (A short page that turns its user away is the app's refusal, not the route's UI: Directus's
  // "No App Access. This user isn't allowed to use the admin app.")
  // A route whose own address names the refusal (react-admin's /access-denied) shows it as its UI.
  const denied = text.length < SHORT_PAGE && !REFUSAL_ROUTE.test(st.at ?? '') && text.match(DENIED);
  if (denied) return `access refused ("${denied[0]}")`;
  // (An error the page announces in an alert or live region, render.js
  // alerts: there, words of failure are the app's own message, not its data.
  // Vikunja's /auth/openid/:provider: "State does not match, refusing to
  // continue!" in a role=alert box; a "Saved!" or "3 results" one is not.)
  const alert = (st.alerts ?? []).find((a) => ALERT_ERROR.test(a) || ERROR_SHOWN.test(a));
  if (alert) return `announces an error ("${alert.slice(0, 80)}")`;
  return null;
}

// A state's text: the whole page (`screen`, render.js) when the run has it,
// else its first 160 characters (`text`). Only a whole text is known to be
// complete: an older run's is when it is shorter than the snippet.
const COMPLETE_TEXT = 150;
const screenOf = (st) => (st.screen ?? st.text ?? '').replace(/\s+/g, ' ').trim();
const complete = (st) => (st.textLength != null ? screenOf(st).length >= st.textLength : screenOf(st).length < COMPLETE_TEXT);

// The app's frame and nothing else: a page whose text is another page's
// with the middle taken out (the header and footer every page shares, the
// route's own content missing) rendered no content of its own, as an
// Angular route whose outlet matched nothing does. Judged against the whole
// text of pages in two other sections of the app (another first path
// segment, each): the page must be each one's start and end, with content
// between them. (Pages of its own section don't count: a list is the start
// and end of the same list with a drawer open over it, and is a page.)
const FRAME_MIN_CONTENT = 20;
const FRAME_SECTIONS = 2;
const sectionOf = (at) => String(at).split('#').pop().split('?')[0].split('/').filter(Boolean)[0] ?? '';
function frameOf(st, others) {
  if (!complete(st)) return null;
  const t = screenOf(st);
  const sections = new Map();
  for (const o of others) {
    if (sectionOf(o.at) === sectionOf(st.at) || sections.has(sectionOf(o.at)) || !complete(o)) continue;
    const u = screenOf(o);
    if (u.length - t.length < FRAME_MIN_CONTENT) continue;
    let p = 0;
    while (p < t.length && t[p] === u[p]) p++;
    let s = 0;
    while (s < t.length - p && t[t.length - 1 - s] === u[u.length - 1 - s]) s++;
    if (p + s >= t.length) sections.set(sectionOf(o.at), o.at);
  }
  return sections.size >= FRAME_SECTIONS ? `only the app's frame (the text ${[...sections.values()].join(' and ')} share, without content)` : null;
}

// The one exception to the not-found rule: a catch-all route
// (/:pathMatch(.*), *) exists to show the app's not-found screen, so at an
// address only a catch-all of the route table takes, that screen, drawn
// cleanly (no error thrown, not blank, not the sign-in form, saying it was
// not found and no other error), is the route reached. Anywhere else it is
// still a route not reached.
const SAYS_NOT_FOUND = /\bnot found\b|\b404\b|does(?:n't| not) exist/i;
const SAYS_OTHER_ERROR = /something went wrong|an? (client |unexpected )?error (has )?occurred|internal (server )?error|method not allowed/i;
const notFoundPage = (st) => !st.errors?.length && !st.signIn && screenOf(st).length >= 20
  && SAYS_NOT_FOUND.test(screenOf(st)) && !SAYS_OTHER_ERROR.test(screenOf(st));
export const isCatchAll = (route) => route.split('/').some((seg) => seg === '*' || /^:\w+(?:\(\.\*\)[*+]?|[*+])$/.test(seg));
function catchAllOf(denom, basePath) {
  const table = denom.map((route) => ({ route, re: routeToMatcher(route) }));
  if (!table.some((p) => isCatchAll(p.route))) return null;
  return (at) => {
    const path = normalizePath(at, basePath);
    const takers = table.filter((p) => plantedForms(path).some((f) => p.re.test(f)));
    return takers.length > 0 && takers.every((p) => isCatchAll(p.route));
  };
}

// Why each state doesn't count, or null: broken, or the bare frame.
// A loading shell: a page still saying it is loading ("Loading…", "Please
// wait…") without the chrome the app's loaded pages share is the app not yet
// drawn (Vikunja's every signed-in page in slot 101: "Loading…", no menu, no
// user: 43/60 counted). The chrome is the run's own: the words every loaded
// page (no loading phrase, sound) of the same sign-in state has, in two
// sections of the app or more. No such pages, no layout ever drawn: every
// loading page of that state is a shell. (A loaded page with a spinner still
// saying "Loading…" in one panel has the chrome, and counts.)
const LOADING = /(?:^|\s)(?:loading|please wait)\s*(?:…|\.{3})/i;
const CHROME_MIN = 3;
const SHELL = "a loading shell (still loading, without the chrome of the app's loaded pages)";
function shellsOf(states, sound) {
  const shells = new Set();
  for (const auth of [false, true]) {
    const loaded = sound.filter((st) => !!st.auth === auth && !st.signIn && !LOADING.test(screenOf(st)));
    let chrome = null;
    if (new Set(loaded.map((st) => sectionOf(st.at))).size >= 2) {
      chrome = new Set(wordsOf(loaded[0]));
      for (const st of loaded.slice(1)) { const w = wordsOf(st); for (const x of chrome) if (!w.has(x)) chrome.delete(x); }
      // (Loaded pages sharing no chrome: nothing to judge a shell by.)
      if (chrome.size < CHROME_MIN) continue;
    }
    for (const st of states) {
      if (!st.at || !!st.auth !== auth || st.signIn || !LOADING.test(screenOf(st))) continue;
      const w = wordsOf(st);
      if (!chrome || [...chrome].filter((x) => w.has(x)).length < chrome.size / 2) shells.add(st);
    }
  }
  return shells;
}
function judge(run) {
  const states = run.states || [];
  const sound = states.filter((st) => st.at && !brokenReason(st));
  const shells = shellsOf(states, sound);
  const why = new Map();
  for (const st of states) {
    const reason = brokenReason(st) ?? (shells.has(st) ? SHELL : null) ?? frameOf(st, sound);
    // (The catch-all's not-found screen counts, unless drawn in a loading shell.)
    const caught = reason && /not-found/.test(reason) && run.catchAll?.(st.at) && notFoundPage(st);
    why.set(st, caught ? (shells.has(st) ? SHELL : null) : reason);
  }
  return why;
}

// Routes that render the very same screen (a guard showing the sign-in form
// at /settings, /editor and /profile) reached one screen, not several: each
// identical screen credits one route (the shortest path), and the others are
// reported as rendering that route's screen. Only screens whose whole text
// is known (complete) are known to be identical; others never merge.
//
// One exception: a child route whose screen's text equals its parent's (a
// profile's favorites tab, listing the same mocked articles as its posts
// tab) is its own screen when its render ran code that no render at any
// other address ran (own: its own component did the work, only the data
// coincided), or when none of its accessibility structures is one its
// parent showed (another tab is the selected one: Vue RealWorld's favorites,
// the same words as the profile, a structure of its own). A child that only
// shows its parent, nothing of its own run and its parent's very structure,
// still merges.
// (Whether an address is under another, segment by segment: a segment where
// the engine planted its value, :param or @:param, stands for any value
// there. realworld's profile was recorded at /profile/:param, its
// favorites tab at /profile/@user-1/favorites.)
const planted = (s) => s === ':param' || s === '@:param';
const under = (at, parent) => {
  const p = parent.split('/'), c = at.split('/');
  return c.length > p.length && p.every((s, i) => s === c[i] || planted(s) || planted(c[i]));
};
function credit(states, own = () => false) {
  const byScreen = new Map();
  for (const st of states) {
    const t = screenOf(st);
    const k = complete(st) ? t : `${st.at}\u0000${t}`;
    if (!byScreen.has(k)) byScreen.set(k, new Map());
    const ats = byScreen.get(k);
    const e = ats.get(st.at) ?? { own: false, signatures: new Set() };
    e.own ||= own(st);
    if (st.signature) e.signatures.add(st.signature);
    ats.set(st.at, e);
  }
  const credited = new Set();
  const sharedWith = new Map(); // at -> the route credited for a screen it shares
  for (const ats of byScreen.values()) {
    const [first, ...rest] = [...ats.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
    credited.add(first);
    const parent = ats.get(first).signatures;
    for (const at of rest) {
      const e = ats.get(at);
      const structure = e.signatures.size > 0 && parent.size > 0 && ![...e.signatures].some((s) => parent.has(s));
      if (under(at, first) && (e.own || structure)) credited.add(at);
      else if (!sharedWith.has(at)) sharedWith.set(at, first);
    }
  }
  return { credited, sharedWith };
}

// The login wall: a render that shows the app's sign-in form (st.signIn,
// engine/state/wall.js) anywhere but on the sign-in page itself needs
// sign-in; it didn't reach its route. A route shown past the form in another
// state (signed in) is guarded, not the sign-in page; of the rest, the routes
// showing one sign-in screen credit one (the sign-in page) and the others
// are walls.
function walls(run, why = judge(run)) {
  const states = run.states || [];
  const shows = states.filter((st) => st.signIn && st.at && !why.get(st));
  const past = new Set(states.filter((st) => st.at && !st.signIn && !why.get(st)).map((st) => st.at));
  const page = credit(shows.filter((st) => !past.has(st.at))).credited;
  return new Set(shows.filter((st) => past.has(st.at) || !page.has(st.at)));
}

function cleanStates(run, authOnly) {
  const why = judge(run);
  const wall = walls(run, why);
  return (run.states || []).filter((st) => st.at && !why.get(st) && !wall.has(st)
    && (authOnly === undefined || !!st.auth === authOnly));
}

// Routes that showed the sign-in screen and were not reached otherwise.
function needsSignIn(run) {
  const reached = new Set(cleanStates(run).map((st) => st.at));
  const out = new Map();
  for (const st of walls(run)) if (!reached.has(st.at)) out.set(st.at, out.get(st.at) || !!st.auth);
  return [...out].map(([at, signedIn]) => ({ at, signedIn }));
}

function reachedPaths(run, { authOnly, engineOnly = false } = {}) {
  // (At an address only a catch-all takes, only its not-found screen is the
  // catch-all's: another page there, one the table doesn't name, is not it.)
  const shown = engineOnly ? engineShownAt(run) : null;
  return [...credit(cleanStates(run, authOnly).filter((st) => (!run.catchAll?.(st.at) || notFoundPage(st)) && (!engineOnly || !live(st, shown))), ownCode(run)).credited];
}

// Whether a state shows data the engine didn't make. The engine's data
// shows as its own text values ("Lorem ipsum dolor 1", item-1,
// /wrkr-item-1). Where some state at an address shows them, the page
// displays the engine's data; a state there that shows none of them shows
// someone else's: a server that rendered it from the real backend (refine's
// App Router server components, its /orders/1 with the live order). Still a
// real screen a user sees, so still reached, but reported apart: "live
// data, not engine-controlled". A page that never shows the engine's text
// in any state (a sign-in form, a settings form) displays no data: nothing
// live in it. Nor does a state that only lacks the engine's text because a
// variant took the data away (a field null, a request that never answers,
// PocketBase's sign-in form without its identity fields): it must show
// content of its own, LIVE_WORDS words no engine-data state at that address
// shows (refine's: Lamb, Chicken Burger, Bernice Blick, an address). (A page
// showing only the engine's numbers reads as data-free: a known gap.)
const ENGINE_TEXT = /Lorem ipsum dolor \d|\bitem-\d+\b|wrkr-item-\d+/;
const LIVE_WORDS = 5;
const wordsOf = (st) => new Set((screenOf(st).toLowerCase().match(/\p{L}{3,}/gu) ?? []));
function engineShownAt(run) {
  const words = new Map(); // address -> the words its engine-data states show
  for (const st of run.states || []) {
    if (!st.at || !ENGINE_TEXT.test(screenOf(st))) continue;
    const w = words.get(st.at) ?? words.set(st.at, new Set()).get(st.at);
    for (const x of wordsOf(st)) w.add(x);
  }
  return words;
}
function live(st, shown) {
  const known = shown.get(st.at);
  if (!known || ENGINE_TEXT.test(screenOf(st))) return false;
  let fresh = 0;
  for (const x of wordsOf(st)) if (!known.has(x) && ++fresh >= LIVE_WORDS) return true;
  return false;
}

// Whether a render ran code (state.fingerprint.functions) that no render at
// any other address ran.
function ownCode(run) {
  const states = run.states || [];
  const ran = new Map(); // function -> the addresses that ran it
  for (const st of states) for (const f of st.fingerprint?.functions || []) {
    if (!ran.has(f)) ran.set(f, new Set());
    ran.get(f).add(st.at);
  }
  return (st) => (st.fingerprint?.functions || []).some((f) => ran.get(f).size === 1);
}

// Routes whose every clean render shows another route's screen.
function sameScreenAs(run) {
  const { credited, sharedWith } = credit(cleanStates(run), ownCode(run));
  return [...sharedWith].filter(([at]) => !credited.has(at)).map(([at, as]) => ({ at, as }));
}

// Routes reached only as broken states, with why: the named gap behind them.
function brokenOnly(run) {
  const verdict = judge(run);
  const clean = new Set(); const why = new Map();
  for (const st of run.states || []) {
    if (!st.at) continue;
    const r = verdict.get(st);
    if (!r) clean.add(st.at); else if (!why.has(st.at)) why.set(st.at, r);
  }
  return [...why].filter(([at]) => !clean.has(at)).map(([at, reason]) => ({ at, reason }));
}

// A route that is only a redirect: every render of it (its states, and the
// first render of each route signed out and signed in, `landings`,
// explore.js) ended somewhere else, and at least one ended on a page that
// rendered cleanly and isn't the sign-in page: the session got past any
// guard and the route still showed nothing of its own. A redirect, not a
// screen (SvelteKit realworld's /profile, whose load always redirects;
// PocketBase's #/, which sends you on to #/collections or #/login). Only a
// route without parameters: one with a parameter that redirects may only
// have been given a value the app doesn't know, so it stays a route not
// reached.
function redirectsOf(run, denom, basePath) {
  const why = judge(run);
  const renders = [
    ...(run.states || []).map((st) => ({ route: st.route, at: st.at, auth: st.auth, signIn: st.signIn, clean: !why.get(st), calls: Object.keys(st.recipe?.bodies ?? {}), via: !!st.recipe?.click })),
    ...(run.landings || []).map((l) => ({ ...l, clean: !l.broken && !junkSegment(l.at) })),
  ].filter((r) => r.route && r.at);
  const matchers = denom.map((d) => [d, routeToMatcher(d)]);
  const routeOf = (path) => { const n = normalizePath(path, basePath); return matchers.find(([, re]) => re.test(n))?.[0] ?? null; };
  // (Past the guard = a place no render showed the sign-in form at: the
  // sign-in page with its form taken away by a variant is still the sign-in page.)
  const signInPlaces = new Set(renders.filter((r) => r.signIn).map((r) => normalizePath(r.at, basePath)));
  // (An app that keeps a session in storage, run without one decided: its
  // "signed in" renders were of a user the app may not take, and a guard
  // sends that one home. Mealie's /admin pages, 2026-11-05: 29 routes were
  // counted as redirects to /g/:param on that alone. Its landings signed in
  // aren't past the guard.)
  // (Nor are its landings signed out: a guard sends a visitor elsewhere too,
  // Mealie's admin pages to the group's home. Where the run rendered signed
  // in at all, the proof is a landing signed in with a session it decided.)
  const unconfirmed = !run.session && (run.storageKeys?.length ?? 0) > 0;
  const signedIn = renders.some((r) => r.auth);
  // (And with the session decided, a guard can still send that user away:
  // Mealie's admin-only sends a user who isn't an admin home. No guard read
  // proves there is none: one with nothing to try (Mealie's /manage/users,
  // 0 tries) or one whose flips all failed (/group/data, canOrganize; it may
  // compare two fields) is still a guard. What a redirect does that a guard
  // doesn't: it lands on a page of the route itself (SvelteKit realworld's
  // /profile on /profile/@ann, Vikunja's /user/settings on
  // /user/settings/general); a guard sends the user away, home. A run that
  // reads guards (states.json guards) proves a redirect only by a signed-in
  // landing under the route's own path. Mealie's slot 26 printed 14/30, then
  // 14/59: 14/62.)
  const under = (route, at) => { const r = normalizePath(route, basePath).replace(/\/$/, ''); const a = normalizePath(at, basePath); return r === '' || a.startsWith(`${r}/`) || (/:/.test(r) && routeToMatcher(`${r}/:rest(.*)*`).test(a)); };
  const pastGuard = (r) => r.clean && !signInPlaces.has(normalizePath(r.at, basePath)) && (!signedIn || ((r.auth || r.via) && !unconfirmed && (!run.guards || under(r.route, r.at))));
  const out = [];
  for (const d of denom) {
    if (/\*/.test(d)) continue;
    // (A render named by a pattern is that pattern's: /g/:groupSlug()/r/create, not the
    // /g/:groupSlug()/r/:slug its text also matches.)
    const mine = renders.filter((r) => (denom.includes(r.route) ? r.route === d : routeOf(r.route) === d));
    const own = matchers.find(([x]) => x === d)[1];
    // (A pass-through does its own work and moves on: a share link's or a provider callback's
    // page signs the user in, then sends them on. Its own call proves it ran: a write to an
    // endpoint named by every fixed word of the route, POST /shares/:n/auth for
    // /share/:share/auth. A guard sends a user away without one. Its direct visit may be
    // refused, a callback without the state its sign-in stored: the renders that did its work
    // decide, every other one broken.)
    const words = d.split('/').filter((x) => x && !x.startsWith(':')).map((x) => x.toLowerCase().replace(/s$/, ''));
    const acted = (r) => words.length > 0 && (r.calls ?? []).some((c) => !/^GET /.test(c) && words.every((w) => c.toLowerCase().includes(w)));
    const passed = /:/.test(d) && mine.some((r) => r.clean && acted(r)) && mine.every((r) => acted(r) || !r.clean);
    if (!mine.length || mine.some((r) => (!passed || r.clean) && own.test(normalizePath(r.at, basePath)))) continue;
    // (A route with params redirects only to a page of its own, Mealie's
    // /g/:groupSlug()/r/create to .../r/create/url: every landing under its path.)
    // (Or to a sibling, an alias: Mealie's r/create/image only calls router.replace to
    // r/create/ai. A guard sends a user home, never into the route's own parent.)
    if (/:/.test(d)) {
      const segs = d.replace(/\/$/, '').split('/');
      const child = routeToMatcher(`${segs.join('/')}/:rest(.*)*`);
      const sib = segs.length > 3 ? routeToMatcher(`${segs.slice(0, -1).join('/')}/:rest(.*)*`) : null;
      if (!passed && !mine.every((r) => child.test(normalizePath(r.at, basePath))) && !(sib && mine.every((r) => sib.test(normalizePath(r.at, basePath))))) continue;
    }
    if (!mine.some(pastGuard)) continue;
    out.push({ route: d, to: [...new Set(mine.map((r) => `${normalizePath(r.at, basePath)}${r.auth ? ' (signed in)' : ''}`))].sort() });
  }
  return out;
}

// A layout route: a parent whose own component is only the frame its children
// draw into (Mealie's /admin: a NuxtPage and nothing else, no index page). Every
// render of it is clean but the frame, and routes of its own sit under it: no
// screen of its own to reach, in the real app either. Named, outside the denominator.
function layoutsOf(run, denom) {
  const why = judge(run);
  return denom.filter((d) => {
    if (/[*]/.test(d)) return false;
    const base = d.replace(/\/$/, '');
    if (!denom.some((x) => x !== d && x.startsWith(`${base}/`))) return false;
    const mine = (run.states || []).filter((st) => st.route === d && st.at);
    return mine.length > 0 && mine.every((st) => !st.errors?.length && /^only the app's frame/.test(why.get(st) ?? ''));
  });
}

export async function coverageFromRun(statesPath, { appUrl, denominator } = {}) {
  const run = JSON.parse(readFileSync(statesPath, 'utf8'));
  const app = appUrl || run.app;
  // A run from the repository names its routes (the app's own route files).
  let denom = denominator ?? run.denominator;
  if (!denom) { const r = await extractRoutes(app); denom = [...r.routes, ...r.parameterized]; }
  // An app served under a base path (PocketBase "/_/", react-admin "/react-admin-demo/")
  // reports reached routes relative to it; pass it so coverage strips the base.
  let basePath = '';
  try { basePath = new URL(app).pathname; } catch {}
  // (A route that only redirects is named with where it went, outside the denominator.)
  run.catchAll = catchAllOf(denom, basePath);
  const redirects = redirectsOf(run, denom, basePath);
  denom = denom.filter((d) => !redirects.some((r) => r.route === d));
  const layouts = layoutsOf(run, denom);
  denom = denom.filter((d) => !layouts.includes(d));
  // (Two catch-alls under one prefix, Vikunja's /:pathMatch(.*) and /:pathMatch(.*)*, take
  // the same addresses: the router gives each to the first, the other never matches one.)
  const shadowed = [];
  const firstAt = new Map();
  for (const d of denom.filter(isCatchAll)) {
    const segs = d.split('/'); const prefix = segs.slice(0, segs.findIndex((seg) => seg === '*' || /^:\w+(?:\(\.\*\)[*+]?|[*+])$/.test(seg))).join('/');
    if (firstAt.has(prefix)) shadowed.push({ route: d, by: firstAt.get(prefix) }); else firstAt.set(prefix, d);
  }
  denom = denom.filter((d) => !shadowed.some((x) => x.route === d));
  return {
    app,
    denominatorSize: denom.length,
    redirects,
    layouts,
    shadowed,
    all: coverageReport({ denominator: denom, reached: reachedPaths(run), basePath }),
    // (Reached by a state the engine's data made: the rest of all.reachedRoutes is live data.)
    engineControlled: coverageReport({ denominator: denom, reached: reachedPaths(run, { engineOnly: true }), basePath }),
    signedIn: coverageReport({ denominator: denom, reached: reachedPaths(run, { authOnly: true }), basePath }),
    signedOut: coverageReport({ denominator: denom, reached: reachedPaths(run, { authOnly: false }), basePath }),
    visited: (run.routes || []).length,
    brokenOnly: brokenOnly(run),
    sameScreen: sameScreenAs(run),
    needsSignIn: needsSignIn(run),
  };
}

if (process.argv[1]?.endsWith('coverage-from-run.mjs')) {
  // --routes FILE: the denominator from a file (a JSON list of routes, or a
  // states.json whose run names its routes), so two runs compare on one list.
  const argv = process.argv.slice(2);
  const ri = argv.indexOf('--routes');
  let denominator;
  if (ri >= 0) { const d = JSON.parse(readFileSync(argv[ri + 1], 'utf8')); denominator = Array.isArray(d) ? d : d.denominator; argv.splice(ri, 2); }
  const [statesPath, appUrl] = argv;
  if (!statesPath) { console.error('usage: node engine/static/coverage-from-run.mjs <states.json> [appUrl] [--routes FILE]'); process.exit(2); }
  coverageFromRun(statesPath, { appUrl, denominator }).then((o) => {
    console.log(`App: ${o.app}`);
    try { if (JSON.parse(readFileSync(statesPath, 'utf8')).partial) console.log('PARTIAL RUN: cut short before every route was mapped; unreached routes include ones never tried'); } catch {}
    console.log(`Denominator: ${o.denominatorSize} routes`);
    for (const x of o.shadowed) console.log(`  not counted: ${x.route} is shadowed by ${x.by}, the same addresses`);
    for (const l of o.layouts) console.log(`  not counted: ${l} is a layout, only the frame its child pages draw into`);
    for (const r of o.redirects) console.log(`  not counted: ${r.route} is a redirect, not a screen (to ${r.to.join(', ')})`);
    const line = (label, r) => console.log(`  ${label}: ${r.reachedCount}/${r.total} routes = ${r.coveragePct}%`);
    line('all      ', o.all);
    line('signed-in', o.signedIn);
    line('signed-out', o.signedOut);
    const live = o.all.reachedRoutes.filter((r) => !o.engineControlled.reachedRoutes.includes(r));
    console.log(`  engine-controlled ${o.engineControlled.reachedCount} + live data ${live.length} = ${o.all.reachedCount}/${o.all.total}`);
    console.log(`\nREACHED (${o.all.reachedRoutes.length}): ${o.all.reachedRoutes.join(', ') || '(none)'}`);
    if (live.length) console.log(`  live data, not engine-controlled (shown from data the engine didn't make): ${live.join(', ')}`);
    console.log(`\nUNREACHED (${o.all.unreached.length}), named gap:`);
    for (const r of o.all.unreached) console.log(`  ${r}`);
    if (o.brokenOnly.length) {
      console.log(`
Reached only as broken states (${o.brokenOnly.length}), not counted:`);
      for (const b of o.brokenOnly) console.log(`  ${b.at}: ${b.reason}`);
    }
    if (o.needsSignIn.length) {
      console.log(`
Needs sign-in (${o.needsSignIn.length}): showed the sign-in screen, not counted:`);
      for (const x of o.needsSignIn) console.log(`  ${x.at}: ${x.signedIn ? 'the sign-in screen even signed in (the mocked session did not get past it)' : 'the sign-in screen signed out; no signed-in render reached it'}`);
    }
    if (o.sameScreen.length) {
      console.log(`
Rendered another route's screen (${o.sameScreen.length}), not counted:`);
      for (const x of o.sameScreen) console.log(`  ${x.at}: same screen as ${x.as}`);
    }
    console.log(`
Visited (navigated to, not necessarily rendered): ${o.visited} routes`);
    if (o.all.unmatchedReached.length) {
      console.log(`\nReached but not in denominator (${o.all.unmatchedReached.length}):`);
      for (const r of o.all.unmatchedReached) console.log(`  ${r}`);
    }
  }).catch((e) => { console.error('failed:', e.message || e); process.exit(1); });
}
