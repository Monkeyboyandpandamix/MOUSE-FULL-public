/**
 * Server robustness: async route errors, atomic files, the damaged account
 * file, the bounded offline-sync memory and the plugin tool environment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { forwardAsyncErrors } from "../../server/asyncErrors";
import { writeFileAtomicSync } from "../../server/atomicFile";
import { pluginToolEnv } from "../../server/pluginToolRunner";

async function withServer(app: express.Express, run: (base: string) => Promise<void>) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("a rejected async route handler reaches the error handler instead of hanging", async () => {
  const app = express();
  forwardAsyncErrors(app);
  app.set("answer", 42);
  assert.equal(app.get("answer"), 42, "app.get(setting) still reads settings");
  app.use(async (_req, _res, next) => next());
  app.get("/boom", async () => {
    throw new Error("internal detail");
  });
  app.get("/ok", async (_req, res) => {
    res.json({ ok: true });
  });
  const sub = express();
  sub.get("/ping", (_req, res) => res.json({ mountpath: sub.mountpath }));
  app.use("/sub", sub);
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });

  await withServer(app, async (base) => {
    const boom = await fetch(`${base}/boom`, { signal: AbortSignal.timeout(5000) });
    assert.equal(boom.status, 500);
    assert.equal((await boom.json()).error, "internal detail");
    const ok = await fetch(`${base}/ok`);
    assert.deepEqual(await ok.json(), { ok: true });
    const ping = await fetch(`${base}/sub/ping`);
    assert.deepEqual(await ping.json(), { mountpath: "/sub" }, "a mounted sub-app is left as it was");
  });
});

test("writeFileAtomicSync replaces the file and leaves no temporary file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mouse-atomic-"));
  const file = path.join(dir, "x.json");
  writeFileSync(file, "old");
  writeFileAtomicSync(file, "new");
  assert.equal(readFileSync(file, "utf-8"), "new");
  assert.deepEqual(readdirSync(dir), ["x.json"]);
});

test("a damaged account file is refused, never overwritten with a shorter list", async () => {
  const { resolveDataDir } = await import("../../server/dataDir");
  const { listAuthUsers, createAuthUser, AuthStoreDamagedError } = await import("../../server/authStore");
  const file = path.join(resolveDataDir(), "auth_users.json");
  listAuthUsers(); // creates the bootstrap accounts
  assert.ok(existsSync(file));
  const damaged = '[{"id":"u1","username":"admin"'; // cut off mid-write
  writeFileSync(file, damaged);
  assert.throws(() => listAuthUsers(), AuthStoreDamagedError);
  assert.throws(
    () => createAuthUser({ username: "newpilot", fullName: "New", password: "Correct-Horse-9-Battery", role: "viewer", enabled: true }),
    AuthStoreDamagedError,
  );
  assert.equal(readFileSync(file, "utf-8"), damaged, "the damaged file is left for the administrator to restore");
});

test("offline sync remembers only the most recent results", async () => {
  const { OfflineSyncIdempotencyStore, MAX_REMEMBERED_SYNC_RESULTS } = await import("../../server/offlineSyncIdempotency");
  const store = new OfflineSyncIdempotencyStore();
  for (let i = 0; i <= MAX_REMEMBERED_SYNC_RESULTS; i++) store.set(`id-${i}`, { status: "synced" });
  assert.equal(store.get("id-0"), null, "the oldest result is forgotten");
  assert.deepEqual(store.get("id-1"), { status: "synced" });
  assert.deepEqual(store.get(`id-${MAX_REMEMBERED_SYNC_RESULTS}`), { status: "synced" });
});

test("plugin tools do not inherit the server's secrets", () => {
  const env = pluginToolEnv({
    PATH: "/usr/bin",
    LANG: "en_US.UTF-8",
    PYTHON_PATH: "/usr/bin/python3",
    SESSION_SECRET: "s",
    GOOGLE_CLIENT_SECRET: "g",
    FIREBASE_SERVICE_ACCOUNT_JSON: "{}",
    MOUSE_MAVLINK_SIGNING_KEY: "k",
    OPENAIP_API_KEY: "a",
    DEFAULT_ADMIN_PASSWORD: "p",
    AIRSPACE_AUTH_CODES: "c",
    DATABASE_URL: "postgres://u:p@h/db",
  });
  assert.deepEqual(Object.keys(env).sort(), ["LANG", "PATH", "PYTHON_PATH"]);
});
