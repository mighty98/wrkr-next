import { ownedProcessConfigurationPrelude, parseProcessConfiguration } from "./process-configuration.js";

export interface AmbientWebStorageV1 {
  kind: "web-storage";
  entries: Record<string, string>;
}

export interface AmbientWorldSpecV1 {
  schemaVersion: 1;
  globals: Partial<Record<"localStorage" | "sessionStorage", AmbientWebStorageV1>>;
}

export interface ParsedAmbientWorld {
  spec: AmbientWorldSpecV1 | AmbientWorldSpecV2;
  canonicalJson: string;
}

export interface AmbientWorldSpecV2 {
  schemaVersion: 2;
  globals: AmbientWorldSpecV1["globals"];
  process: { environment: Record<string, string | null> };
}

const STORAGE_NAMES = ["localStorage", "sessionStorage"] as const;

/** Discover only unambiguous, standardized ambient state. The neutral empty
 * storage state is source-derived and receipt-bound; callers can explicitly
 * supply entries when stored state is part of the scenario. */
export function deriveAmbientWorld(sources: readonly string[]): ParsedAmbientWorld | null {
  const globals: AmbientWorldSpecV1["globals"] = {};
  for (const name of STORAGE_NAMES) {
    if (sources.some((source) => usesAmbientStorage(source, name))) globals[name] = { kind: "web-storage", entries: {} };
  }
  return Object.keys(globals).length ? parsed({ schemaVersion: 1, globals }) : null;
}

/** Parse executable syntax so comments, string literals, object keys, and an
 * unrelated object's similarly named property cannot silently add a boundary
 * to the receipt. This is deliberately language-level discovery, not a
 * framework heuristic. */
function usesAmbientStorage(source: string, name: typeof STORAGE_NAMES[number]): boolean {
  const file = ts.createSourceFile("resolve-ambient.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(node) && node.text === name) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        if (ts.isIdentifier(parent.expression) && ["window", "self", "globalThis"].includes(parent.expression.text)) found = true;
      } else if (!isDeclarationName(node)) found = true;
    } else if (ts.isElementAccessExpression(node)
      && ts.isIdentifier(node.expression)
      && ["window", "self", "globalThis"].includes(node.expression.text)
      && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === name) {
      found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (ts.isVariableDeclaration(parent) && parent.name === node)
    || (ts.isParameter(parent) && parent.name === node)
    || (ts.isBindingElement(parent) && parent.name === node)
    || (ts.isImportClause(parent) && parent.name === node)
    || ts.isImportSpecifier(parent)
    || (ts.isFunctionDeclaration(parent) && parent.name === node)
    || (ts.isClassDeclaration(parent) && parent.name === node)
    || (ts.isInterfaceDeclaration(parent) && parent.name === node)
    || (ts.isTypeAliasDeclaration(parent) && parent.name === node)
    || (ts.isPropertyAssignment(parent) && parent.name === node)
    || (ts.isPropertyDeclaration(parent) && parent.name === node)
    || (ts.isMethodDeclaration(parent) && parent.name === node);
}

export function parseAmbientWorld(value: unknown): ParsedAmbientWorld {
  if (plainRecord(value) && value.schemaVersion === 2) {
    if (Object.keys(value).sort().join(",") !== "globals,process,schemaVersion" || !plainRecord(value.globals)
      || !plainRecord(value.process) || Object.keys(value.process).join(",") !== "environment")
      throw new Error("Ambient world v2 must be exactly {schemaVersion:2,globals:{...},process:{environment:{...}}}.");
    const globals = Object.keys(value.globals).length ? parseAmbientWorld({ schemaVersion: 1, globals: value.globals }).spec.globals : {};
    return parsed({ schemaVersion: 2, globals, process: { environment: parseProcessConfiguration(value.process.environment) } });
  }
  if (!plainRecord(value) || value.schemaVersion !== 1 || !plainRecord(value.globals)
    || Object.keys(value).sort().join(",") !== "globals,schemaVersion") {
    throw new Error("Ambient world must be exactly {schemaVersion:1,globals:{...}}.");
  }
  const globals: AmbientWorldSpecV1["globals"] = {};
  for (const [name, raw] of Object.entries(value.globals)) {
    if (!STORAGE_NAMES.includes(name as typeof STORAGE_NAMES[number])) throw new Error(`Ambient global '${name}' is unsupported; use a real loopback browser for DOM or non-storage browser behavior.`);
    if (!plainRecord(raw) || raw.kind !== "web-storage" || !plainRecord(raw.entries)
      || Object.keys(raw).sort().join(",") !== "entries,kind") throw new Error(`Ambient global '${name}' must be exactly {kind:'web-storage',entries:{...}}.`);
    const entries = Object.entries(raw.entries);
    if (entries.length > 256) throw new Error(`Ambient global '${name}' exceeds 256 storage entries.`);
    const normalized: Record<string, string> = {};
    for (const [key, item] of entries.sort(([left], [right]) => left.localeCompare(right))) {
      if (!key || key.length > 2_048 || /[\0\r\n]/u.test(key) || typeof item !== "string" || item.length > 65_536) throw new Error(`Ambient global '${name}' contains an invalid storage entry.`);
      normalized[key] = item;
    }
    globals[name as keyof typeof globals] = { kind: "web-storage", entries: normalized };
  }
  if (!Object.keys(globals).length) throw new Error("Ambient world must declare at least one supported global.");
  return parsed({ schemaVersion: 1, globals });
}

/** Source installed before production-module import. It models the standardized
 * Storage contract, owns mutable state per process, and records every read and
 * write without exposing an ambient user browser or persistent profile. */
export function ownedAmbientWorldPrelude(spec: AmbientWorldSpecV1 | AmbientWorldSpecV2, nonce: string): string {
  const configuration = spec.schemaVersion === 2 ? ownedProcessConfigurationPrelude(spec.process.environment) : "";
  if (!Object.keys(spec.globals).length) return configuration;
  const symbol = `resolve.ambient-world.${nonce}`;
  return configuration + `const resolveAmbientSpec=${JSON.stringify(spec)};\n`
    + `const resolveAmbientCalls=[];\n`
    + `const resolveAmbientClone=value=>value===undefined?{$resolveType:"undefined"}:JSON.parse(JSON.stringify(value));\n`
    + `const resolveAmbientStorage=(name,input)=>{const state=new Map(Object.entries(input.entries));const record=(operation,args,result)=>{resolveAmbientCalls.push({path:"$ambient."+name+"."+operation,index:resolveAmbientCalls.length,args:resolveAmbientClone(args),outcome:{kind:"return",value:resolveAmbientClone(result)}});return result};const storage={getItem(key){const normalized=String(key);return record("getItem",[normalized],state.has(normalized)?state.get(normalized):null)},setItem(key,value){const normalizedKey=String(key),normalizedValue=String(value);state.set(normalizedKey,normalizedValue);record("setItem",[normalizedKey,normalizedValue],null)},removeItem(key){const normalized=String(key);state.delete(normalized);record("removeItem",[normalized],null)},clear(){state.clear();record("clear",[],null)},key(index){const normalized=Number(index);return record("key",[normalized],[...state.keys()][normalized]??null)}};Object.defineProperty(storage,"length",{enumerable:true,configurable:false,get(){return record("length",[],state.size)}});return Object.freeze(storage)};\n`
    + `const resolveAmbientWindow={};for(const [name,input] of Object.entries(resolveAmbientSpec.globals)){const value=resolveAmbientStorage(name,input);Object.defineProperty(globalThis,name,{value,writable:false,enumerable:true,configurable:false});Object.defineProperty(resolveAmbientWindow,name,{value,writable:false,enumerable:true,configurable:false})}Object.defineProperty(resolveAmbientWindow,"window",{value:resolveAmbientWindow,writable:false,configurable:false});Object.defineProperty(resolveAmbientWindow,"self",{value:resolveAmbientWindow,writable:false,configurable:false});Object.freeze(resolveAmbientWindow);Object.defineProperty(globalThis,"window",{value:resolveAmbientWindow,writable:false,enumerable:true,configurable:false});Object.defineProperty(globalThis,"self",{value:resolveAmbientWindow,writable:false,enumerable:true,configurable:false});\n`
    + `globalThis[Symbol.for(${JSON.stringify(symbol)})]={calls:resolveAmbientCalls};\n`;
}

export function ambientWorldCallsExpression(nonce: string): string {
  return `globalThis[Symbol.for(${JSON.stringify(`resolve.ambient-world.${nonce}`)})]?.calls ?? []`;
}

function parsed(spec: AmbientWorldSpecV1 | AmbientWorldSpecV2): ParsedAmbientWorld {
  return { spec, canonicalJson: JSON.stringify(spec) };
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
import ts from "typescript";
