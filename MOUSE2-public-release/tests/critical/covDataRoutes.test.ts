/**
 * Offline backlog sync, team messages, lock-and-follow and licence-plate
 * capture over HTTP (server/routes/backlog.ts, messages.ts, drones.ts).
 * The MAVLink bridge is the harness's fake; nothing reaches a vehicle.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { useRouteHarness, onBridge, bridgeCalls, argOf, calls, CONN } from "./support/routeHarness";

const ADMIN_API_KEY = randomBytes(24).toString("hex");
const h = useRouteHarness({ ADMIN_API_KEY });

const now = () => new Date().toISOString();

// ---- Offline backlog ----

test("backlog routes need system_settings", async () => {
  for (const [m, p] of [
    ["GET", "/api/backlog"],
    ["POST", "/api/backlog"],
    ["POST", "/api/backlog/sync"],
    ["PATCH", "/api/backlog/x/synced"],
    ["DELETE", "/api/backlog/clear"],
    ["DELETE", "/api/backlog/x"],
  ]) {
    const r = await h.call(m, p, { role: "viewer", body: m === "GET" || m === "DELETE" ? undefined : {} });
    assert.equal(r.status, 403, `${m} ${p}`);
  }
});

test("backlog sync: per-item results, idempotency by clientRequestId and unsupported types", async () => {
  const notArray = await h.call("POST", "/api/backlog/sync", { role: "operator", body: { items: "nope" } });
  assert.equal(notArray.status, 400);

  const queued = await h.call("POST", "/api/backlog", {
    role: "operator",
    body: { dataType: "telemetry", data: { latitude: 10, longitude: 20, altitude: 30 }, recordedAt: now() },
  });
  assert.equal(queued.status, 200);
  const badQueue = await h.call("POST", "/api/backlog", { role: "operator", body: { dataType: "telemetry" } });
  assert.equal(badQueue.status, 400);

  const telemetryId = randomUUID();
  const items = [
    { id: queued.json.id, clientRequestId: telemetryId, dataType: "telemetry", data: { latitude: 10, longitude: 20, altitude: 30, flightMode: "AUTO" }, recordedAt: now() },
    { id: "s1", clientRequestId: randomUUID(), dataType: "SENSOR", data: { sensorType: "bme688", sensorId: "bme-1", data: { t: 21 } }, recordedAt: now() },
    { id: "e1", clientRequestId: randomUUID(), dataType: "event", data: { eventType: "geofence_breach" }, recordedAt: now() },
    { id: "u1", clientRequestId: randomUUID(), dataType: "weather", data: {}, recordedAt: now() },
    { id: "nouuid", dataType: "event", data: {}, recordedAt: now() },
    { id: "invalid", dataType: "event" },
  ];
  const r = await h.call("POST", "/api/backlog/sync", { role: "operator", body: { items } });
  assert.equal(r.status, 200);
  const byId = Object.fromEntries(r.json.results.map((x: any) => [x.id, x]));
  assert.equal(byId[queued.json.id].status, "synced");
  assert.equal(byId[queued.json.id].clientRequestId, telemetryId);
  assert.equal(byId.s1.status, "synced");
  assert.equal(byId.e1.status, "synced");
  assert.equal(byId.u1.status, "failed");
  assert.match(byId.u1.error, /Unsupported backlog dataType: weather/);
  assert.equal(byId.nouuid.status, "failed");
  assert.match(byId.nouuid.error, /UUID/);
  assert.equal(byId.invalid.status, "failed");

  // The queued item is now synced: no longer pending.
  const pending = await h.call("GET", "/api/backlog", { role: "operator" });
  assert.ok(!pending.json.some((x: any) => x.id === queued.json.id));
  const logs = await h.call("GET", "/api/flight-logs/recent?limit=50", { role: "operator" });
  assert.ok(logs.json.some((l: any) => l.flightMode === "AUTO" && l.latitude === 10));

  // Replaying the same clientRequestId is reported as a duplicate and stores nothing twice.
  const replay = await h.call("POST", "/api/backlog/sync", { role: "operator", body: { items: [items[0]] } });
  assert.equal(replay.json.results[0].status, "duplicate");
  const logsAfter = await h.call("GET", "/api/flight-logs/recent?limit=50", { role: "operator" });
  assert.equal(
    logsAfter.json.filter((l: any) => l.flightMode === "AUTO" && l.latitude === 10).length,
    logs.json.filter((l: any) => l.flightMode === "AUTO" && l.latitude === 10).length,
  );

  // A failed item may be retried under the same id.
  const failedId = items[3].clientRequestId;
  const retry = await h.call("POST", "/api/backlog/sync", {
    role: "operator",
    body: { items: [{ ...items[3], dataType: "event" }] },
  });
  assert.equal(retry.json.results[0].clientRequestId, failedId);
  assert.equal(retry.json.results[0].status, "synced");
});

test("two syncs of the same item at once store it once (S10)", async () => {
  const id = randomUUID();
  const mode = `RACE-${randomBytes(3).toString("hex")}`;
  const item = { clientRequestId: id, dataType: "telemetry", data: { latitude: 11, longitude: 21, altitude: 31, flightMode: mode }, recordedAt: now() };
  const [a, b] = await Promise.all([
    h.call("POST", "/api/backlog/sync", { role: "operator", body: { items: [item] } }),
    h.call("POST", "/api/backlog/sync", { role: "operator", body: { items: [item] } }),
  ]);
  const statuses = [a.json.results[0].status, b.json.results[0].status].sort();
  assert.ok(statuses.includes("synced"), JSON.stringify(statuses));
  assert.ok(statuses.every((st) => ["synced", "duplicate", "in_progress"].includes(st)), JSON.stringify(statuses));
  assert.equal(statuses.filter((st) => st === "synced").length, 1, "written once");
  const logs = await h.call("GET", "/api/flight-logs/recent?limit=500", { role: "operator" });
  assert.equal(logs.json.filter((l: any) => l.flightMode === mode).length, 1);
});

test("backlog sync validates records like the direct routes do (no forged ids, no out-of-range positions)", async () => {
  const before = await h.call("GET", "/api/flight-logs/recent?limit=500", { role: "operator" });
  const existing = before.json[0]?.id ?? "forged-id";
  const forgedId = `forged-${randomBytes(4).toString("hex")}`;
  const r = await h.call("POST", "/api/backlog/sync", {
    role: "operator",
    body: {
      items: [
        { clientRequestId: randomUUID(), dataType: "telemetry", data: { id: forgedId, flightMode: "FORGE" }, recordedAt: now() },
        { clientRequestId: randomUUID(), dataType: "telemetry", data: { id: existing, latitude: 500, flightMode: "BAD" }, recordedAt: now() },
        { clientRequestId: randomUUID(), dataType: "sensor", data: { id: forgedId }, recordedAt: now() },
      ],
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.results[0].status, "synced");
  assert.equal(r.json.results[1].status, "failed", "latitude 500 is refused, as POST /api/flight-logs refuses it");
  assert.equal(r.json.results[2].status, "failed", "a sensor record needs sensorType and sensorId");

  const logs = (await h.call("GET", "/api/flight-logs/recent?limit=500", { role: "operator" })).json;
  const forged = logs.find((l: any) => l.flightMode === "FORGE");
  assert.ok(forged, "the valid record was stored");
  assert.notEqual(forged.id, forgedId, "the server assigns record ids");
  assert.ok(!logs.some((l: any) => l.flightMode === "BAD"));
  const ids = logs.map((l: any) => l.id);
  assert.equal(new Set(ids).size, ids.length, "flight-log ids stay unique");
});

test("backlog items can be marked synced, deleted and cleared", async () => {
  const mk = async () =>
    (await h.call("POST", "/api/backlog", { role: "admin", body: { dataType: "event", droneId: "d-clear", data: {}, recordedAt: now() } })).json.id;
  const a = await mk();
  const b = await mk();
  const c = await mk();
  assert.equal((await h.call("PATCH", `/api/backlog/${a}/synced`, { role: "admin" })).json.success, true);
  assert.equal((await h.call("DELETE", `/api/backlog/${b}`, { role: "admin" })).json.success, true);
  const pend = (await h.call("GET", "/api/backlog?droneId=d-clear", { role: "admin" })).json.map((x: any) => x.id);
  assert.deepEqual(pend, [c]);
  // "clear" removes synced items; it is not an item id.
  assert.equal((await h.call("DELETE", "/api/backlog/clear?droneId=d-clear", { role: "admin" })).json.success, true);
  assert.deepEqual((await h.call("GET", "/api/backlog?droneId=d-clear", { role: "admin" })).json.map((x: any) => x.id), [c]);
});

// ---- Messages ----

async function me(role: "admin" | "operator" | "viewer") {
  return (await h.call("GET", "/api/auth/session", { role })).json.session.userId as string;
}

test("messages: content is required, the sender is the session, and lists are scoped", async () => {
  const empty = await h.call("POST", "/api/messages", { role: "viewer", body: { content: "   " } });
  assert.equal(empty.status, 400);
  const adminId = await me("admin");
  const viewerId = await me("viewer");
  const operatorId = await me("operator");

  const tag = randomBytes(4).toString("hex");
  const pub = await h.call("POST", "/api/messages", { role: "viewer", body: { content: `public ${tag}`, senderId: adminId, senderRole: "admin" } });
  assert.equal(pub.status, 200);
  assert.equal(pub.json.senderId, viewerId, "the sender cannot be spoofed");
  assert.equal(pub.json.senderRole, "viewer");
  assert.equal(pub.json.recipients, null);

  // Recipients: self and groups dropped, legacy recipientId merged, single recipient copied to recipientId.
  const dm = await h.call("POST", "/api/messages", {
    role: "viewer",
    body: {
      content: `dm ${tag}`,
      recipients: [{ id: viewerId }, { id: "g1", type: "group" }, { id: "", type: "user" }],
      recipientId: operatorId,
      recipientName: "Op",
    },
  });
  assert.equal(dm.status, 200);
  assert.deepEqual(dm.json.recipients, [{ id: operatorId, name: "Op", type: "user" }]);
  assert.equal(dm.json.recipientId, operatorId);

  const multi = await h.call("POST", "/api/messages", {
    role: "operator",
    body: { content: `multi ${tag}`, recipients: [{ id: adminId, name: "A" }, { id: viewerId }] },
  });
  assert.equal(multi.json.recipientId, null);
  assert.equal(multi.json.recipients.length, 2);

  const adminOnlyDm = await h.call("POST", "/api/messages", { role: "operator", body: { content: `secret ${tag}`, recipientId: adminId } });
  assert.equal(adminOnlyDm.status, 200);

  const viewerList = (await h.call("GET", `/api/messages?userId=${adminId}&scope=all`, { role: "viewer" })).json;
  const viewerTexts = viewerList.map((m: any) => m.content);
  assert.ok(viewerTexts.includes(`dm ${tag}`));
  assert.ok(viewerTexts.includes(`multi ${tag}`));
  assert.ok(!viewerTexts.includes(`secret ${tag}`), "a viewer cannot read another user's DMs via userId/scope");

  const all = (await h.call("GET", "/api/messages?scope=all", { role: "admin" })).json.map((m: any) => m.content);
  assert.ok(all.includes(`secret ${tag}`));
  const asOperator = (await h.call("GET", `/api/messages?userId=${operatorId}`, { role: "admin" })).json.map((m: any) => m.content);
  assert.ok(asOperator.includes(`secret ${tag}`));

  const users = await h.call("GET", "/api/chat-users", { role: "viewer" });
  assert.equal(users.status, 200);
  assert.ok(Array.isArray(users.json));
});

test("messages: only the sender or an admin edits or deletes, and history is admin-only", async () => {
  const tag = randomBytes(4).toString("hex");
  const m = (await h.call("POST", "/api/messages", { role: "viewer", body: { content: `orig ${tag}` } })).json;

  assert.equal((await h.call("PATCH", `/api/messages/${m.id}`, { role: "viewer", body: { content: "" } })).status, 400);
  assert.equal((await h.call("PATCH", `/api/messages/nope`, { role: "viewer", body: { content: "x" } })).status, 404);
  assert.equal((await h.call("PATCH", `/api/messages/${m.id}`, { role: "operator", body: { content: "hijack" } })).status, 403);

  const edited = await h.call("PATCH", `/api/messages/${m.id}`, { role: "viewer", body: { content: `edited ${tag}` } });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.content, `edited ${tag}`);
  assert.equal(edited.json.originalContent, undefined, "the pre-edit text is not returned to non-admins");
  const listed = (await h.call("GET", "/api/messages", { role: "operator" })).json.find((x: any) => x.id === m.id);
  assert.equal(listed.originalContent, undefined);
  assert.equal(JSON.stringify(listed).includes(`orig ${tag}`), false);

  // History: user_management only. The ADMIN_API_KEY bearer does not lift a viewer.
  const vh = await fetch(`${h.base}/api/messages/history`, {
    headers: { "x-session-token": h.tokens.viewer, authorization: `Bearer ${ADMIN_API_KEY}` },
  });
  assert.equal(vh.status, 403);
  const noSession = await fetch(`${h.base}/api/messages/history`, { headers: { authorization: `Bearer ${ADMIN_API_KEY}` } });
  assert.equal(noSession.status, 401);
  const hist = await h.call("GET", "/api/messages/history", { role: "admin" });
  assert.equal(hist.status, 200);
  assert.ok(JSON.stringify(hist.json).includes(`orig ${tag}`));

  assert.equal((await h.call("DELETE", `/api/messages/${m.id}`, { role: "operator" })).status, 403);
  assert.equal((await h.call("DELETE", `/api/messages/nope`, { role: "viewer" })).status, 404);
  assert.equal((await h.call("DELETE", `/api/messages/${m.id}`, { role: "viewer" })).json.success, true);
  const gone = (await h.call("GET", "/api/messages", { role: "viewer" })).json.find((x: any) => x.id === m.id);
  assert.ok(!gone || gone.isDeleted === true || gone.deleted === true);

  // An admin may edit or delete anyone's message.
  const m2 = (await h.call("POST", "/api/messages", { role: "operator", body: { content: `op ${tag}` } })).json;
  assert.equal((await h.call("PATCH", `/api/messages/${m2.id}`, { role: "admin", body: { content: "moderated" } })).status, 200);
  assert.equal((await h.call("DELETE", `/api/messages/${m2.id}`, { role: "admin" })).status, 200);
});

test("message export to Sheets is user_management only and takes an array", async () => {
  assert.equal((await h.call("POST", "/api/messages/sync", { role: "operator", body: [] })).status, 403);
  assert.equal((await h.call("POST", "/api/messages/sync", { role: "admin", body: { not: "array" } })).status, 400);
  // No Google credentials in this process: the export is a no-op that succeeds.
  assert.equal((await h.call("POST", "/api/messages/sync", { role: "admin", body: [] })).json.success, true);
});

// ---- Lock-and-follow and licence plates ----

test("lock-and-follow: flight_control only, validated, and honest about dispatch", async () => {
  assert.equal((await h.call("POST", "/api/drone/follow", { role: "viewer", body: {} })).status, 403);
  assert.equal((await h.call("POST", "/api/drone/follow", { role: "operator", body: { yawDeg: 500 } })).status, 400);
  assert.equal((await h.call("POST", "/api/drone/follow", { role: "operator", body: { followDistance: 0 } })).status, 400);

  const from = calls.length;
  const dry = await h.call("POST", "/api/drone/follow", { role: "operator", body: { targetId: "t1", yawDeg: 10 } });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.dispatched, false, "no link given: nothing was sent");
  assert.equal(bridgeCalls(from).length, 0);

  onBridge(() => ({ stdout: { success: true }, code: 0 }));
  const sent = await h.call("POST", "/api/drone/follow", {
    role: "operator",
    body: { targetId: "t1", targetType: "person", yawDeg: "-30", pitchDeg: -20, connectionString: CONN },
  });
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.json.dispatched, true);
  assert.equal(sent.json.yawDeg, -30);
  const spawn = bridgeCalls(from).at(-1)!;
  assert.equal(argOf(spawn, "--action"), "gimbal");
  assert.equal(argOf(spawn, "--yaw"), "-30");
  assert.equal(argOf(spawn, "--pitch"), "-20");
  assert.equal(argOf(spawn, "--connection"), CONN);

  onBridge(() => ({ stdout: { success: false, error: "no heartbeat" }, code: 1 }));
  const failed = await h.call("POST", "/api/drone/follow", { role: "operator", body: { connectionString: CONN } });
  assert.equal(failed.status, 502, "a send that failed is not a success (S13)");
  assert.equal(failed.json.success, false);
  assert.equal(failed.json.dispatched, false);
  assert.ok(failed.json.bridgeError);
  assert.match(failed.json.error, /Follow gimbal command failed/);
});

test("licence plates: camera_control only, size-capped, normalised", async () => {
  assert.equal((await h.call("POST", "/api/license-plates", { role: "viewer", body: { plateText: "ABC" } })).status, 403);
  const big = await h.call("POST", "/api/license-plates", { role: "operator", body: { plateText: "ABC", imageBase64: "A".repeat(700_001) } });
  assert.equal(big.status, 413);
  assert.equal((await h.call("POST", "/api/license-plates", { role: "operator", body: { plateText: "  " } })).status, 400);
  assert.equal((await h.call("POST", "/api/license-plates", { role: "operator", body: { plateText: "A", confidence: 101 } })).status, 400);

  const ok = await h.call("POST", "/api/license-plates", {
    role: "operator",
    body: { plateText: "ab-12 c", confidence: 88, imageBase64: "data:image/jpeg;base64,AAAA", droneId: "d1" },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.plateText, "AB-12 C");
  assert.match(ok.json.asset.filename, /^plate_AB_12_C_\d+\.png$/);
  assert.equal(ok.json.asset.storagePath, "data:image/png;base64,AAAA");
  assert.equal(ok.json.asset.fileSize, 3);
  assert.equal(ok.json.asset.droneId, "d1");
  assert.equal(ok.json.asset.sessionId, null);

  const noImage = await h.call("POST", "/api/license-plates", { role: "operator", body: { plateText: "XYZ" } });
  assert.equal(noImage.json.asset.storagePath, null);
  assert.equal(noImage.json.asset.fileSize, null);
});

test("drone reads: unknown ids are 404 and fc-state has a default", async () => {
  assert.equal((await h.call("GET", "/api/drones/none", { role: "viewer" })).status, 404);
  assert.equal((await h.call("GET", "/api/drones/none/fc-state", { role: "viewer" })).status, 404);
  const created = await h.call("POST", "/api/drones", { role: "admin", body: { name: "FC", callsign: `FC-${randomBytes(3).toString("hex")}` } });
  assert.equal(created.status, 200);
  const st = await h.call("GET", `/api/drones/${created.json.id}/fc-state`, { role: "viewer" });
  assert.equal(st.status, 200);
  assert.equal(st.json.droneId, created.json.id);
  assert.equal(st.json.missionHash, null);
  assert.equal((await h.call("PATCH", "/api/drones/none/location", { role: "admin", body: { latitude: 1, longitude: 2 } })).status, 404);
  assert.equal((await h.call("PATCH", `/api/drones/${created.json.id}/location`, { role: "admin", body: { latitude: 91, longitude: 2 } })).status, 400);
  const moved = await h.call("PATCH", `/api/drones/${created.json.id}/location`, { role: "admin", body: { latitude: 1, longitude: 2, altitude: 3, heading: 90 } });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.latitude, 1);
});
