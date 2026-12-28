/**
 * The two IStorage back ends, FileStorage (JSON files, the default) and
 * DbStorage (SQLite, USE_DB=1), run the same scenarios here: round trips,
 * not-found results, filtering, ordering and cascading deletes. A route reads
 * the same answer whichever back end the server was started with.
 *
 * Four DbStorage bugs these tests found (each test fails on the old code):
 * - createMessage had 15 placeholders for 14 columns, so every team-chat
 *   message failed with USE_DB=1 ("15 values for 14 columns").
 * - getPendingBacklog did not order by priority (FileStorage does), so the
 *   offline-sync queue was served in insertion order.
 * - updateDroneLocation did not set lastSeen (FileStorage does).
 * - camera settings read back streamEnabled as the integer 1 instead of true.
 *
 * Both stores live in one temp DATA_DIR: FileStorage uses *.json files,
 * DbStorage uses mouse_gcs.db, so they never share state.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IStorage } from "../../server/storage/types";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-parity-"));
process.env.DATA_DIR = dataDir;
delete process.env.USE_DB;
delete process.env.REPLIT_CONNECTORS_HOSTNAME;
delete process.env.REPL_IDENTITY;
delete process.env.WEB_REPL_RENEWAL;

const { FileStorage } = await import("../../server/storage");
const { DbStorage } = await import("../../server/storage/dbStorage");
const { closeDb } = await import("../../server/db/client");

after(() => {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const tick = () => new Promise((r) => setTimeout(r, 5));

const backends: Array<[string, () => IStorage]> = [
  ["FileStorage", () => new FileStorage()],
  ["DbStorage", () => new DbStorage()],
];

// Unique ids per back end so the two never collide in their assertions.
let n = 0;
const uniq = (p: string) => `${p}-${++n}-${Math.random().toString(36).slice(2, 7)}`;

for (const [name, make] of backends) {
  const store = make();

  test(`${name}: operations records round trip, sorted, partial update, aircraft delete unassigns batteries`, async () => {
    const zed = await store.createOpsRecord("aircraft", { name: `zed-${uniq("a")}`, manufacturer: "M", model: "X", status: "active", flightHours: 0 });
    const alpha = await store.createOpsRecord("aircraft", { name: `alpha-${uniq("a")}`, manufacturer: "M", model: "Y", status: "active", flightHours: 2.5 });
    const names = (await store.listOpsRecords("aircraft")).map((a) => a.id);
    assert.ok(names.indexOf(alpha.id) < names.indexOf(zed.id), "sorted by name");

    const pack = await store.createOpsRecord("batteries", { label: uniq("pack"), aircraftId: zed.id, cycleCount: 3, healthPercent: 97, status: "ready" });
    assert.equal((await store.listOpsRecords("batteries")).find((b) => b.id === pack.id)?.healthPercent, 97);

    const up = await store.updateOpsRecord("aircraft", alpha.id, { notes: "inspected" });
    assert.equal(up?.flightHours, 2.5, "fields not given are kept");
    assert.equal(up?.notes, "inspected");
    assert.equal(up?.createdAt, alpha.createdAt);
    assert.equal(await store.updateOpsRecord("aircraft", "missing", { notes: "x" }), undefined);
    // id and timestamps cannot be overwritten through an update
    const sneaky = await store.updateOpsRecord("aircraft", alpha.id, { id: "other", createdAt: "x" } as any);
    assert.equal(sneaky?.id, alpha.id);
    assert.equal(sneaky?.createdAt, alpha.createdAt);

    await store.deleteOpsRecord("aircraft", zed.id);
    assert.equal((await store.listOpsRecords("aircraft")).some((a) => a.id === zed.id), false);
    assert.equal((await store.listOpsRecords("batteries")).find((b) => b.id === pack.id)?.aircraftId, null);
  });

  test(`${name}: settings upsert creates then updates by key, filtered by category`, async () => {
    const key = uniq("k");
    const cat = uniq("cat");
    assert.equal(await store.getSetting(key), undefined);
    const a = await store.upsertSetting({ key, value: { units: "metric" }, category: cat } as any);
    const b = await store.upsertSetting({ key, value: { units: "imperial" }, category: cat } as any);
    assert.equal(a.id, b.id, "same key keeps its id");
    const got = await store.getSetting(key);
    assert.deepEqual(got?.value, { units: "imperial" });
    await store.upsertSetting({ key: uniq("k"), value: 1, category: uniq("other") } as any);
    const inCat = await store.getSettingsByCategory(cat);
    assert.deepEqual(inCat.map((s) => s.key), [key]);
  });

  test(`${name}: missions round trip, newest first, update of a missing id is undefined, delete removes its waypoints`, async () => {
    const m1 = await store.createMission({ name: "first", homeLatitude: 29.7, homeLongitude: -95.4 } as any);
    await tick();
    const m2 = await store.createMission({ name: "second", description: "d", status: "active", homeLatitude: 1, homeLongitude: 2, homeAltitude: 30 } as any);
    assert.equal(m1.status, "planned");
    assert.equal((await store.getMission(m1.id))?.homeAltitude, 0);
    const all = await store.getAllMissions();
    assert.ok(all.findIndex((m) => m.id === m2.id) < all.findIndex((m) => m.id === m1.id), "newest first");

    const up = await store.updateMission(m1.id, { name: "renamed" });
    assert.equal(up?.name, "renamed");
    assert.equal((await store.getMission(m1.id))?.name, "renamed");
    assert.equal(await store.updateMission("no-such-mission", { name: "x" }), undefined);

    const w2 = await store.createWaypoint({ missionId: m1.id, order: 2, latitude: 1, longitude: 1, altitude: 10, actionParams: { hold: 3 } } as any);
    const w1 = await store.createWaypoint({ missionId: m1.id, order: 1, latitude: 2, longitude: 2, altitude: 20, speed: 5, action: "hover" } as any);
    const other = await store.createWaypoint({ missionId: m2.id, order: 1, latitude: 3, longitude: 3, altitude: 30 } as any);
    const wps = await store.getWaypointsByMission(m1.id);
    assert.deepEqual(wps.map((w) => w.id), [w1.id, w2.id], "ordered by order");
    assert.deepEqual(wps[1].actionParams, { hold: 3 });

    const wu = await store.updateWaypoint(w1.id, { altitude: 25 });
    assert.equal(wu?.altitude, 25);
    assert.equal(wu?.missionId, m1.id);
    assert.equal(await store.updateWaypoint("no-such-wp", { altitude: 1 }), undefined);

    await store.deleteWaypoint(w2.id);
    assert.deepEqual((await store.getWaypointsByMission(m1.id)).map((w) => w.id), [w1.id]);

    await store.deleteMission(m1.id);
    assert.equal(await store.getMission(m1.id), undefined);
    assert.deepEqual(await store.getWaypointsByMission(m1.id), [], "waypoints go with their mission");
    assert.deepEqual((await store.getWaypointsByMission(m2.id)).map((w) => w.id), [other.id], "other missions keep theirs");

    await store.deleteWaypointsByMission(m2.id);
    assert.deepEqual(await store.getWaypointsByMission(m2.id), []);
  });

  test(`${name}: flight logs filter by mission and session, limit, newest first, and delete`, async () => {
    const mission = uniq("mission");
    const session = uniq("session");
    const l1 = await store.createFlightLog({ missionId: mission, sessionId: session, latitude: 1, longitude: 1, altitude: 5 } as any);
    await tick();
    const l2 = await store.createFlightLog({ missionId: mission, sessionId: session, armed: true, batteryPercent: 80 } as any);
    await tick();
    const l3 = await store.createFlightLog({ missionId: uniq("m"), flightMode: "LOITER" } as any);
    assert.equal(l1.armed, false, "armed defaults to false");
    assert.equal(l2.armed, true);

    const byMission = await store.getFlightLogsByMission(mission);
    assert.deepEqual(byMission.map((l) => l.id), [l2.id, l1.id]);
    assert.equal((await store.getFlightLogsByMission(mission, 1)).length, 1);
    assert.equal(byMission[0].armed, true);

    const bySession = await store.getFlightLogsBySession(session);
    assert.deepEqual(bySession.map((l) => l.id), [l1.id, l2.id], "session logs oldest first (a replay)");

    const recent = await store.getRecentFlightLogs(2);
    assert.deepEqual(recent.map((l) => l.id), [l3.id, l2.id]);

    await store.deleteFlightLog(l1.id);
    assert.deepEqual((await store.getFlightLogsBySession(session)).map((l) => l.id), [l2.id]);
  });

  test(`${name}: flight sessions: one active per drone, update, end with stats, delete`, async () => {
    const drone = uniq("drone");
    assert.equal(await store.getActiveFlightSession(drone), undefined);
    const s1 = await store.createFlightSession({ droneId: drone, startTime: "2026-01-01T00:00:00.000Z", status: "active", tags: ["survey"] } as any);
    const s0 = await store.createFlightSession({ droneId: drone, startTime: "2025-01-01T00:00:00.000Z", status: "completed" } as any);
    assert.equal((await store.getActiveFlightSession(drone))?.id, s1.id);
    assert.ok(await store.getActiveFlightSession(), "an active session exists for some drone");
    assert.equal(await store.getActiveFlightSession(uniq("other-drone")), undefined);

    const got = await store.getFlightSession(s1.id);
    assert.deepEqual(got?.tags, ["survey"]);
    const all = await store.getAllFlightSessions();
    assert.ok(all.findIndex((s) => s.id === s1.id) < all.findIndex((s) => s.id === s0.id), "newest start first");

    const up = await store.updateFlightSession(s1.id, { notes: "gusty", rating: 4 } as any);
    assert.equal(up?.notes, "gusty");
    assert.equal(await store.updateFlightSession("no-such-session", { notes: "x" } as any), undefined);

    const ended = await store.endFlightSession(s1.id, { maxAltitude: 42, totalDistance: 1000, totalFlightTime: 600 });
    assert.equal(ended?.status, "completed");
    assert.ok(ended?.endTime);
    assert.equal(ended?.maxAltitude, 42);
    const reread = await store.getFlightSession(s1.id);
    assert.equal(reread?.status, "completed");
    assert.equal(reread?.notes, "gusty", "ending keeps earlier edits");
    assert.equal(await store.getActiveFlightSession(drone), undefined);
    assert.equal(await store.endFlightSession("no-such-session"), undefined);

    await store.deleteFlightSession(s0.id);
    assert.equal(await store.getFlightSession(s0.id), undefined);
  });

  test(`${name}: sensor data and motor telemetry, newest first with a limit`, async () => {
    const type = uniq("bme688");
    const a = await store.createSensorData({ sensorType: type, sensorId: "s1", data: { t: 20 } } as any);
    await tick();
    const b = await store.createSensorData({ sensorType: type, sensorId: "s1", data: { t: 21 } } as any);
    await store.createSensorData({ sensorType: uniq("other"), sensorId: "s2", data: {} } as any);
    const recent = await store.getRecentSensorData(type, 10);
    assert.deepEqual(recent.map((r) => r.id), [b.id, a.id]);
    assert.deepEqual(recent[0].data, { t: 21 });
    assert.equal((await store.getRecentSensorData(type, 1)).length, 1);

    await tick();
    const m1 = await store.createMotorTelemetry({ motorCount: 4, motor1Rpm: 1000, motor2Rpm: 1010, escTemp: 40 } as any);
    await tick();
    const m2 = await store.createMotorTelemetry({ motorCount: 6, motor1Rpm: 1100, motor6Rpm: 1200, cpuTemp: 55 } as any);
    const mt = await store.getRecentMotorTelemetry(2);
    assert.deepEqual(mt.map((r) => r.id), [m2.id, m1.id]);
    assert.equal((mt[0] as any).motor6Rpm, 1200);
    assert.equal((mt[1] as any).motor1Rpm, 1000);
  });

  test(`${name}: default camera settings are created once and updates are kept per drone`, async () => {
    const def = await store.getCameraSettings();
    assert.equal(def?.activeCamera, "gimbal");
    assert.equal(def?.trackingEnabled, false);
    const again = await store.getCameraSettings();
    assert.equal(again?.id, def?.id, "the default row is created once");

    const upDef = await store.updateCameraSettings({ activeCamera: "thermal", gimbalPitch: -30 } as any);
    assert.equal(upDef.activeCamera, "thermal");
    assert.equal((await store.getCameraSettings())?.activeCamera, "thermal");

    const drone = uniq("cam-drone");
    const upDrone = await store.updateCameraSettings({ streamEnabled: true, streamUrl: "rtsp://192.0.2.1/x" } as any, drone);
    assert.equal(upDrone.streamEnabled, true);
    assert.equal((await store.getCameraSettings(drone))?.streamUrl, "rtsp://192.0.2.1/x");
    assert.equal((await store.getCameraSettings())?.streamUrl, "", "a drone's settings do not touch the default");
    const upDrone2 = await store.updateCameraSettings({ recordingEnabled: true } as any, drone);
    assert.equal(upDrone2.streamEnabled, true, "a second update keeps earlier fields");
    assert.equal(upDrone2.recordingEnabled, true);
  });

  test(`${name}: drones: defaults, lookup by id and callsign, update, location, delete`, async () => {
    const callsign = uniq("CS");
    const d = await store.createDrone({ name: "Alpha", callsign, geofenceData: { radius: 100 }, hardwareProfile: { fc: "px4" } } as any);
    assert.equal(d.model, "Custom");
    assert.equal(d.status, "offline");
    assert.equal(d.motorCount, 4);
    assert.equal(d.hasCamera, true);
    assert.equal(d.maxAltitude, 120);
    assert.equal(d.rtlAltitude, 50);

    const byId = await store.getDrone(d.id);
    assert.equal(byId?.callsign, callsign);
    assert.deepEqual(byId?.geofenceData, { radius: 100 });
    assert.equal(byId?.hasCamera, true);
    assert.equal((await store.getDroneByCallsign(callsign))?.id, d.id);
    assert.equal(await store.getDroneByCallsign(uniq("nobody")), undefined);
    assert.equal(await store.getDrone("no-such-drone"), undefined);

    await tick();
    const up = await store.updateDrone(d.id, { status: "online", hasThermal: true, maxAltitude: 100 } as any);
    assert.equal(up?.status, "online");
    assert.equal((await store.getDrone(d.id))?.hasThermal, true);
    assert.equal((await store.getDrone(d.id))?.maxAltitude, 100);
    assert.equal(await store.updateDrone("no-such-drone", { status: "online" } as any), undefined);
    const all = await store.getAllDrones();
    assert.equal(all[0].id, d.id, "most recently updated first");

    const loc = await store.updateDroneLocation(d.id, 29.7, -95.4, 30, 90);
    assert.equal(loc?.latitude, 29.7);
    assert.ok(loc?.lastSeen, "a location report sets lastSeen");
    const reread = await store.getDrone(d.id);
    assert.equal(reread?.heading, 90);
    assert.ok(reread?.lastSeen, "lastSeen is stored");
    assert.equal(await store.updateDroneLocation("no-such-drone", 0, 0, 0, 0), undefined);

    await store.deleteDrone(d.id);
    assert.equal(await store.getDrone(d.id), undefined);
  });

  test(`${name}: media assets filter by drone, session and sync status, newest capture first`, async () => {
    const drone = uniq("media-drone");
    const session = uniq("media-session");
    const base = { type: "photo", mimeType: "image/jpeg", droneId: drone, sessionId: session };
    const older = await store.createMediaAsset({ ...base, filename: "a.jpg", capturedAt: "2026-01-01T00:00:00.000Z" } as any);
    const newer = await store.createMediaAsset({ ...base, filename: "b.jpg", capturedAt: "2026-02-01T00:00:00.000Z", syncStatus: "pending" } as any);
    assert.equal(older.syncStatus, "synced", "syncStatus defaults to synced");

    assert.equal((await store.getMediaAsset(older.id))?.filename, "a.jpg");
    assert.equal(await store.getMediaAsset("no-such-asset"), undefined);
    assert.deepEqual((await store.getMediaAssetsByDrone(drone)).map((a) => a.id), [newer.id, older.id]);
    assert.equal((await store.getMediaAssetsByDrone(drone, 1)).length, 1);
    assert.deepEqual((await store.getMediaAssetsBySession(session)).map((a) => a.id), [newer.id, older.id]);
    assert.ok((await store.getPendingMediaAssets()).some((a) => a.id === newer.id));
    assert.ok(!(await store.getPendingMediaAssets()).some((a) => a.id === older.id));
    assert.ok((await store.getAllMediaAssets(1000)).some((a) => a.id === older.id));

    const up = await store.updateMediaAsset(newer.id, { syncStatus: "synced", driveLink: "https://example.invalid/x" } as any);
    assert.equal(up?.syncStatus, "synced");
    assert.equal(up?.filename, "b.jpg");
    assert.ok(!(await store.getPendingMediaAssets()).some((a) => a.id === newer.id));
    assert.equal(await store.updateMediaAsset("no-such-asset", { filename: "x" } as any), undefined);

    await store.deleteMediaAsset(older.id);
    assert.deepEqual((await store.getMediaAssetsByDrone(drone)).map((a) => a.id), [newer.id]);
  });

  test(`${name}: offline backlog is served highest priority first, per drone, and synced items can be cleared`, async () => {
    const drone = uniq("bl-drone");
    const other = uniq("bl-other");
    const rec = "2026-01-01T00:00:00.000Z";
    const low = await store.createBacklogItem({ droneId: drone, dataType: "telemetry", data: { a: 1 }, recordedAt: rec, priority: 1 } as any);
    const high = await store.createBacklogItem({ droneId: drone, dataType: "media", data: { b: 2 }, recordedAt: rec, priority: 5 } as any);
    const mid = await store.createBacklogItem({ droneId: drone, dataType: "log", data: {}, recordedAt: rec, priority: 3 } as any);
    const elsewhere = await store.createBacklogItem({ droneId: other, dataType: "log", data: {}, recordedAt: rec } as any);
    assert.equal(low.syncStatus, "pending");
    assert.equal(elsewhere.priority, 1, "priority defaults to 1");

    const pending = await store.getPendingBacklog(drone);
    assert.deepEqual(pending.map((b) => b.id), [high.id, mid.id, low.id], "highest priority first");
    const everything = await store.getPendingBacklog();
    const prios = everything.map((b) => b.priority);
    assert.deepEqual(prios, [...prios].sort((a, b) => b - a), "the unfiltered queue is also priority ordered");
    assert.ok(everything.some((b) => b.id === elsewhere.id));

    assert.deepEqual((await store.getBacklogItem(high.id))?.data, { b: 2 });
    assert.equal(await store.getBacklogItem("no-such-item"), undefined);

    const up = await store.updateBacklogItem(mid.id, { syncStatus: "failed", syncError: "offline" } as any);
    assert.equal(up?.syncStatus, "failed");
    assert.equal((await store.getBacklogItem(mid.id))?.syncError, "offline");
    assert.ok(!(await store.getPendingBacklog(drone)).some((b) => b.id === mid.id), "failed items leave the pending queue");
    assert.equal(await store.updateBacklogItem("no-such-item", { priority: 2 } as any), undefined);

    await store.markBacklogSynced(high.id);
    await store.markBacklogSynced("no-such-item");
    const synced = await store.getBacklogItem(high.id);
    assert.equal(synced?.syncStatus, "synced");
    assert.ok(synced?.syncedAt);
    await store.markBacklogSynced(elsewhere.id);

    await store.clearSyncedBacklog(drone);
    assert.equal(await store.getBacklogItem(high.id), undefined, "this drone's synced items are cleared");
    assert.ok(await store.getBacklogItem(elsewhere.id), "another drone's synced items stay");
    assert.ok(await store.getBacklogItem(low.id), "pending items stay");
    await store.clearSyncedBacklog();
    assert.equal(await store.getBacklogItem(elsewhere.id), undefined);

    await store.deleteBacklogItem(low.id);
    assert.equal(await store.getBacklogItem(low.id), undefined);
  });

  test(`${name}: team messages: create, visibility per user, edit keeps the original, delete is a soft delete`, async () => {
    const tag = uniq("msg");
    const alice = `alice-${tag}`;
    const bob = `bob-${tag}`;
    const carol = `carol-${tag}`;
    const base = { senderRole: "operator", recipientId: null, recipientName: null, recipients: null };
    const broadcast = await store.createMessage({ ...base, senderId: alice, senderName: `Alice ${tag}`, content: "all hands" } as any);
    await tick();
    const direct = await store.createMessage({ ...base, senderId: alice, senderName: `Alice ${tag}`, recipientId: bob, recipientName: "Bob", content: "to bob" } as any);
    await tick();
    const multi = await store.createMessage({ ...base, senderId: bob, senderName: `Bob ${tag}`, senderRole: "viewer", recipients: [{ type: "user", id: carol }], content: "to carol" } as any);
    assert.equal(broadcast.deleted, false);
    assert.equal(broadcast.editedAt, null);

    const ids = (list: { id: string }[]) => list.map((m) => m.id).filter((id) => [broadcast.id, direct.id, multi.id].includes(id));
    assert.deepEqual(ids(await store.getAllMessages()), [broadcast.id, direct.id, multi.id], "oldest first");
    assert.deepEqual(ids(await store.getAllMessagesWithHistory()), [broadcast.id, direct.id, multi.id]);
    assert.deepEqual(ids(await store.getMessagesForUser(bob)), [broadcast.id, direct.id, multi.id], "bob: broadcast, his direct, his own");
    assert.deepEqual(ids(await store.getMessagesForUser(carol)), [broadcast.id, multi.id], "carol: broadcast and the one addressed to her");
    assert.deepEqual(ids(await store.getMessagesForUser(`dave-${tag}`)), [broadcast.id], "others only see the broadcast");
    assert.deepEqual((await store.getMessageById(multi.id))?.recipients, [{ type: "user", id: carol }]);
    assert.equal(await store.getMessageById("no-such-message"), undefined);

    const users = (await store.getChatUsers()).filter((u) => u.username.endsWith(tag));
    assert.deepEqual(users.map((u) => [u.id, u.role]), [[alice, "operator"], [bob, "viewer"]], "one entry per sender, sorted by name");

    const e1 = await store.updateMessage(direct.id, "to bob (edited)");
    const e2 = await store.updateMessage(direct.id, "to bob (edited twice)");
    assert.equal(e1?.originalContent, "to bob");
    assert.equal(e2?.originalContent, "to bob", "the first original is kept");
    assert.ok(e2?.editedAt);
    assert.equal((await store.getMessageById(direct.id))?.content, "to bob (edited twice)");
    assert.equal(await store.updateMessage("no-such-message", "x"), undefined);

    await store.deleteMessage(broadcast.id, alice);
    await store.deleteMessage("no-such-message");
    const del = await store.getMessageById(broadcast.id);
    assert.equal(del?.deleted, true);
    assert.equal(del?.content, "[Message deleted]");
    assert.equal(del?.originalContent, "all hands", "admins can still see what was said");
    assert.equal(del?.deletedBy, alice);
  });

  test(`${name}: syncToGoogle does nothing without the Google connector`, async () => {
    await store.syncToGoogle();
    await store.syncToGoogle();
  });
}

test("DbStorage: an unreadable JSON column reads as undefined instead of failing the row", async () => {
  const store = new DbStorage();
  const { getDb } = await import("../../server/db/client");
  const d = await store.createDrone({ name: "Bad JSON", callsign: uniq("BJ") } as any);
  getDb().prepare("UPDATE drones SET geofenceData = ? WHERE id = ?").run("{not json", d.id);
  const got = await store.getDrone(d.id);
  assert.equal(got?.geofenceData, undefined);
  assert.equal(got?.name, "Bad JSON");
});

test("DbStorage: a per-drone camera read with no saved row is undefined (FileStorage creates defaults)", async () => {
  // Known difference, kept as is: the camera route answers null and the client
  // falls back to its own defaults.
  assert.equal(await new DbStorage().getCameraSettings(uniq("cam-none")), undefined);
  assert.equal((await new FileStorage().getCameraSettings(uniq("cam-none")))?.activeCamera, "gimbal");
});

test("FileStorage: a corrupt JSON file is never read as empty or overwritten", async () => {
  const store = new FileStorage();
  const file = path.join(dataDir, "drones.json");
  await store.createDrone({ name: "Keep", callsign: uniq("K") } as any);
  const good = readFileSync(file, "utf8");
  writeFileSync(file, "{ truncated");
  await assert.rejects(() => store.getAllDrones(), /not valid JSON/);
  await assert.rejects(() => store.createDrone({ name: "New", callsign: uniq("N") } as any), /not valid JSON/);
  assert.equal(readFileSync(file, "utf8"), "{ truncated", "the damaged file is left for the operator to repair");
  writeFileSync(file, good);
  assert.ok((await store.getAllDrones()).some((d) => d.name === "Keep"));
});

test("FileStorage: legacy camera_settings.json is migrated into the per-drone map as the default", async () => {
  const map = path.join(dataDir, "camera_settings_map.json");
  const legacy = path.join(dataDir, "camera_settings.json");
  const savedMap = existsSync(map) ? readFileSync(map, "utf8") : null;
  rmSync(map, { force: true });
  writeFileSync(legacy, JSON.stringify([{ id: "legacy-1", activeCamera: "thermal", trackingEnabled: true, updatedAt: "2025-01-01T00:00:00.000Z" }]));
  try {
    const store = new FileStorage();
    assert.equal(await store.getCameraSettings(uniq("cam-legacy")), undefined, "the legacy row only becomes the default");
    const def = await store.getCameraSettings();
    assert.equal(def?.id, "legacy-1");
    assert.equal(def?.activeCamera, "thermal");
    assert.ok(JSON.parse(readFileSync(map, "utf8")).some((e: any) => e.key === "default" && e.settings.id === "legacy-1"));
  } finally {
    rmSync(legacy, { force: true });
    if (savedMap !== null) writeFileSync(map, savedMap);
  }
});
