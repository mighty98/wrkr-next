#!/usr/bin/env node
// Before the tests: the engine they test is the one of this source. With cargo here it is built from crate/ (release;
// quick when nothing changed), unless WRKR_SECURITY_BIN names one. Without cargo an installed platform package does
// (lib/binary.mjs): it is as old as its release, so a test of something newer skips and says so. With neither, the
// engine tests skip, with the reason in their output.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBinary } from "../lib/binary.mjs";

const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const found = findBinary();
const using = () => { console.log(`ensure-engine: using ${found.bin} (${found.from})`); process.exit(0); };
if (process.env.WRKR_SECURITY_BIN) using();
if (spawnSync("cargo", ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).status !== 0) {
  if (found) using();
  console.log("ensure-engine: no engine binary and no cargo: the engine tests will skip. Set WRKR_SECURITY_BIN, stage a build (scripts/stage.mjs) or install Rust.");
  process.exit(0);
}
console.log("ensure-engine: building the engine of this source (cargo build --release) ...");
const r = spawnSync("cargo", ["build", "--release", "--locked", "--manifest-path", path.join(pkg, "crate", "Cargo.toml"), "--bin", "wrkr-security"], { stdio: "inherit", shell: process.platform === "win32" });
process.exit(r.status ?? 1);
