/** The HTTP routes of one repository snapshot: one model for every framework.
 * The readers beside this file report what each file declares (routers,
 * routes on them, and mounts of one router under another with a prefix);
 * this module resolves the prefixes deterministically. A model may propose a
 * route only as a literal path at a file and line, which is admitted only
 * when that literal is present there. */

export const httpMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY"];

/** The path a framework's fallback (a not-found handler, a catch-all) serves: a request no other route matches. It
 * stands for any unmatched path beneath the router's prefix, and is itself a path no application declares. */
export const unmatchedRoutePath = "/__unmatched__";

export const routeLimits = { routes: 4_000, depth: 12, pathLength: 400, proposals: 64 };

/** `GET /users/{id}`, or the path alone for a route any method reaches: what a claim or a candidate names a route by. */
export function routeKey(route) {
  return route.method === "ANY" ? route.path : `${route.method} ${route.path}`;
}

/** The citations of a route: its registration line, then its handler's span. */
export function routeRefs(route) {
  return [...new Set([`${route.file}:${route.line}`, ...(route.handlerRef ? [route.handlerRef] : [])])];
}

/** One canonical path syntax: `:id`, `<int:id>`, `{id:int}`, `<id>`, `[id]`, `*rest` and
 * `{rest...}` all become `{name}`. Null for a path that is not a literal request path. */
export function normalizeRoutePath(raw) {
  // Regular-expression anchors and named groups as written by Django's re_path.
  let value = raw.trim().replace(/^\^/u, "").replace(/\$$/u, "").replace(/^~\//u, "/").replace(/\(\?P<([A-Za-z_]\w*)>[^)]*\)/gu, "{$1}");
  if (value.length > routeLimits.pathLength || /[\s?#\\]/u.test(value) || /(?:^|\/)\.\.(?:\/|$)/u.test(value)) return null;
  // Go's ServeMux `{$}` anchors a pattern at its trailing slash.
  value = value.replace(/\{\$\}$/u, "");
  value = value.replace(/<(?:[A-Za-z_]\w*:)?([A-Za-z_]\w*)(?:\.\.)?>/gu, "{$1}");
  value = value.replace(/\{\*?([A-Za-z_]\w*)(?::[^}]*)?(?:\.\.\.)?\??\}/gu, "{$1}");
  value = value.replace(/(^|\/):([A-Za-z_]\w*)\??/gu, "$1{$2}");
  value = value.replace(/(^|\/)\*([A-Za-z_]\w*)/gu, "$1{$2}");
  value = value.replace(/(^|\/)\[(?:\.\.\.)?([A-Za-z_]\w*)\]/gu, "$1{$2}");
  value = value.replace(/(^|\/)\*(?=\/|$)/gu, "$1{wildcard}");
  if (/[()<>[\]*|+^$]/u.test(value)) return null;
  if (!value.startsWith("/")) value = `/${value}`;
  value = value.replace(/\/{2,}/gu, "/");
  return /^\/[A-Za-z0-9_.~!&'=@,;%{}:/-]*$/u.test(value) ? value : null;
}

/** A prefix joined to a path: `/api` + `/users` is `/api/users`; an empty path is the prefix itself. */
export function joinRoutePath(prefix, path) {
  const head = prefix.replace(/\/+$/u, "");
  if (!path) return head || "/";
  return `${head}/${path.replace(/^\/+/u, "")}`.replace(/\/{2,}/gu, "/") || "/";
}

/** Resolves every declaration to its full paths: a router's routes appear
 * under every chain of mounts that reaches it from a router mounted nowhere. */
export function resolveRoutes(facts) {
  return resolveRouteInventory(facts).routes;
}

/** Resolve a bounded route set and retain the exact number beyond its output bound. */
export function resolveRouteInventory(facts) {
  const parents = new Map();
  for (const mount of facts.mounts) if (mount.parent !== mount.child) parents.set(mount.child, [...parents.get(mount.child) ?? [], mount]);
  const memo = new Map();
  const prefixes = (router, seen) => {
    const known = memo.get(router);
    if (known) return known;
    // a router that a function gives back stands under an address only where somebody mounts that; it counts when nothing else is known
    const all = parents.get(router) ?? [], placed = all.filter(mount => parents.has(mount.parent) || !mount.parent.endsWith(":return")), mounts = placed.length ? placed : all;
    if (!mounts.length) return [""];
    if (seen.has(router) || seen.size >= routeLimits.depth) return [];
    const next = new Set(seen).add(router);
    const found = [...new Set(mounts.flatMap(mount => prefixes(mount.parent, next).map(prefix => joinPrefix(prefix, mount.prefix))))].sort().slice(0, 16);
    if (seen.size === 0) memo.set(router, found);
    return found;
  };
  const routes = new Map(), unread = [];
  for (const declaration of facts.declarations) {
    for (const prefix of prefixes(declaration.router, new Set())) {
      const own = declaration.path === "/" && prefix && !declaration.strictSlash ? "" : declaration.path;
      const path = normalizeRoutePath(joinRoutePath(prefix, own));
      // a path that is worked out while the program runs, or a pattern that is no path: said, not left out in silence
      if (!path) { unread.push({ file: declaration.file, line: declaration.line, start: joinRoutePath(prefix, own).replace(/[^\w./{}~-].*$/su, "") }); continue; }
      for (const method of declaration.methods) {
        const route = { method, path, handler: declaration.handler, file: declaration.file, line: declaration.line, handlerRef: declaration.handlerRef, framework: declaration.framework, origin: "syntax", ...(takesTheRest(declaration.path) ? { rest: true } : {}) };
        routes.set(`${routeKey(route)}\0${route.file}\0${route.line}`, route);
      }
    }
  }
  for (const place of facts.unfollowed ?? []) for (const prefix of prefixes(place.router, new Set())) unread.push({ file: place.file, line: place.line, start: joinRoutePath(prefix, place.path) });
  const ordered = sortRoutes([...routes.values()]);
  const omitted = ordered.slice(routeLimits.routes);
  return { routes: ordered.slice(0, routeLimits.routes), omittedRoutes: omitted.length, omittedFiles: [...new Set(omitted.map(route => route.file))].sort(), unread, mounted: mountedIn(facts.declarations, parents) };
}

/** For each file with routes, the files that put them under an address: [[file, files]]. A router is named by its file. */
function mountedIn(declarations, parents) {
  const fileOf = router => router.replace(/(?:#[^/]*|@\d+)$/u, ""), out = new Map();
  for (const { file, router } of declarations) {
    if (!out.has(file)) out.set(file, { files: new Set(), seen: new Set() });
    const { files, seen } = out.get(file), next = [router];
    while (next.length) { const one = next.pop(); if (seen.has(one)) continue; seen.add(one); files.add(fileOf(one)); next.push(...(parents.get(one) ?? []).map(mount => mount.parent)); }
  }
  return [...out].map(([file, { files }]) => [file, [...files]]);
}

/** Admits a model's proposals only where the cited line of a readable file
 * carries the proposed path literally; nothing else about them is trusted. */
export function verifyRouteProposals(proposals, files) {
  const admitted = [];
  for (const proposal of proposals.slice(0, routeLimits.proposals)) {
    const method = String(proposal.method ?? "").toUpperCase();
    const content = files.get(proposal.file);
    if (!content || !httpMethods.includes(method) || !Number.isSafeInteger(proposal.line) || proposal.line < 1) continue;
    const text = content.split("\n")[proposal.line - 1];
    const literal = typeof proposal.path === "string" ? proposal.path.trim() : "";
    // The literal may lead with its method, as a ServeMux pattern does: `"GET /zones"`.
    if (!text || literal.length < 1 || !new RegExp(`["'\`](?:[A-Z]+ )?${escape(literal)}["'\`]`, "u").test(text)) continue;
    const path = normalizeRoutePath(literal);
    if (path) admitted.push({ method: method, path, handler: null, file: proposal.file, line: proposal.line, handlerRef: null, framework: "model-proposal", origin: "model" });
  }
  return sortRoutes([...new Map(admitted.map(route => [`${routeKey(route)}\0${route.file}\0${route.line}`, route])).values()]);
}

/** Whether a citation names this route: its registration line, or a line of its handler. */
export function citesRoute(reference, route) {
  const cited = lineRange(reference);
  if (!cited) return false;
  return routeRefs(route).some(value => {
    const own = lineRange(value);
    return Boolean(own && own.path === cited.path && own.start <= cited.end && own.end >= cited.start);
  });
}

/** A route's own committed lines: its registration through its handler when the handler follows it in the same file
 * (so annotations between them, such as a declared response status, belong to it), else the registration line and
 * the handler's span apart. */
export function routeSpans(route) {
  const handler = route.handlerRef ? lineRange(route.handlerRef) : null;
  if (!handler) return [{ path: route.file, start: route.line, end: route.line }];
  if (handler.path === route.file && handler.start <= route.line + routeAnnotationGap && handler.end >= route.line)
    return [{ path: route.file, start: Math.min(route.line, handler.start), end: Math.max(route.line, handler.end) }];
  return [{ path: route.file, start: route.line, end: route.line }, handler];
}

const routeAnnotationGap = 8;

/**
 * The routes a claim's line citations are about. A citation is about the routes whose own lines (routeSpans) it
 * covers most: a range written around one handler that also touches a neighbouring registration line is about that
 * handler's route, not its neighbour's. Per citation, a route counts when it shares at least half as many lines with
 * the citation as the route sharing the most; a citation spanning a whole route table therefore stays about every
 * route in it. Whole-file citations name no route in particular.
 */
export function citedRoutes(references, routes) {
  const cited = new Set();
  for (const reference of references) {
    const range = lineRange(reference);
    if (!range) continue;
    const shared = routes.map(route => routeSpans(route).reduce((sum, span) => span.path !== range.path ? sum
      : sum + Math.max(0, Math.min(span.end, range.end) - Math.max(span.start, range.start) + 1), 0));
    const most = Math.max(0, ...shared);
    if (most > 0) routes.forEach((route, index) => { if (shared[index] * 2 >= most) cited.add(route); });
  }
  return routes.filter(route => cited.has(route));
}

/** Routes in one stable order: path, method, then where they are registered. */
export function sortRoutes(routes) {
  return routes.sort((left, right) => left.path.localeCompare(right.path) || left.method.localeCompare(right.method)
    || left.file.localeCompare(right.file) || left.line - right.line);
}

/** Whether a path as written ends in a parameter that takes everything after it: `*rest`, `{rest...}`, `<path:rest>`. */
function takesTheRest(path) {
  return /(?:\*\w*|\.\.\.\w*\]?|\.\.\.\}|\*?\w+:path\}|<path:\w+>|\w+\.\.>|\{\*\w+\}|:\w+\*)\/?$/u.test(path);
}

function joinPrefix(prefix, next) {
  if (!next) return prefix;
  return joinRoutePath(prefix, next).replace(/\/+$/u, "");
}

function lineRange(reference) {
  const match = /^(.+?):(\d+)(?:[-:](\d+))?$/u.exec(reference);
  if (!match) return null;
  const start = Number(match[2]), end = Number(match[3] ?? match[2]);
  return { path: match[1], start, end: Math.max(start, end) };
}

function escape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
