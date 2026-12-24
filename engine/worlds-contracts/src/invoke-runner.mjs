import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";

const [, , modulePath, exportName, invocationPath] = process.argv;
if (!modulePath || !exportName || !invocationPath) throw new Error("Module invocation arguments are incomplete.");
const invocation = JSON.parse(await readFile(invocationPath, "utf8"));
if (!Array.isArray(invocation?.arguments)) throw new Error("Module invocation payload is invalid.");
const loaded = await import(pathToFileURL(modulePath).href);
const target = loaded[exportName];
if (typeof target !== "function") throw new Error(`Module does not export function ${exportName}.`);
const result = await target(...invocation.arguments);
process.stdout.write(JSON.stringify(result));
