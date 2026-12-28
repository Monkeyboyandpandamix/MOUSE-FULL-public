/**
 * DB-RMW: the SQLite store's update methods read a row and write all of its
 * columns back. Without a transaction around that, two writers editing
 * different fields of one row could each read the old row, and the second
 * write put the first writer's field back to its old value. The update
 * methods now run as IMMEDIATE transactions (server/storage/dbStorage.ts).
 *
 * Two cases: overlapping updates in one process (the old code awaited between
 * its read and its write, so this alone lost a field every time), and two
 * processes with their own connections to one database file.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-db-rmw-"));
process.env.DATA_DIR = dataDir;
delete process.env.USE_DB;

const { DbStorage } = await import("../../server/storage/dbStorage");
const { closeDb } = await import("../../server/db/client");
const store = new DbStorage(); // creates and migrates the database before any child opens it
const worker = path.join(import.meta.dirname, "helpers/dbWorker.ts");

after(() => {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const mission = () => store.createMission({ name: "M", description: "d0", status: "planned", homeLatitude: 29.7, homeLongitude: -95.4, homeAltitude: 0 } as any);

test("overlapping updates of different fields of one mission both survive", async () => {
  const m = await mission();
  await Promise.all([store.updateMission(m.id, { name: "renamed" }), store.updateMission(m.id, { description: "new notes" })]);
  const got = await store.getMission(m.id);
  assert.equal(got?.name, "renamed");
  assert.equal(got?.description, "new notes");
});

test("overlapping updates of drones, waypoints, flight sessions, media and backlog keep both fields", async () => {
  const drone = await store.createDrone({ name: "D", callsign: `D-${Date.now()}`, model: "X" } as any);
  await Promise.all([store.updateDrone(drone.id, { name: "D2" } as any), store.updateDrone(drone.id, { maxAltitude: 90 } as any)]);
  const d = await store.getDrone(drone.id);
  assert.equal(d?.name, "D2");
  assert.equal(d?.maxAltitude, 90);

  const m = await mission();
  const wp = await store.createWaypoint({ missionId: m.id, order: 1, latitude: 29.7, longitude: -95.4, altitude: 30 } as any);
  await Promise.all([store.updateWaypoint(wp.id, { altitude: 45 }), store.updateWaypoint(wp.id, { action: "hover" } as any)]);
  const [w] = await store.getWaypointsByMission(m.id);
  assert.equal(w.altitude, 45);
  assert.equal(w.action, "hover");

  const fs = await store.createFlightSession({ startTime: new Date().toISOString(), status: "active" } as any);
  await Promise.all([store.updateFlightSession(fs.id, { notes: "gusty" } as any), store.updateFlightSession(fs.id, { pilotName: "P" } as any)]);
  const s = await store.getFlightSession(fs.id);
  assert.equal(s?.notes, "gusty");
  assert.equal(s?.pilotName, "P");
  // Ending a session keeps fields another writer set at the same moment.
  await Promise.all([store.endFlightSession(fs.id, { maxAltitude: 60 }), store.updateFlightSession(fs.id, { rating: 4 } as any)]);
  const ended = await store.getFlightSession(fs.id);
  assert.equal(ended?.status, "completed");
  assert.equal(ended?.maxAltitude, 60);
  assert.equal(ended?.rating, 4);
  assert.equal(ended?.notes, "gusty");

  const asset = await store.createMediaAsset({ type: "photo", filename: "a.jpg", mimeType: "image/jpeg", capturedAt: new Date().toISOString() } as any);
  await Promise.all([store.updateMediaAsset(asset.id, { driveLink: "https://example.invalid/x" } as any), store.updateMediaAsset(asset.id, { heading: 90 } as any)]);
  const a = await store.getMediaAsset(asset.id);
  assert.equal(a?.driveLink, "https://example.invalid/x");
  assert.equal(a?.heading, 90);

  const item = await store.createBacklogItem({ dataType: "telemetry", data: { x: 1 }, recordedAt: new Date().toISOString() } as any);
  await Promise.all([store.updateBacklogItem(item.id, { syncAttempts: 3 } as any), store.updateBacklogItem(item.id, { syncError: "offline" } as any)]);
  const b = await store.getBacklogItem(item.id);
  assert.equal(b?.syncAttempts, 3);
  assert.equal(b?.syncError, "offline");
});

test("camera settings: two first writes for one drone create one row with both fields", async () => {
  const droneId = `cam-${Date.now()}`;
  await Promise.all([
    store.updateCameraSettings({ lens: "12mm" } as any, droneId),
    store.updateCameraSettings({ streamUrl: "rtsp://192.0.2.1/live" } as any, droneId),
  ]);
  const c = await store.getCameraSettings(droneId);
  assert.equal(c?.lens, "12mm");
  assert.equal(c?.streamUrl, "rtsp://192.0.2.1/live");
});

function runWorker(args: string[]): { ready: Promise<void>; done: Promise<{ lost: number; last: string }> } {
  const child = spawn(process.execPath, ["--import", "tsx", worker, ...args], {
    cwd: process.cwd(),
    env: { ...process.env, DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  let onReady!: () => void;
  const ready = new Promise<void>((r) => (onReady = r));
  child.stdout.on("data", (d) => {
    out += d.toString();
    if (out.includes("ready\n")) onReady();
  });
  child.stderr.on("data", (d) => (err += d.toString()));
  const done = new Promise<{ lost: number; last: string }>((resolve, reject) => {
    child.on("close", (code) => {
      const line = out.trim().split("\n").pop() || "";
      if (code !== 0) return reject(new Error(`worker exited ${code}: ${err.slice(-2000)}`));
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(`worker output: ${out} ${err.slice(-2000)}`));
      }
    });
  });
  return { ready, done };
}

test("two processes on one database file editing different fields of one row lose neither", { timeout: 120_000 }, async () => {
  const m = await mission();
  const go = path.join(dataDir, "go");
  const count = "300";
  const a = runWorker(["update", m.id, "name", count, go]);
  const b = runWorker(["update", m.id, "description", count, go]);
  await Promise.all([a.ready, b.ready]);
  writeFileSync(go, "");
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.equal(ra.lost, 0, "the name was put back to an older value");
  assert.equal(rb.lost, 0, "the description was put back to an older value");
  const final = await store.getMission(m.id);
  assert.equal(final?.name, ra.last);
  assert.equal(final?.description, rb.last);
});
