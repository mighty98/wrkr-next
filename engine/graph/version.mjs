// One version of a project: its files by path, their texts by the id of their content, and the graph of some of them.
import { deserialize } from 'node:v8';
import { openGraph } from './index.mjs';
import { isConfig, isPage, languageOf } from './load.mjs';
import { LONG, filesWith, ignored, oursOf, restOf, testsOf, readIds, readMany, readNow, storeOf, treeOf } from './project.mjs';

/** @param files Map path -> { path, id? }, when they are known; @param texts Map id -> text, shared by two versions */
export function side(root, ref, files = null, texts = new Map()) {
  const ours = oursOf(root, ref);
  files ||= new Map(treeOf(root, ref).filter((f) => reads(f.path) && !ours.not(f.path)).map((f) => [f.path, f]));
  const idOf = (p) => files.get(p)?.id;
  const fetchIds = (ids) => { const need = [...new Set(ids)].filter((id) => id && !texts.has(id)); if (need.length) for (const [id, t] of readIds(root, need)) texts.set(id, t); };
  const read = (paths) => { fetchIds(paths.map(idOf)); const now = readNow(root)(paths.filter((p) => files.has(p) && !idOf(p))); return new Map(paths.map((p) => [p, now.get(p) ?? texts.get(idOf(p))]).filter(([, t]) => t !== undefined)); };
  // (without keeping the texts: of a whole project that is too much)
  const readAnew = (paths) => readMany(root, ref, paths);
  return { files, ours, rest: restOf(root, ref, (p) => files.has(p)), ignored: (paths) => ignored(root, ref, paths), tests: testsOf(root, ref), search: (word) => filesWith(root, ref, [word]), known: files, read, readAnew, fetchIds, configs: [...files.keys()].filter(isConfig), store: storeOf(root) };
}
/** Files the graph knows something of. */
export const reads = (p) => isConfig(p) || !!languageOf(p) || isPage(p);
/** The graph of some files of a version. */
export const open = (v, paths, elsewhere, who = null, room = null, have = null) => openGraph([...v.configs, ...paths].filter((p) => v.files.has(p)).map((p) => v.files.get(p)), { store: v.store, read: v.read, limit: LONG, known: v.known, elsewhere, around: v.around, who, room, have, changed: v.changed, tests: v.tests, search: v.search, rest: v.rest, ignored: v.ignored });
/** What was kept under a key, or null. */
export const read = (store, key) => { try { return deserialize(store.get([key]).get(key)); } catch { return null; } };
/** Files that are not the same in two versions. */
export const differ = (a, b, about = languageOf) => [...new Set([...a.files.keys(), ...b.files.keys()])].filter((p) => about(p) && a.files.get(p)?.id !== b.files.get(p)?.id);
export const ids = (v) => [...v.files.values()].map(({ path, id }) => ({ path, id }));
