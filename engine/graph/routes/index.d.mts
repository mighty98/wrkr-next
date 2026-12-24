import type { HttpRoute } from "./route.mjs";

export function extractRoutes(files: ReadonlyArray<{ path: string; content: string }>): HttpRoute[];
export function extractRouteInventory(files: ReadonlyArray<{ path: string; content: string }>): { routes: HttpRoute[]; omittedRoutes: number; omittedFiles: string[]; unread: Array<{ file: string; line: number; start: string }>; mounted: Array<[string, string[]]> };
