// Writes down every file a run of verify really loads, links followed: node --import loaded.mjs with LOADED=<file>.
import { appendFileSync } from 'node:fs';
import { register } from 'node:module';
import { isMainThread } from 'node:worker_threads';

let file = null;
export function initialize(f) { file = f; }
export async function load(url, context, next) {
  if (file && url.startsWith('file:')) appendFileSync(file, `${url}\n`);
  return next(url, context);
}
if (isMainThread && process.env.LOADED) register(import.meta.url, { data: process.env.LOADED });
