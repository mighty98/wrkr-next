import { createRequire } from "node:module";
import { realpath, readFile } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import {isDeepStrictEqual} from 'node:util';
import type {ExecutionTreeEntry} from '../evidence/execution-closure.js';

/** Resolve, but never execute, the installed loader from the source owners.
 * cwd controls application behavior and must not be changed to find a loader. */
export async function resolveSourceLoader(workspace: string, sourcePaths: readonly string[]) {
  const root = await realpath(workspace);
  const loaders = new Map<string, string[]>();
  const packagePaths = new Set<string>();
  for (const sourcePath of sourcePaths.filter(path => /\.(?:[cm]?ts|tsx|jsx)$/iu.test(path))) {
    const source = await realpath(resolve(root, sourcePath));
    if (!source.startsWith(`${root}${sep}`)) throw new Error("Source loader target escapes the isolated workspace.");
    let loader: string;
    try { loader = await realpath(createRequire(source).resolve("tsx/esm/api")); }
    catch { throw new Error(`Source owner '${sourcePath}' has no resolvable installed tsx adapter. Prepare its declared dependencies before executing; changing application cwd is not a loader fix.`); }
    if (!loader.startsWith(`${root}${sep}`)) throw new Error("Source loader resolves outside the isolated workspace; materialize the declared dependency inside the execution inputs.");
    let installedPackage: string | undefined;
    for (const lookup of createRequire(source).resolve.paths("tsx") ?? []) {
      const candidate = resolve(lookup, "tsx");
      let physical: string;
      try { physical = await realpath(candidate); }
      catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue; throw error; }
      if (loader.startsWith(`${physical}${sep}`)) { installedPackage = candidate; break; }
    }
    if (!installedPackage || !installedPackage.startsWith(`${root}${sep}`)) throw new Error("Source loader has no contained installed package lookup path.");
    packagePaths.add(relative(root, installedPackage).split(sep).join("/"));
    loaders.set(loader, [...(loaders.get(loader) ?? []), sourcePath]);
  }
  if (!loaders.size) return null;
  if (loaders.size !== 1) throw new Error("Source owners resolve different TypeScript loaders. Split the invocation or explicitly reconcile the declared toolchain; Resolve will not select an arbitrary version.");
  const [loader, owners] = [...loaders][0]!;
  return { path: relative(root, loader).split(sep).join("/"), owners, packagePaths: [...packagePaths].sort(),
    sha256: createHash("sha256").update(await readFile(loader)).digest("hex") };
}

/** Re-open the physical loader's identity against the actual mounted tree.
 * This checks the retained resolution result, not transitive dependency closure. */
export function validateSourceLoaderInventory(raw:unknown,sourcePaths:readonly string[],entries:readonly ExecutionTreeEntry[]):Awaited<ReturnType<typeof resolveSourceLoader>> {
  const owners=sourcePaths.filter(path=>/\.(?:[cm]?ts|tsx|jsx)$/iu.test(path));
  if(!owners.length){if(raw!==null)throw new Error('Unexpected source loader');return null;}
  const value=raw as Awaited<ReturnType<typeof resolveSourceLoader>>;
  if(!value||typeof value.path!=='string'||typeof value.sha256!=='string'||!isDeepStrictEqual(value.owners,owners)
    ||!Array.isArray(value.packagePaths)||!value.packagePaths.length
    ||!isDeepStrictEqual(value.packagePaths,[...new Set(value.packagePaths)].sort()))throw new Error('Invalid source loader resolution');
  const file=entries.find(entry=>entry.path===value.path);
  if(file?.kind!=='file'||file.sha256!==value.sha256)throw new Error('Resolved source loader differs from mounted inventory');
  for(const path of value.packagePaths){
    const entry=entries.find(entry=>entry.path===path);
    if(!entry||!['directory','symlink'].includes(entry.kind))throw new Error('Resolved source loader package is absent from mounted inventory');
  }
  return value;
}
