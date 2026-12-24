import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parentPort } from "node:worker_threads";

// Resolve identities only. Never import/require the selected product module.
// The owner creates a fresh worker for an inspection epoch and discards it,
// including Node's internal package caches, before a subsequent proof phase.
if (!parentPort) throw new Error("Native resolution worker requires an owner.");
parentPort.on("message", ({ id, path, specifier, modes }: { id: number; path: string; specifier: string; modes: Array<"import" | "require"> }) => {
  try {
    const urls = modes.map(mode => mode === "require" ? pathToFileURL(createRequire(path).resolve(specifier)).href : import.meta.resolve(specifier, pathToFileURL(path).href));
    parentPort!.postMessage({ id, response: { urls } });
  } catch (error) {
    parentPort!.postMessage({ id, response: { error: { code: (error as NodeJS.ErrnoException).code ?? null, message: error instanceof Error ? error.message : String(error) } } });
  }
});
