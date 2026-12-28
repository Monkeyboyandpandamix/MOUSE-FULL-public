/**
 * Cloud routes (server/routes/cloud.ts) and the cloud sync layer
 * (server/cloudSync.ts) over HTTP through createApp(), with an in-memory fake
 * of the three Firebase services the server uses (Firestore, Realtime
 * Database, Storage) installed on the firebase-admin namespace. No credential
 * is loaded and nothing reaches the network: the fake answers every call, and
 * any outbound HTTP(S) or fetch to a non-loopback host fails the run.
 *
 * Covers: who may reach each cloud route (only system_settings holders; the
 * config write needs user_management), 503 when cloud sync is off, request
 * validation, what is written where (Firestore documents with an actor
 * stamp, RTDB command and telemetry paths), DM visibility in the awareness
 * feed, the media upload / backlog path, sync-all, and the retry queue when
 * Firestore writes fail.
 *
 * Sessions and login lockouts stay local (their own test seams), so turning
 * the fake cloud on does not move them. Passwords are random per run.
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import admin from "firebase-admin";
import { useRouteHarness } from "./support/routeHarness";

// --- Network guard ----------------------------------------------------------
const blocked: string[] = [];
const isLoopback = (host: string) => /^(127\.|localhost$|\[?::1\]?$)/.test(host);
for (const mod of [http, https] as any[]) {
  for (const fn of ["request", "get"]) {
    const real = mod[fn];
    mod[fn] = function (...args: any[]) {
      const a = args[0];
      const host = typeof a === "string" || a instanceof URL ? new URL(String(a)).hostname : String(a?.hostname || a?.host || "");
      if (!isLoopback(host)) {
        blocked.push(`${fn} ${host}`);
        throw new Error(`test network guard: refused ${host}`);
      }
      return real.apply(this, args);
    };
  }
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const host = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url).hostname;
  if (!isLoopback(host)) {
    blocked.push(`fetch ${host}`);
    throw new Error(`test network guard: refused ${host}`);
  }
  return realFetch(input, init);
}) as typeof fetch;

// --- Fake Firebase ----------------------------------------------------------
let cloudOn = false;
let failFirestoreWrites = false;
let failStorage = false;
const docs = new Map<string, Map<string, any>>();
const rtdb = new Map<string, any>();
const objects = new Map<string, { bytes: Buffer; contentType: string }>();
let addSeq = 0;

const coll = (name: string) => {
  if (!docs.has(name)) docs.set(name, new Map());
  return docs.get(name)!;
};
const maybeFail = () => {
  if (failFirestoreWrites) throw new Error("fake Firestore: UNAVAILABLE");
};
const fakeDb = {
  collection(name: string) {
    const c = coll(name);
    const query = (limit = Infinity) => ({
      limit: (n: number) => query(n),
      get: async () => ({
        docs: Array.from(c.entries()).slice(0, limit).map(([id, data]) => ({ id, data: () => structuredClone(data) })),
      }),
    });
    return {
      doc: (id: string) => ({
        set: async (data: any, opts?: { merge?: boolean }) => {
          maybeFail();
          c.set(id, opts?.merge ? { ...(c.get(id) || {}), ...structuredClone(data) } : structuredClone(data));
        },
        get: async () => ({ exists: c.has(id), data: () => structuredClone(c.get(id)) }),
        delete: async () => {
          maybeFail();
          c.delete(id);
        },
      }),
      add: async (data: any) => {
        maybeFail();
        const id = `auto-${++addSeq}`;
        c.set(id, structuredClone(data));
        return { id };
      },
      ...query(),
    };
  },
};
const fakeRtdb = { ref: (p: string) => ({ set: async (v: any) => void rtdb.set(p, structuredClone(v)) }) };
const fakeStorage = {
  bucket: () => ({
    name: "fake-bucket",
    file: (p: string) => ({
      save: async (bytes: Buffer, opts: any) => {
        if (failStorage) throw new Error("fake Storage: 503");
        objects.set(p, { bytes: Buffer.from(bytes), contentType: opts?.contentType });
      },
    }),
  }),
};
const fakeApp = { name: "[DEFAULT]", delete: async () => {} };
// firebase-admin's namespace keeps these on its prototype; own properties shadow them.
Object.defineProperty(admin, "apps", { configurable: true, get: () => (cloudOn ? [fakeApp] : []) });
for (const [k, v] of Object.entries({ app: fakeApp, firestore: fakeDb, database: fakeRtdb, storage: fakeStorage })) {
  Object.defineProperty(admin, k, { configurable: true, value: () => v });
}

const ADMIN_KEY = `ak-${randomBytes(16).toString("hex")}`;
const h = useRouteHarness({ ADMIN_API_KEY: ADMIN_KEY });

before(async () => {
  const { __setSessionDbForTests } = await import("../../server/sessionStore");
  __setSessionDbForTests(null);
  const { __setLockoutDbForTests } = await import("../../server/rateLimit");
  __setLockoutDbForTests(null);
});

beforeEach(() => {
  cloudOn = true;
  failFirestoreWrites = false;
  failStorage = false;
});

after(() => {
  assert.deepEqual(blocked, [], "no request left the machine");
});

async function raw(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(h.base + p, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

test("cloud routes need system_settings: viewers are refused, anonymous callers are 401", async () => {
  const routes: Array<[string, string, unknown?]> = [
    ["POST", "/api/cloud/commands/dispatch", { droneId: "d1", commandType: "rtl" }],
    ["POST", "/api/cloud/commands/c1/ack", { droneId: "d1" }],
    ["GET", "/api/cloud/commands"],
    ["POST", "/api/cloud/telemetry/ingest", { droneId: "d1" }],
    ["GET", "/api/cloud/telemetry/live"],
    ["GET", "/api/cloud/awareness"],
    ["GET", "/api/cloud/admin-dashboard"],
    ["GET", "/api/cloud/config"],
    ["GET", "/api/cloud/status"],
    ["POST", "/api/cloud/test", {}],
    ["POST", "/api/cloud/sync-all", {}],
    ["POST", "/api/cloud/media/upload", { fileName: "a.txt", data: "aGk=" }],
    ["POST", "/api/sync/google", {}],
  ];
  for (const [m, p, body] of routes) {
    const r = await h.call(m, p, { role: "viewer", body });
    assert.equal(r.status, 403, `viewer ${m} ${p}: ${r.text}`);
    assert.equal((await h.call(m, p, { body })).status, 401, `anonymous ${m} ${p}`);
  }
  assert.equal(coll("cloud_commands").size, 0, "nothing was queued by a refused caller");
});

test("an operator (system_settings) may queue a cloud command; it is stamped with the operator", async () => {
  const r = await h.call("POST", "/api/cloud/commands/dispatch", { role: "operator", body: { droneId: "op-drone", commandType: "loiter" } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.command.issuedBy.role, "operator");
  assert.equal(coll("cloud_commands").get(r.json.command.id).__meta.actor.role, "operator");
});

test("the cloud config write needs user_management: the admin API key alone does not open it", async () => {
  const r = await raw("POST", "/api/cloud/config", { authorization: `Bearer ${ADMIN_KEY}` }, { projectId: "x" });
  assert.equal(r.status, 401);
  for (const role of ["operator", "viewer"] as const) {
    assert.equal((await h.call("POST", "/api/cloud/config", { role, body: { projectId: "x" } })).status, 403);
  }
});

test("command dispatch: 503 when cloud sync is off, 400 without drone or type", async () => {
  cloudOn = false;
  const off = await h.call("POST", "/api/cloud/commands/dispatch", { role: "admin", body: { droneId: "d1", commandType: "rtl" } });
  assert.equal(off.status, 503);
  cloudOn = true;
  assert.equal((await h.call("POST", "/api/cloud/commands/dispatch", { role: "admin", body: { commandType: "rtl" } })).status, 400);
  assert.equal((await h.call("POST", "/api/cloud/commands/dispatch", { role: "admin", body: { droneId: "d1" } })).status, 400);
});

test("command dispatch queues the command in Firestore and RTDB with clamped priority and TTL and the issuer", async () => {
  const r = await h.call("POST", "/api/cloud/commands/dispatch", {
    role: "admin",
    body: { droneId: "drone-7", commandType: "RTL", payload: { why: "test" }, priority: 99, ttlSec: 1 },
  });
  assert.equal(r.status, 200, r.text);
  const cmd = r.json.command;
  assert.equal(cmd.commandType, "rtl");
  assert.equal(cmd.priority, 10);
  assert.equal(cmd.ttlSec, 5);
  assert.equal(cmd.status, "queued");
  assert.equal(cmd.issuedBy.role, "admin");
  const stored = coll("cloud_commands").get(cmd.id);
  assert.equal(stored.droneId, "drone-7");
  assert.equal(stored.__meta.actor.role, "admin");
  assert.deepEqual(rtdb.get(`commands/drone-7/${cmd.id}`).payload, { why: "test" });
  assert.ok(Array.from(rtdb.keys()).some((k) => k.startsWith("events/cloud_command/")), "realtime event published");

  const list = await h.call("GET", "/api/cloud/commands?droneId=drone-7&status=queued", { role: "admin" });
  assert.equal(list.status, 200);
  assert.ok(list.json.commands.some((c: any) => c.id === cmd.id));
  const other = await h.call("GET", "/api/cloud/commands?droneId=someone-else", { role: "admin" });
  assert.equal(other.json.total, 0);
});

test("command ack: validates status and drone, and records the acknowledgement", async () => {
  assert.equal((await h.call("POST", "/api/cloud/commands/c-1/ack", { role: "admin", body: { status: "completed" } })).status, 400);
  assert.equal((await h.call("POST", "/api/cloud/commands/c-1/ack", { role: "admin", body: { droneId: "d1", status: "exploded" } })).status, 400);
  cloudOn = false;
  assert.equal((await h.call("POST", "/api/cloud/commands/c-1/ack", { role: "admin", body: { droneId: "d1" } })).status, 503);
  cloudOn = true;
  const r = await h.call("POST", "/api/cloud/commands/c-1/ack", { role: "admin", body: { droneId: "d1", status: "Rejected", result: { reason: "geofence" } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, "rejected");
  assert.equal(coll("cloud_commands").get("c-1").status, "rejected");
  assert.deepEqual(rtdb.get("commands/d1/c-1/ack").result, { reason: "geofence" });
});

test("telemetry ingest stores history and the latest sample per drone; live reads filter by drone", async () => {
  assert.equal((await h.call("POST", "/api/cloud/telemetry/ingest", { role: "admin", body: { telemetry: {} } })).status, 400);
  cloudOn = false;
  assert.equal((await h.call("POST", "/api/cloud/telemetry/ingest", { role: "admin", body: { droneId: "d1" } })).status, 503);
  cloudOn = true;
  for (const [drone, alt] of [["tel-a", 10], ["tel-b", 20], ["tel-a", 15]] as const) {
    const r = await h.call("POST", "/api/cloud/telemetry/ingest", { role: "admin", body: { droneId: drone, telemetry: { alt } } });
    assert.equal(r.status, 200, r.text);
  }
  assert.equal(coll("drone_telemetry_latest").get("tel-a").telemetry.alt, 15);
  assert.equal(rtdb.get("telemetry/tel-b/latest").telemetry.alt, 20);
  const live = await h.call("GET", "/api/cloud/telemetry/live?droneId=tel-a", { role: "admin" });
  assert.equal(live.status, 200);
  assert.ok(live.json.history.length >= 2);
  assert.ok(live.json.history.every((x: any) => x.droneId === "tel-a"));
  assert.deepEqual(live.json.latest.map((x: any) => x.droneId), ["tel-a"]);
});

test("awareness and the admin dashboard read the cloud collections", async () => {
  coll("messages").set("m-shared", { content: "hello", __meta: { visibility: "shared", updatedAt: new Date().toISOString() } });
  coll("messages").set("m-admin", { content: "admins only", __meta: { visibility: "admin" } });
  coll("drones").set("dr-1", { name: "Alpha" });
  const a = await h.call("GET", "/api/cloud/awareness", { role: "admin" });
  assert.equal(a.status, 200, a.text);
  assert.ok(a.json.drones.some((d: any) => d.id === "dr-1"));
  // An admin sees every message, including admin-only ones.
  assert.ok(a.json.messages.some((m: any) => m.id === "m-admin"));
  const d = await h.call("GET", "/api/cloud/admin-dashboard", { role: "admin" });
  assert.equal(d.status, 200);
  for (const k of ["operatorActions", "messages", "flightSessions", "flightLogs", "drones", "diagnostics", "mediaAssets", "missions"]) {
    assert.ok(Array.isArray(d.json[k]), k);
  }
  cloudOn = false;
  const empty = await h.call("GET", "/api/cloud/awareness", { role: "admin" });
  assert.deepEqual(empty.json.drones, [], "no cloud, no documents");
});

test("awareness shows a non-admin shared messages and their own DMs only", async () => {
  const me = (await h.call("GET", "/api/auth/session", { role: "operator" })).json;
  const myId = String(me?.user?.id ?? me?.userId ?? me?.session?.userId ?? "");
  assert.ok(myId, JSON.stringify(me));
  const msgs = coll("messages");
  msgs.clear();
  msgs.set("shared", { content: "all", __meta: { visibility: "shared" } });
  msgs.set("admin-only", { content: "admins", __meta: { visibility: "admin" } });
  msgs.set("dm-to-me", { senderId: "someone", recipientId: myId, __meta: { visibility: "dm" } });
  msgs.set("dm-from-me", { senderId: myId, recipientId: "someone", __meta: { visibility: "dm" } });
  msgs.set("dm-group", { senderId: "x", recipients: [{ type: "user", id: myId }], __meta: { visibility: "dm" } });
  msgs.set("dm-others", { senderId: "x", recipientId: "y", recipients: [{ type: "user", id: "z" }], __meta: { visibility: "dm" } });
  msgs.set("no-meta", { content: "legacy" });
  const r = await h.call("GET", "/api/cloud/awareness", { role: "operator" });
  assert.equal(r.status, 200, r.text);
  const ids = r.json.messages.map((m: any) => m.id).sort();
  assert.deepEqual(ids, ["dm-from-me", "dm-group", "dm-to-me", "no-meta", "shared"]);
  const all = await h.call("GET", "/api/cloud/awareness", { role: "admin" });
  assert.equal(all.json.messages.length, 7);
});

test("public config exposes no server credentials; status and config report what is configured", async () => {
  const pub = await h.call("GET", "/api/cloud/config/public");
  assert.equal(pub.status, 200);
  for (const k of Object.keys(pub.json)) assert.ok(!/serviceAccount/i.test(k), k);
  const cfg = await h.call("GET", "/api/cloud/config", { role: "admin" });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.success, true);
  assert.equal(typeof cfg.json.hasServiceAccountJson, "boolean");
  assert.equal(cfg.json.serviceAccountJson, undefined, "the key itself is never returned");
  const status = await h.call("GET", "/api/cloud/status", { role: "admin" });
  assert.equal(status.status, 200);
  assert.equal(status.json.enabled, true);
  cloudOn = false;
  assert.equal((await h.call("GET", "/api/cloud/status", { role: "admin" })).json.enabled, false);
});

test("the cloud config write refuses a non-string or unsafe service-account path", async () => {
  const notString = await h.call("POST", "/api/cloud/config", { role: "admin", body: { serviceAccountPath: 42 } });
  assert.equal(notString.status, 400);
  assert.match(notString.json.error, /must be a string/);
  const relative = await h.call("POST", "/api/cloud/config", { role: "admin", body: { serviceAccountPath: "../../etc/passwd" } });
  assert.equal(relative.status, 400);
});

test("an admin's cloud config write is saved, applied and probed; the public config then reflects it", async () => {
  const saved = { ...process.env };
  try {
    const r = await h.call("POST", "/api/cloud/config", {
      role: "admin",
      body: { projectId: "test-project", apiKey: "public-web-key", authDomain: "test.example.test", storageBucket: "b" },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.success, true);
    assert.equal(typeof r.json.probe.checkedAt, "string");
    const file = JSON.parse(readFileSync(path.join(h.dataDir, "cloud_runtime_config.json"), "utf-8"));
    assert.equal(file.projectId, "test-project");
    assert.equal(process.env.FIREBASE_PROJECT_ID, "test-project");
    const pub = await h.call("GET", "/api/cloud/config/public");
    assert.equal(pub.json.projectId, "test-project");
    assert.equal(pub.json.apiKey, "public-web-key");
    assert.equal(pub.json.enabled, true);
    const st = await h.call("GET", "/api/cloud/status", { role: "admin" });
    assert.equal(typeof st.json.lastDebugProbeAt, "string", "the probe result is kept for status");
  } finally {
    for (const k of Object.keys(process.env)) if (/^FIREBASE_/.test(k) && !(k in saved)) delete process.env[k];
  }
});

test("the connectivity test probes Firestore, RTDB and Storage and reports each", async () => {
  const ok = await h.call("POST", "/api/cloud/test", { role: "admin", body: {} });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.firestore, true);
  assert.equal(ok.json.realtimeDatabase, true);
  assert.equal(ok.json.storage, true);
  assert.ok(objects.has("_debug/health-probe.txt"));
  cloudOn = false;
  const off = await h.call("POST", "/api/cloud/test", { role: "admin", body: {} });
  assert.equal(off.json.success, false);
  assert.match(off.json.error, /not configured/);
});

test("sync-all refuses without cloud, else uploads the local data files", async () => {
  cloudOn = false;
  const off = await h.call("POST", "/api/cloud/sync-all", { role: "admin", body: {} });
  assert.equal(off.json.success, false);
  cloudOn = true;
  writeFileSync(path.join(h.dataDir, "drones.json"), JSON.stringify([{ id: "sync-drone-1", name: "S1" }, { name: "no id" }]));
  writeFileSync(path.join(h.dataDir, "flight_logs.json"), "{not json");
  const r = await h.call("POST", "/api/cloud/sync-all", { role: "admin", body: {} });
  assert.equal(r.json.success, true, r.text);
  assert.deepEqual(r.json.synced, ["settings", "missions", "waypoints", "drones", "flight_logs"]);
  assert.equal(coll("drones").get("sync-drone-1").name, "S1");
  assert.equal(coll("drones").get("drones-1").name, "no id", "an item without an id gets a positional one");
});

test("media upload: stored in Cloud Storage when it is up, else staged locally and queued in the backlog", async () => {
  assert.equal((await h.call("POST", "/api/cloud/media/upload", { role: "admin", body: { fileName: "x.jpg" } })).status, 400);
  const data = Buffer.from("fake image bytes").toString("base64");
  const up = await h.call("POST", "/api/cloud/media/upload", { role: "admin", body: { fileName: "shot 1.jpg", mimeType: "image/jpeg", data, droneId: "d1" } });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.uploaded, true);
  assert.equal(up.json.asset.type, "photo");
  assert.match(up.json.cloudPath, /^gs:\/\/fake-bucket\/media\/.*shot_1\.jpg$/);
  assert.ok(Array.from(objects.keys()).some((k) => k.endsWith("shot_1.jpg")));

  failStorage = true;
  const down = await h.call("POST", "/api/cloud/media/upload", { role: "admin", body: { fileName: "clip.mp4", mimeType: "video/mp4", data } });
  assert.equal(down.status, 200, down.text);
  assert.equal(down.json.uploaded, false);
  assert.equal(down.json.pending, true);
  assert.equal(down.json.asset.type, "video");
  assert.ok(existsSync(down.json.localFilePath), "staged locally");

  const stillDown = await h.call("POST", "/api/cloud/media/sync-pending", { role: "admin", body: {} });
  assert.equal(stillDown.status, 200);
  assert.equal(stillDown.json.synced, 0);
  failStorage = false;
  const synced = await h.call("POST", "/api/cloud/media/sync-pending", { role: "admin", body: {} });
  assert.ok(synced.json.synced >= 1, synced.text);
  assert.ok(Array.from(objects.keys()).some((k) => k.endsWith("clip.mp4")));
});

test("a failed Firestore write is queued for retry on disk instead of being lost", async () => {
  const queueFile = path.join(h.dataDir, "cloud_pending_queue.json");
  const { getCloudQueueLength } = await import("../../server/cloudRetryQueue");
  const before = getCloudQueueLength();
  failFirestoreWrites = true;
  const r = await h.call("POST", "/api/cloud/commands/dispatch", { role: "admin", body: { droneId: "retry-drone", commandType: "land" } });
  assert.equal(r.status, 200, "the command still reaches RTDB");
  assert.ok(rtdb.has(`commands/retry-drone/${r.json.command.id}`));
  const tel = await h.call("POST", "/api/cloud/telemetry/ingest", { role: "admin", body: { droneId: "retry-drone", telemetry: { alt: 1 } } });
  assert.equal(tel.status, 200);
  assert.equal(getCloudQueueLength(), before + 3, "one sync for the command, one append and one sync for telemetry");
  const queued = JSON.parse(readFileSync(queueFile, "utf-8"));
  const types = queued.slice(-3).map((q: any) => `${q.type}:${q.collection}`);
  assert.deepEqual(types, ["sync:cloud_commands", "append:drone_telemetry", "sync:drone_telemetry_latest"]);
  assert.ok(queued.every((q: any) => q.attempts === 0 && typeof q.queuedAt === "string"));
});
