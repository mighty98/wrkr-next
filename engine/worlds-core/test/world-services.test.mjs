import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WorldServices } from "../src/core/world-services.mjs";
test(
  "real browser case persists matched screenshots, trace and assertion while retaining actor context",
  { skip: !process.env.WORLDS_REAL_BROWSER && 'Set WORLDS_REAL_BROWSER=1 with an installed Chromium', timeout: 60000 },
  async (t) => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pw-browser-case-"),
    );
    const server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(
        "<button onclick=\"document.querySelector('#value').textContent='done'\">Change</button><p id=\"value\">ready</p>",
      );
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const id = "w-browsercase",
      claim = {
        id: "visible-change",
        requiresCapabilities: ["ui"],
        requiredEvidenceKinds: ["assertion", "screenshot", "browser-trace"],
      };
    let destroyed = false;
    const runtime = {
      redactors: new Map(),
      get: () => ({
        id,
        status: destroyed ? "destroyed" : "ready",
        expiresAt: Date.now() + 60000,
        plan: {
          digest: "sha256:" + "a".repeat(64),
          components: [
            {
              id: "web",
              provides: ["ui"],
              ports: [{ name: "http", containerPort: 80 }],
            },
          ],
          claims: [claim],
        },
        endpoints: {
          web: { http: { host: "127.0.0.1", port: server.address().port } },
        },
        ...(destroyed ? { cleanup: { verified: true } } : {}),
      }),
      destroy: async () => {
        destroyed = true;
        return runtime.get();
      },
      capabilities: () => ({ backend: "local-protocol-fixture" }),
    };
    const services = new WorldServices({
      runtime,
      directory,
      browserLaunchOptions: { channel: "chrome" },
    });
    t.after(async () => {
      await services.close();
      await new Promise((r) => server.close(r));
      fs.rmSync(directory, { recursive: true, force: true });
    });
    await services.browserAction(id, {
      actorId: "user",
      action: { type: "create" },
    });
    const result = await services.browserCase(id, {
      caseId: "change",
      claimIds: [claim.id],
      actorId: "user",
      commands: [
        { type: "goto", url: `http://127.0.0.1:${server.address().port}` },
        { type: "click", selector: "button" },
      ],
      expect: { selector: "#value", textIncludes: "done" },
    });
    assert.equal(result.status, "passed");
    assert.equal(
      (
        await services.browserAction(id, {
          actorId: "user",
          action: { type: "text", selector: "#value" },
        })
      ).text,
      "done",
    );
    const store = services.store(id);
    assert.equal(
      store.artifacts.filter((a) => a.kind === "screenshot").length,
      2,
    );
    assert.equal(
      store.artifacts.filter((a) => a.kind === "browser-trace").length,
      1,
    );
    await services.teardown(id);
    const final = services.seal(id);
    assert.equal(final.verdicts[0].status, "proven");
    assert.equal(final.completion, "completed");
  },
);

test("browser cleanup failure still attempts OCI destruction and supplies failed external-cleanup evidence", async (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "pw-service-cleanup-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let supplied;
  const runtime = {
    destroy: async (_id, options) => {
      supplied = options.additionalCleanup;
      throw new Error("Resource residue remains");
    },
  };
  const services = new WorldServices({ runtime, directory });
  services.browser.destroyWorld = async () => ({ destroyed: false });
  let boundAttempted = false;
  services.cellBrowsers.set("w-case", {
    plane: {
      destroyWorld: async () => {
        boundAttempted = true;
        throw new Error("transient failure");
      },
      close: async () => {},
    },
  });
  await assert.rejects(services.teardown("w-case"), /Resource residue/);
  assert.equal(boundAttempted, true);
  assert.equal(supplied.verified, false);
  assert.equal(supplied.browserErrors.length, 2);
  await services.close();
});

test("service shutdown closes other browsers and evidence writers even if one browser fails", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pw-service-close-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const services = new WorldServices({ runtime: {}, directory });
  const close = services.browser.close.bind(services.browser);
  services.browser.close = async () => {
    await close();
    throw new Error("browser cleanup failure");
  };
  let planeClosed = false,
    storeClosed = false;
  services.cellBrowsers.set("other", {
    plane: {
      close: async () => {
        planeClosed = true;
      },
    },
  });
  services.stores.set("other", {
    close: () => {
      storeClosed = true;
    },
  });
  await assert.rejects(services.close(), /World service cleanup/);
  assert.equal(planeClosed, true);
  assert.equal(storeClosed, true);
  assert.equal(services.stores.size, 0);
});

test("a fresh service instance cannot clear a persisted failed browser cleanup using an empty actor map", async (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "pw-service-recovery-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let cleanup = {
    additionalCleanup: { verified: false, sessionId: "prior-process" },
  };
  const runtime = {
    get: () => ({ cleanup }),
    destroy: async (_id, options) => {
      cleanup = options;
      return { cleanup };
    },
  };
  const services = new WorldServices({ runtime, directory });
  await services.teardown("w-old");
  assert.equal(cleanup.additionalCleanup.verified, false);
  assert.equal(cleanup.additionalCleanup.recoveryRequired, true);
  await services.teardown("w-old");
  assert.equal(cleanup.additionalCleanup.verified, false);
  await services.close();
});

test('stalled browser cleanup reaches runtime destruction with an unverified obligation and supports explicit retry', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-service-stall-'));
  let release, supplied;
  const gate = new Promise(resolve => { release = resolve; });
  const runtime = { destroy: async (_id, options) => { supplied = options.additionalCleanup; return { cleanup: { additionalCleanup: supplied, verified: supplied.verified } }; } };
  const services = new WorldServices({ runtime, directory });
  services.browser.cleanupTimeoutMs = 25;
  services.browser.pending.set('w-stall/actor', gate);
  t.after(async () => { release(); services.browser.pending.clear(); await services.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const failed = await services.teardown('w-stall');
  assert.equal(failed.cleanup.verified, false);
  assert.match(supplied.browserErrors[0], /timed out; cleanup unverified/);
  assert.equal(services.browser.pending.size, 1);
  release(); services.browser.pending.clear();
  const retried = await services.teardown('w-stall');
  assert.equal(retried.cleanup.verified, true);
});
