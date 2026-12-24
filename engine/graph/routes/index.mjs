import { languageOf } from "./lexical.mjs";
import { RouteContext, routeSource } from "./engine.mjs";
import { finishJavascript, javascriptRoutes } from "./javascript.mjs";
import { pythonRoutes } from "./python.mjs";
import { jvmRoutes } from "./jvm.mjs";
import { dotnetRoutes } from "./dotnet.mjs";
import { goRoutes } from "./go.mjs";
import { rubyRoutes } from "./ruby.mjs";
import { phpRoutes } from "./php.mjs";
import { rustRoutes } from "./rust.mjs";
import { expandRegistrars } from "./registrar.mjs";
import { resolveRouteInventory } from "./route.mjs";

/** Every HTTP route some files declare, from one syntax pass over all of them and one deterministic prefix
 * resolution. The one route reader: the graph and the Cloud both ask it. */

const extractors = {
  javascript: javascriptRoutes, python: pythonRoutes, java: jvmRoutes, kotlin: jvmRoutes, csharp: dotnetRoutes, go: goRoutes, ruby: rubyRoutes, php: phpRoutes, rust: rustRoutes,
};

/** The routes these files declare. Pure: the same files always give the same routes in the same order. */
export function extractRoutes(files) {
  return extractRouteInventory(files).routes;
}

/** The same, with what the bound on their number left out. */
export function extractRouteInventory(files) {
  const sources = new Map(), broken = [];
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    const language = languageOf(file.path);
    // a file that cannot be read may hold any route: said, and the others are read
    if (language) try { sources.set(file.path, routeSource(file.path, file.content, language)); } catch { broken.push({ file: file.path, line: 1, start: "" }); }
  }
  const context = new RouteContext(sources);
  for (const source of sources.values()) extractors[source.language](source, context);
  context.settle();
  expandRegistrars(context, extractors);
  finishJavascript(context);
  const found = resolveRouteInventory({ declarations: context.declarations, mounts: context.mounts, unfollowed: context.unfollowed });
  return { ...found, unread: [...found.unread, ...broken] };
}
