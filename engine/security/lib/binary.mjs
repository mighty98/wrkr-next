// Where the engine binary is: WRKR_SECURITY_BIN, then the one built from this source, in a checkout that has one,
// then the prebuilt platform package (@thewrkr/security-<os>-<cpu>, an optional dependency), then a local build
// (dist/), then wrkr-security on PATH. No Rust needed when the platform package is installed.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ours } from "../../secrets/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const EXE = process.platform === "win32" ? "wrkr-security.exe" : "wrkr-security";
export const PLATFORM_PACKAGE = `@thewrkr/security-${process.platform}-${process.arch}`;
const SUPPORTED = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"];

export function findBinary() {
  if (process.env.WRKR_SECURITY_BIN) return { bin: process.env.WRKR_SECURITY_BIN, from: "WRKR_SECURITY_BIN" };
  // a checkout's own `cargo build --release` in crate/ (scripts/ensure-engine.mjs makes one; no package ships it). It
  // comes before the published package, which is as old as the last release and may not know what this source does.
  const built = path.join(here, "..", "crate", "target", "release", EXE);
  if (fs.existsSync(built)) return { bin: built, from: "crate/target" };
  try {
    const dir = path.dirname(require.resolve(`${PLATFORM_PACKAGE}/package.json`));
    const bin = path.join(dir, "bin", EXE);
    if (fs.existsSync(bin)) return { bin, from: PLATFORM_PACKAGE };
  } catch {
    /* not installed on this platform */
  }
  const local = path.join(here, "..", "dist", `${process.platform}-${process.arch}`, EXE);
  if (fs.existsSync(local)) return { bin: local, from: "dist" };
  // this repository's layout: packages/security/platforms/security-<os>-<cpu>/bin (staged by scripts/stage.mjs)
  const staged = path.join(here, "..", "platforms", `security-${process.platform}-${process.arch}`, "bin", EXE);
  if (fs.existsSync(staged)) return { bin: staged, from: "staged" };
  const which = spawnSync(process.platform === "win32" ? "where" : "which", ["wrkr-security"], { encoding: "utf8" });
  if (which.status === 0) {
    // skip npm's own shims for this package (they point back at this wrapper)
    const hit = which.stdout.split(/\r?\n/).map((s) => s.trim()).find((p) => p && !/node_modules[\\/]\.bin|[\\/]npm[\\/]wrkr-security(\.cmd|\.ps1)?$|\.cmd$|\.ps1$/i.test(p) && !isWrapper(p));
    if (hit) return { bin: hit, from: "PATH" };
  }
  return null;
}

function isWrapper(p) {
  try {
    return fs.readFileSync(p, { encoding: "utf8", flag: "r" }).slice(0, 200).includes("thewrkr-security");
  } catch {
    return false;
  }
}

export function notFoundMessage() {
  const key = `${process.platform}-${process.arch}`;
  return ours(SUPPORTED.includes(key)
    ? `The wrkr security engine for ${key} is missing: the optional package ${PLATFORM_PACKAGE} was not installed (npm was run with --no-optional or --omit=optional?). Install thewrkr again without that option, or set WRKR_SECURITY_BIN to the binary.`
    : `There is no prebuilt wrkr security engine for ${key} yet (prebuilt: ${SUPPORTED.join(", ")}). Build it with \`cargo install --git https://github.com/thewrkr/wrkr wrkr-security\` and put it on PATH, or set WRKR_SECURITY_BIN.`);
}
