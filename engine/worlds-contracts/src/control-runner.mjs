import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { createControls } from "./controls.mjs";

const [, , modulePath, exportName, invocationPath] = process.argv;
if (!modulePath || !exportName || !invocationPath) throw new Error("Controlled module invocation arguments are incomplete.");
const invocation = JSON.parse(await readFile(invocationPath, "utf8"));
if (!Array.isArray(invocation?.arguments) || invocation.controls?.schemaVersion !== 1 || !Array.isArray(invocation.controls.ports)) throw new Error("Controlled module invocation payload is invalid.");
const controls = createControls(invocation.controls);
const loaded = await import(pathToFileURL(modulePath).href);
const target = loaded[exportName];
if (typeof target !== "function") throw new Error(`Module does not export function ${exportName}.`);
let completed = false;
let value = null;
let error = null;
try {
  controls.enter("execute");
  value = await target(...controls.hydrate(invocation.arguments));
  completed = true;
} catch (cause) {
  error = cause instanceof Error ? cause.message : "Controlled product execution failed.";
}
process.stdout.write(JSON.stringify({ completed, value, error, control: controls.audit() }));
