import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDaemon } from "../src/core/daemon.mjs";
import { compileWorkloadPack } from "../src/core/workload.mjs";

test("idle SSE subscription establishes before allocation, streams ordered lifecycle events and resumes by cursor", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pw-events-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const image = "sha256:" + "a".repeat(64);
  const backend = {
    capabilities: () => ({
      isolationClasses: ["trusted-product"],
      features: [],
    }),
    available: async () => ({}),
    resolve: async () => image,
    network: async () => {},
    create: async () => "cell",
    start: async () => {},
    inspect: async () => ({ State: { Running: true } }),
    endpoints: async () => ({}),
    destroy: async () => ({
      verified: true,
      residue: { containers: [], networks: [], volumes: [] },
    }),
  };
  const daemon = await startDaemon({ directory, backend });
  t.after(() => daemon.close());
  const headers = { authorization: `Bearer ${daemon.info.token}` };
  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await fetch(daemon.info.url + "/v1/events", {
    headers: { ...headers, accept: "text/event-stream" },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const plan = compileWorkloadPack({
    apiVersion: "worlds.dev/v1alpha1",
    kind: "WorkloadPack",
    metadata: { name: "events" },
    revisions: { baseline: "a", candidate: "a" },
    components: [{ id: "app", image, provides: ["app"] }],
    claims: [{ id: "ready", requiresCapabilities: ["app"] }],
  });
  const created = await fetch(daemon.info.url + "/v1/worlds", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ plan }),
  });
  assert.equal(created.status, 200);
  const world = await created.json();
  let text = "";
  while (!text.includes("world.ready")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += new TextDecoder().decode(chunk.value);
  }
  const events = text
    .split("\n")
    .filter((x) => x.startsWith("data: "))
    .map((x) => JSON.parse(x.slice(6)));
  assert.ok(events.length >= 2);
  assert.ok(events.every((e) => e.worldId === world.id));
  assert.deepEqual(
    events.map((e) => e.sequence),
    [...events.map((e) => e.sequence)].sort((a, b) => a - b),
  );
  const last = events.at(-1).sequence;
  const backlog = await (
    await fetch(daemon.info.url + "/v1/events?after=" + last, { headers })
  ).json();
  assert.equal(backlog.events.length, 0);
  await reader.cancel();
  abort.abort();
  await daemon.close();
});
