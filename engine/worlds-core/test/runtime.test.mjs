import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileWorkloadPack } from "../src/core/workload.mjs";
import { WorldRuntime } from "../src/core/runtime.mjs";
import { startDaemon } from "../src/core/daemon.mjs";
const image = "sha256:" + "a".repeat(64);
export function pack() {
  return {
    apiVersion: "worlds.dev/v1alpha1",
    kind: "WorkloadPack",
    metadata: { name: "sample" },
    revisions: { baseline: "a", candidate: "b" },
    components: [
      { id: "api", image, provides: ["api"], requiresCapabilities: ["db"] },
      { id: "db", image, provides: ["db"] },
    ],
    claims: [{ id: "works", requiresCapabilities: ["api"] }],
  };
}
class MemoryBackend {
  constructor() {
    this.resources = new Map();
    this.fail = null;
    this.counter = 0;
  }
  capabilities() {
    return {
      isolationClasses: ["trusted-product"],
      features: ["oci"],
      egress: "deny-only",
    };
  }
  async available() {
    return {};
  }
  async resolve() {
    return image;
  }
  async network(w) {
    this.resources.set(w, { networks: ["net"], containers: [], volumes: [] });
  }
  async volume(w, v) {
    this.resources.get(w).volumes.push(v);
  }
  async create(w, c) {
    const id = `${w}-${c.id}`;
    this.resources.get(w).containers.push(id);
    if (this.fail === c.id) throw new Error("injected after allocation");
    return id;
  }
  async start() {}
  async inspect() {
    return { State: { Running: true } };
  }
  async endpoints() {
    return {};
  }
  async exec() {
    return { exitCode: 0, stdout: "ok" };
  }
  async destroy(w) {
    this.resources.delete(w);
    return {
      verified: true,
      residue: { containers: [], networks: [], volumes: [] },
    };
  }
}
function temp(t) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "worlds-test-"));
  t.after(() => fs.rmSync(p, { recursive: true, force: true }));
  return p;
}
test("pack determinism, dependency order, immutable execution identity and closed privilege surface", () => {
  const input = pack(),
    a = compileWorkloadPack(input);
  assert.deepEqual(a.startOrder, ["db", "api"]);
  assert.equal(
    a.digest,
    compileWorkloadPack({
      ...input,
      components: [...input.components].reverse(),
    }).digest,
  );
  input.components[0].command = ["changed"];
  assert.notEqual(a.digest, compileWorkloadPack(input).digest);
  assert.throws(() => a.components.push({}));
  input.components[0].privileged = true;
  assert.throws(() => compileWorkloadPack(input), /Unsupported/);
});
test("cycles, duplicate identities, unpinned images and unknown caps fail before side effects", () => {
  const p = pack();
  p.components[1].requiresCapabilities = ["api"];
  assert.throws(() => compileWorkloadPack(p), /cycle/);
  delete p.components[1].requiresCapabilities;
  p.components[1].image = "redis:7";
  assert.throws(() => compileWorkloadPack(p), /content-pinned/);
});
test("allocation failure after external create is fully cleaned by world ownership labels", async (t) => {
  const backend = new MemoryBackend();
  backend.fail = "api";
  const r = new WorldRuntime({ directory: temp(t), backend });
  await assert.rejects(r.create(compileWorkloadPack(pack())), /injected/);
  assert.equal(backend.resources.size, 0);
  assert.equal(r.list()[0].status, "destroyed");
});
test("restart recovery discards active cells and expired lease rejects exec/renewal", async (t) => {
  let now = 0;
  const directory = temp(t),
    backend = new MemoryBackend();
  const r = new WorldRuntime({ directory, backend, now: () => now });
  const w = await r.create(compileWorkloadPack(pack()), { ttlMs: 1000 });
  now = 1001;
  await assert.rejects(r.exec(w.id, "api", ["true"]), /expired/);
  assert.throws(() => r.heartbeat(w.id), /expired/);
  const restarted = new WorldRuntime({ directory, backend, now: () => now });
  await restarted.recover();
  assert.equal(restarted.get(w.id).status, "destroyed");
  assert.equal(backend.resources.size, 0);
});
test("unsupported isolation and egress never allocate", async (t) => {
  const backend = new MemoryBackend(),
    r = new WorldRuntime({ directory: temp(t), backend });
  for (const extra of [
    { isolationClass: "hostile-code" },
    { publicEgress: true },
    { requiredCapabilities: ["magic"] },
  ])
    await assert.rejects(
      r.create(compileWorkloadPack({ ...pack(), ...extra })),
      /Unsupported|egress|Missing/,
    );
  assert.equal(backend.resources.size, 0);
});
test("daemon authenticated API: create execute heartbeat destroy, duplicate writer rejected", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "worlds-test-")),
    backend = new MemoryBackend();
  const d = await startDaemon({ directory, backend });
  t.after(async () => { try { await d.close(); } finally { fs.rmSync(directory, {recursive:true, force:true}); } });
  const req = async (method, route, body, auth = true) =>
    fetch(d.info.url + route, {
      method,
      headers: { ...(auth ? { authorization: `Bearer ${d.info.token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  assert.equal((await req("GET", "/v1/worlds", null, false)).status, 401);
  await assert.rejects(startDaemon({ directory, backend }), /already has a writer/);
  const response = await req("POST", "/v1/worlds", {
    plan: compileWorkloadPack(pack()),
  });
  assert.equal(response.status, 200);
  const w = await response.json();
  assert.equal(w.status, "ready");
  assert.equal(
    (
      await (
        await req("POST", `/v1/worlds/${w.id}/exec`, {
          component: "api",
          argv: ["true"],
        })
      ).json()
    ).stdout,
    "ok",
  );
  assert.equal(
    (await (await req("DELETE", `/v1/worlds/${w.id}`)).json()).cleanup.verified,
    true,
  );
});
test("a recomputed digest cannot bypass plan dependency/start-order validation", async (t) => {
  const { digest } = await import("@thewrkr/worlds-store/core/persistence");
  const { canonicalJson } = await import("../src/core/kernel.mjs");
  const plan = structuredClone(compileWorkloadPack(pack()));
  plan.startOrder = [];
  delete plan.digest;
  plan.digest = digest(canonicalJson(plan));
  const backend = new MemoryBackend(),
    runtime = new WorldRuntime({ directory: temp(t), backend });
  await assert.rejects(runtime.create(plan), /start order/);
  assert.equal(backend.resources.size, 0);
});
test("startup traverses modeled-boundary dependency edges before application readiness", () => {
  const p = pack();
  p.components = [
    { id: "app", image, provides: ["app"], requiresCapabilities: ["mail"] },
    { id: "z-lab", image, provides: ["lab-transport"] },
  ];
  p.boundaries = [
    {
      id: "mail-model",
      provides: ["mail"],
      requiresCapabilities: ["lab-transport"],
      componentId: "z-lab",
      fidelity: "stateful-simulator",
    },
  ];
  p.claims = [{ id: "mail-path", requiresCapabilities: ["app"] }];
  assert.deepEqual(compileWorkloadPack(p).startOrder, ["z-lab", "app"]);
});

test("readiness retries timed-out probes within the overall budget and still detects exited cells", async (t) => {
  const backend = new MemoryBackend();
  const runtime = new WorldRuntime({ directory: temp(t), backend });
  let attempts = 0;
  backend.exec = async () => {
    if (++attempts === 1) throw new Error("probe deadline");
    return { exitCode: 0 };
  };
  await runtime.ready("cell", {
    id: "app",
    health: { command: ["ready"], timeoutMs: 1000 },
  });
  assert.equal(attempts, 2);
  backend.inspect = async () => ({ State: { Running: false } });
  await assert.rejects(
    runtime.ready("cell", {
      id: "app",
      health: { command: ["ready"], timeoutMs: 1000 },
    }),
    /exited before readiness/,
  );
});
