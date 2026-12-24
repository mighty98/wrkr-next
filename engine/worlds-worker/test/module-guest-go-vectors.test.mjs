import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sealBoundaryInventory } from "../../worlds-contracts/src/boundary-inventory.mjs";
import { createControls } from "../../worlds-contracts/src/controls.mjs";
import { admitModuleTierPlan, moduleGuestPlan, sealModuleTierReceipt, validateModuleGuestAudit } from "../../worlds-contracts/src/module-tier.mjs";
import { createModuleAdapterRegistry } from "../../worlds-contracts/src/module-adapter.mjs";
import { goModuleAdapter } from "../src/module-tier/go.mjs";
import { anchor, fileDigest } from "../../worlds-contracts/test/world-fixtures.mjs";

// Opt-in: these build Go programs with the local toolchain, or in Docker
// (golang:1.22-alpine) when no local `go` exists.
const enabled = process.env.WORLDS_MODULE_GUEST_VECTORS === "1";
const skip = enabled ? false : "set WORLDS_MODULE_GUEST_VECTORS=1 to run the Go guest control runtime";
const repository = fileURLToPath(new URL("../../../", import.meta.url));
const controlsSource = fileURLToPath(new URL("../src/instrumentation/go-module-controls/controls.go", import.meta.url));
const runnerDirectory = fileURLToPath(new URL("../src/instrumentation/go-module-controls/vectors/", import.meta.url));
const vectorDirectory = fileURLToPath(new URL("../../worlds-contracts/conformance/control-runtime/", import.meta.url));
const goEnv = { GOTOOLCHAIN: "local", GOWORK: "off", GOFLAGS: "", GO111MODULE: "on" };
const localGo = () => spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;

/**
 * `go run -overlay` in `directory` with `overlay` (target path -> source path)
 * and `env` for the program. Paths are host paths. Docker gets no bind mounts
 * (a VM-backed daemon may not share the temporary directory): the work
 * directory and the repository files it uses are copied in as /work and
 * /work/repo, and /work is copied back after the run.
 */
function goRun({ work, directory, overlay, args = [], env = {} }) {
  if (localGo()) {
    const overlayPath = path.join(work, "overlay.json");
    fs.writeFileSync(overlayPath, JSON.stringify({ Replace: overlay }));
    return spawnSync("go", ["run", `-overlay=${overlayPath}`, ".", ...args], { cwd: directory, encoding: "utf8", env: { ...process.env, ...goEnv, ...env }, timeout: 300_000 });
  }
  const inside = (file) => {
    if (file.startsWith(work)) return path.posix.join("/work", path.relative(work, file));
    if (!file.startsWith(repository)) return file;
    const relative = path.relative(repository, file);
    const copy = path.join(work, "repo", relative);
    if (!fs.existsSync(copy) && fs.existsSync(file)) fs.cpSync(file, copy, { recursive: true });
    return path.posix.join("/work/repo", relative);
  };
  const replace = Object.fromEntries(Object.entries(overlay).map(([target, source]) => [inside(target), inside(source)]));
  const environment = Object.entries({ ...goEnv, ...env }).flatMap(([name, value]) => ["-e", `${name}=${inside(value)}`]);
  const workdir = inside(directory), programArgs = args.map(inside);
  fs.writeFileSync(path.join(work, "overlay.json"), JSON.stringify({ Replace: replace }));
  const created = spawnSync("docker", ["create", "-w", workdir, ...environment, "golang:1.22-alpine", "go", "run", "-overlay=/work/overlay.json", ".", ...programArgs], { encoding: "utf8", timeout: 600_000 });
  if (created.status !== 0) return created;
  const container = created.stdout.trim();
  try {
    const copied = spawnSync("docker", ["cp", `${work}/.`, `${container}:/work`], { encoding: "utf8" });
    if (copied.status !== 0) return copied;
    const result = spawnSync("docker", ["start", "-a", container], { encoding: "utf8", timeout: 600_000 });
    spawnSync("docker", ["cp", `${container}:/work/.`, work], { encoding: "utf8" });
    return result;
  } finally { spawnSync("docker", ["rm", "-f", container], { encoding: "utf8" }); }
}

test("the Go guest control runtime passes every control-runtime conformance vector", { skip, timeout: 900_000 }, () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pw-go-vectors-")));
  try {
    const result = goRun({ work, directory: runnerDirectory, overlay: { [path.join(runnerDirectory, "worldscontrols", "controls.go")]: controlsSource }, args: [vectorDirectory] });
    const vectors = fs.readdirSync(vectorDirectory).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort();
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.deepEqual(result.stdout.split("\n").filter((line) => /^(PASS|FAIL) /u.test(line)), vectors.map((name) => `PASS ${name}`));
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});

const revision = "0123456789abcdef0123456789abcdef01234567";
const moduleAdapter = { id: "go-module", version: "1.0.0", implementationDigest: fileDigest("3"), conformanceDigest: fileDigest("4") };
const candidate = (exportName, line) => ({
  tier: "module", coordinate: { kind: "module", language: "go", importer: "main.go", specifier: "example.com/shop/pay", exportName }, anchors: [anchor("main.go", line)],
  operations: [exportName], capabilities: ["fail", "observe", "respond"], completeness: "exact", openFindings: [],
});

test("a Go program using the guest layer writes an audit that seals into the expected module receipt", { skip, timeout: 900_000 }, () => {
  const inventory = sealBoundaryInventory({
    source: { repository: "github.com/acme/shop", revision }, entry: { path: "main.go", symbol: null }, adapter: moduleAdapter,
    candidates: [candidate("Charge", 9), candidate("Refund", 12)], gaps: [],
  });
  const id = (name) => inventory.candidates.find((item) => item.coordinate.exportName === name).id;
  const controls = { schemaVersion: 1, ports: [
    { id: "payments", kind: "boundary", operations: { Charge: { mode: "sync", outcomes: [{ kind: "return", value: { id: "ch_1" }, committed: true, ticks: 0 }, { kind: "throw", error: "card declined", ambiguity: "clear-failure", ticks: 0 }] } } },
    { id: "refunds", kind: "boundary", operations: { Refund: { mode: "sync", outcomes: [{ kind: "return", value: "not-a-number", committed: true, ticks: 0 }] } } },
  ] };
  const admission = admitModuleTierPlan({
    kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [{ candidateId: id("Charge"), operations: ["Charge"], capabilities: ["respond"], controlId: "payments" }, { candidateId: id("Refund"), operations: ["Refund"], capabilities: ["respond"], controlId: "refunds" }],
    controls, networkModels: [], clock: null, randomSeed: null,
  }, inventory, createModuleAdapterRegistry([{ manifest: goModuleAdapter.manifest, identity: moduleAdapter }]));

  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pw-go-guest-")));
  try {
    const shop = path.join(work, "shop");
    fs.mkdirSync(shop);
    fs.writeFileSync(path.join(shop, "go.mod"), "module example.com/shop\n\ngo 1.22\n");
    fs.writeFileSync(path.join(shop, "main.go"), `package main

import (
	"fmt"

	pw "example.com/shop/worlds_module_controls"
)

type charge struct {
	ID string \`json:"id"\`
}

func main() {
	var c charge
	err := pw.CallInto("payments", "Charge", []any{map[string]any{"amount": 5}}, &c)
	fmt.Println("charge", c.ID, err)
	fmt.Println("declined", pw.CallInto("payments", "Charge", []any{map[string]any{"amount": 6}}, &c))
	fmt.Println("exhausted", pw.CallInto("payments", "Charge", []any{7}, &c) != nil)
	var refunded int
	fmt.Println("refund", pw.CallInto("refunds", "Refund", []any{"r1"}, &refunded) != nil)
	fmt.Println("mode", pw.Mode("payments", "Charge"), pw.Mode("payments", "Missing") == "")
}
`);
    const installer = path.join(work, "zz_install.go");
    fs.writeFileSync(installer, `package worldscontrols

func init() {
	Installed(${JSON.stringify(id("Charge"))}, 1, "call-site-rewrite")
	Installed(${JSON.stringify(id("Refund"))}, 2, "call-site-rewrite")
}
`);
    const planPath = path.join(work, "module-plan.json"), auditPath = path.join(work, "module-audit.json");
    fs.writeFileSync(planPath, JSON.stringify(moduleGuestPlan(admission, inventory)));
    const target = path.join(shop, "worlds_module_controls");
    const result = goRun({ work, directory: shop, overlay: { [path.join(target, "controls.go")]: controlsSource, [path.join(target, "zz_install.go")]: installer },
      env: { WORLDS_MODULE_PLAN: planPath, WORLDS_MODULE_AUDIT: auditPath } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "charge ch_1 <nil>\ndeclined card declined\nexhausted true\nrefund true\nmode sync true\n");

    const guestAudit = JSON.parse(fs.readFileSync(auditPath, "utf8"));
    validateModuleGuestAudit(guestAudit);
    assert.match(guestAudit.guest.runtime, /^go1\./u);
    // The reference runtime answering the same calls; the Go guest adds the
    // decode failure of the refund through the not-applied path.
    const reference = createControls(admission.plan.controls);
    const payments = reference.hydrate({ $control: "payments" }), refunds = reference.hydrate({ $control: "refunds" });
    for (const args of [[{ amount: 5 }], [{ amount: 6 }], [7]]) { try { payments.Charge(...args); } catch { /* the product saw the failure */ } }
    refunds.Refund("r1");
    const audit = reference.audit();
    const refund = audit.events.at(-1);
    audit.unexpected.push({ callSequence: 8, completionSequence: 9, stageId: "execute", causes: [], controlId: "refunds", kind: "boundary", operation: "Refund", attempt: 1, argumentDigest: refund.argumentDigest, error: "controlled outcome could not be applied" });
    assert.deepEqual(guestAudit, {
      kind: "WorldsModuleGuestAudit", version: 1, planDigest: admission.planDigest, guest: { language: "go", mechanism: "build-overlay", runtime: guestAudit.guest.runtime },
      installed: [{ candidateId: id("Charge"), sites: 1, method: "call-site-rewrite" }, { candidateId: id("Refund"), sites: 2, method: "call-site-rewrite" }], refused: [], audit, escapes: [],
    });

    const receipt = sealModuleTierReceipt({ admission, inventory, guestAudit });
    assert.deepEqual(receipt.cuts.map(({ evidenceDigest: _digest, ...cut }) => cut), [
      { candidateId: id("Charge"), mechanism: "build-overlay", basis: "synthetic", calibration: null, installed: true, calls: 2, unused: [], unexpected: [{ operation: "Charge", reason: "control plan exhausted", count: 1 }] },
      { candidateId: id("Refund"), mechanism: "build-overlay", basis: "synthetic", calibration: null, installed: true, calls: 1, unused: [], unexpected: [{ operation: "Refund", reason: "controlled outcome could not be applied", count: 1 }] },
    ]);
    assert.deepEqual(receipt.escapes, []);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
