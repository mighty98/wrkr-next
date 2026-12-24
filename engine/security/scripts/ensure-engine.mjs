#!/usr/bin/env node
// Before the tests: make sure an engine binary exists, so the engine tests run instead of skipping.
// Order: WRKR_SECURITY_BIN, an installed or staged platform package, a local build, wrkr-security on PATH
// (all in lib/binary.mjs); if none is found and cargo is available, build crate/ once (release).
// Without cargo it says so and the engine tests skip, with the reason in their output.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBinary } from "../lib/binary.mjs";

const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const found = findBinary();
if (found) {
  console.log(`ensure-engine: using ${found.bin} (${found.from})`);
  process.exit(0);
}
if (spawnSync("cargo", ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).status !== 0) {
  console.log("ensure-engine: no engine binary and no cargo: the engine tests will skip. Set WRKR_SECURITY_BIN, stage a build (scripts/stage.mjs) or install Rust.");
  process.exit(0);
}
console.log("ensure-engine: building the engine once (cargo build --release) ...");
const r = spawnSync("cargo", ["build", "--release", "--locked", "--manifest-path", path.join(pkg, "crate", "Cargo.toml"), "--bin", "wrkr-security"], { stdio: "inherit", shell: process.platform === "win32" });
process.exit(r.status ?? 1);
