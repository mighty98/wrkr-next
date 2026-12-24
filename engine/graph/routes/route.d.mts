/** What the Cloud, in TypeScript, sees of route.mjs. */

export const httpMethods: readonly ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY"];
export type HttpMethod = typeof httpMethods[number];

export interface HttpRoute {
  method: HttpMethod;
  /** The full request path, prefixes resolved, parameters as `{name}`. */
  path: string;
  /** The handler symbol as written (`UsersController.show`, `createUser`), or null for an inline handler. */
  handler: string | null;
  /** Where the route is registered. */
  file: string;
  line: number;
  /** The handler's committed span `path:start-end`, when syntax binds one. */
  handlerRef: string | null;
  framework: string;
  /** Deterministic syntax, or a model proposal verified against the cited line. */
  origin: "syntax" | "model";
  /** The last parameter takes everything after it, slashes too. */
  rest?: true;
}

/** One route registration on a router, before prefixes are resolved. */
export interface RouteDeclaration {
  router: string;
  methods: HttpMethod[];
  /** The literal path written at the registration, framework syntax unchanged. */
  path: string;
  handler: string | null;
  file: string;
  line: number;
  handlerRef: string | null;
  framework: string;
  /** A framework that distinguishes `/users` from `/users/`; elsewhere a `/` route beneath a prefix is the prefix itself. */
  strictSlash?: true;
}

/** A router mounted beneath another under a literal prefix (`app.use("/api", router)`). */
export interface RouteMount { parent: string; child: string; prefix: string }

export interface RouteFacts {
  declarations: RouteDeclaration[];
  mounts: RouteMount[];
  unfollowed?: Array<{ router: string; path: string; file: string; line: number }>;
}

/** A model's proposed route: only a literal path it read at one line. */
export interface RouteProposal { method: string; path: string; file: string; line: number }

export const unmatchedRoutePath: "/__unmatched__";
export const routeLimits: { readonly routes: number; readonly depth: number; readonly pathLength: number; readonly proposals: number };
export function routeKey(route: Pick<HttpRoute, "method" | "path">): string;
export function routeRefs(route: Pick<HttpRoute, "file" | "line" | "handlerRef">): string[];
export function normalizeRoutePath(raw: string): string | null;
export function joinRoutePath(prefix: string, path: string): string;
export function resolveRoutes(facts: RouteFacts): HttpRoute[];
export function resolveRouteInventory(facts: RouteFacts): { routes: HttpRoute[]; omittedRoutes: number; omittedFiles: string[]; unread: Array<{ file: string; line: number; start: string }> };
export function verifyRouteProposals(proposals: readonly RouteProposal[], files: ReadonlyMap<string, string>): HttpRoute[];
export function citesRoute(reference: string, route: Pick<HttpRoute, "file" | "line" | "handlerRef">): boolean;
export function routeSpans(route: Pick<HttpRoute, "file" | "line" | "handlerRef">): Array<{ path: string; start: number; end: number }>;
export function citedRoutes<T extends Pick<HttpRoute, "file" | "line" | "handlerRef">>(references: readonly string[], routes: readonly T[]): T[];
export function sortRoutes(routes: HttpRoute[]): HttpRoute[];
