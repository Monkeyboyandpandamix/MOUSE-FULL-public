/**
 * The cloud retry queue (server/cloudRetryQueue.ts): Firestore writes that
 * failed are kept on disk and replayed by a 5-minute timer once the cloud is
 * reachable. The timer is node:test's mock clock (setInterval only) and
 * Firestore is an in-memory fake on the firebase-admin namespace, so nothing
 * waits five minutes and nothing reaches the network.
 */
import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import admin from "firebase-admin";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-retryq-"));
process.env.DATA_DIR = dataDir;
for (const k of Object.keys(process.env)) if (/^(FIREBASE_|GOOGLE_|GCLOUD_)/.test(k)) delete process.env[k];
const QUEUE_FILE = path.join(dataDir, "cloud_pending_queue.json");
const FIVE_MIN = 5 * 60 * 1000;

let cloudOn = false;
let failWrites = false;
const writes: string[] = [];
const fakeDb = {
  collection: (c: string) => ({
    doc: (id: string) => ({
      set: async () => {
        if (failWrites) throw new Error("UNAVAILABLE");
        writes.push(`set ${c}/${id}`);
      },
      delete: async () => {
        if (failWrites) throw new Error("UNAVAILABLE");
        writes.push(`delete ${c}/${id}`);
      },
    }),
    add: async () => {
      if (failWrites) throw new Error("UNAVAILABLE");
      writes.push(`add ${c}`);
    },
  }),
};
const fakeApp = { name: "[DEFAULT]", delete: async () => {} };
Object.defineProperty(admin, "apps", { configurable: true, get: () => (cloudOn ? [fakeApp] : []) });
for (const [k, v] of Object.entries({ app: fakeApp, firestore: fakeDb })) {
  Object.defineProperty(admin, k, { configurable: true, value: () => v });
}

const old = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
const fresh = new Date().toISOString();
writeFileSync(
  QUEUE_FILE,
  JSON.stringify([
    { id: "q1", type: "sync", collection: "missions", docId: "m1", payload: { name: "a" }, queuedAt: fresh, attempts: 0 },
    { id: "q2", type: "append", collection: "logs", payload: { x: 1 }, queuedAt: fresh, attempts: 2 },
    { id: "q3", type: "delete", collection: "waypoints", docId: "w1", queuedAt: fresh, attempts: 0 },
    { id: "q4", type: "sync", collection: "missions", docId: "too-old", payload: {}, queuedAt: old, attempts: 0 },
    { id: "q5", type: "sync", collection: "missions", payload: { noDocId: true }, queuedAt: fresh, attempts: 0 },
  ]),
);

mock.timers.enable({ apis: ["setInterval"] });
const q = await import("../../server/cloudRetryQueue");
const sync = await import("../../server/cloudSync");

after(() => {
  q.stopCloudRetryQueue();
  mock.timers.reset();
  rmSync(dataDir, { recursive: true, force: true });
});

const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 1000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const onDisk = () => JSON.parse(readFileSync(QUEUE_FILE, "utf-8"));
/** The saved queue, or null while the file is being rewritten (writeFile is not atomic). */
const savedQueue = (): any[] | null => {
  try {
    return onDisk();
  } catch {
    return null;
  }
};
const flushOnce = async (expectWrites: number | null) => {
  const before = writes.length;
  const textBefore = readFileSync(QUEUE_FILE, "utf-8");
  mock.timers.tick(FIVE_MIN);
  if (expectWrites === null) {
    await new Promise((r) => setTimeout(r, 50));
    return;
  }
  // A tick that lands while the previous flush is still saving (flushing=true)
  // is skipped by design, and the real timer simply tries again 5 minutes
  // later. Do the same: tick again until this flush has started. Under load
  // the previous save can take long enough for one tick to be skipped.
  let ticks = 1;
  await until(() => {
    if (writes.length === before && ticks % 20 === 0) mock.timers.tick(FIVE_MIN);
    ticks++;
    const text = readFileSync(QUEUE_FILE, "utf-8");
    return writes.length - before >= expectWrites && text !== textBefore && savedQueue() !== null;
  }, "the flush");
};

test("on start the saved queue is loaded from disk", async () => {
  q.startCloudRetryQueue();
  q.startCloudRetryQueue(); // a second start is a no-op
  await until(() => q.getCloudQueueLength() === 5, "the queue to load");
});

test("with the cloud off the timer leaves the queue alone", async () => {
  cloudOn = false;
  await flushOnce(null);
  assert.equal(q.getCloudQueueLength(), 5);
  assert.deepEqual(writes, []);
});

test("a failing cloud keeps every item and counts the attempt", async () => {
  cloudOn = true;
  failWrites = true;
  const before = readFileSync(QUEUE_FILE, "utf-8");
  mock.timers.tick(FIVE_MIN);
  // Wait for the complete file, not the first bytes of the rewrite.
  await until(() => readFileSync(QUEUE_FILE, "utf-8") !== before && savedQueue()?.find((i: any) => i.id === "q2")?.attempts === 3, "the queue to be saved");
  const saved = onDisk();
  // the expired item is dropped even on a failed flush; the malformed one stays as is
  assert.deepEqual(saved.map((i: any) => i.id).sort(), ["q1", "q2", "q3", "q5"]);
  assert.equal(saved.find((i: any) => i.id === "q2").attempts, 3);
  assert.equal(saved.find((i: any) => i.id === "q1").attempts, 1);
  assert.equal(saved.find((i: any) => i.id === "q5").attempts, 0);
  assert.deepEqual(writes, []);
});

test("once the cloud is back each queued write is replayed in order and removed", async () => {
  failWrites = false;
  await flushOnce(3);
  assert.deepEqual(writes, ["set missions/m1", "add logs", "delete waypoints/w1"]);
  assert.deepEqual(onDisk().map((i: any) => i.id), ["q5"], "only the item that cannot be replayed is left");
  assert.equal(q.getCloudQueueLength(), 1);
});

test("a write that fails now is queued (sync, append and delete) and replayed later", async () => {
  failWrites = true;
  await sync.syncCloudDocument("drones", "d1", { name: "x" });
  await sync.appendCloudDocument("events", { e: 1 });
  await sync.deleteCloudDocument("drones", "d2");
  const types = onDisk().slice(-3).map((i: any) => `${i.type}:${i.collection}:${i.docId ?? ""}`);
  assert.deepEqual(types, ["sync:drones:d1", "append:events:", "delete:drones:d2"]);
  failWrites = false;
  writes.length = 0;
  await flushOnce(3);
  assert.deepEqual(writes, ["set drones/d1", "add events", "delete drones/d2"]);
});

test("after stop the timer no longer flushes", async () => {
  q.stopCloudRetryQueue();
  q.stopCloudRetryQueue();
  failWrites = true;
  await sync.syncCloudDocument("drones", "late", {});
  failWrites = false;
  writes.length = 0;
  await flushOnce(null);
  assert.deepEqual(writes, []);
  assert.ok(onDisk().some((i: any) => i.docId === "late"));
});

test("cloud writes with no cloud configured are no-ops, and reads are empty", async () => {
  cloudOn = false;
  writes.length = 0;
  await sync.syncCloudDocument("drones", "x", {});
  await sync.publishCloudRealtime("ch", {});
  assert.deepEqual(await sync.getRecentCloudDocs("drones"), []);
  assert.deepEqual(writes, []);
  const up = await sync.uploadCloudStorageObject("a/b.txt", Buffer.from("x"));
  assert.equal(up.ok, false);
  assert.match(String(up.error), /unavailable/);
});
