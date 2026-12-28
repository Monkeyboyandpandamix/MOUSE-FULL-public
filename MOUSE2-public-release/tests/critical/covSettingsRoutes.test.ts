/**
 * App configuration, settings, operator preferences, the Settings-panel
 * connection test and the debug event log over HTTP (server/routes/appConfig.ts,
 * operator.ts, debugEvents.ts and the services behind them).
 *
 * The connection test only ever reaches 127.0.0.1 here (a listener this test
 * opens); public addresses are refused before any socket is made.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { useRouteHarness } from "./support/routeHarness";

const h = useRouteHarness();

// ---- Runtime config, app config, settings ----

test("runtime-config needs a session and reports a ground station by default", async () => {
  // Listed in PUBLIC_API_PATHS, but routes.ts also mounts requireAuth on it.
  assert.equal((await h.call("GET", "/api/runtime-config")).status, 401);
  const r = await h.call("GET", "/api/runtime-config", { role: "viewer" });
  assert.equal(r.status, 200);
  assert.equal(r.json.deviceRole, "GROUND");
  assert.equal(r.json.isOnboard, false);
  assert.equal(r.json.mavlinkDefaults, null);
});

test("app config: any signed-in user reads, system_settings writes, unknown keys are refused", async () => {
  assert.equal((await h.call("GET", "/api/app-config")).status, 401);
  const snap = await h.call("GET", "/api/app-config", { role: "viewer" });
  assert.equal(snap.status, 200);
  assert.ok(snap.json.keys.includes("ui.theme"));
  assert.equal(snap.json.snapshot["ui.theme"], "dark");

  const one = await h.call("GET", "/api/app-config/ui.theme", { role: "viewer" });
  assert.deepEqual(one.json, { success: true, key: "ui.theme", value: "dark" });
  assert.equal((await h.call("GET", "/api/app-config/no.such.key", { role: "viewer" })).status, 404);

  assert.equal((await h.call("PUT", "/api/app-config/ui.theme", { role: "viewer", body: { value: "light" } })).status, 403);
  assert.equal((await h.call("PATCH", "/api/app-config", { role: "viewer", body: { "ui.theme": "light" } })).status, 403);
  assert.equal((await h.call("PUT", "/api/app-config/no.such.key", { role: "operator", body: { value: 1 } })).status, 404);

  const put = await h.call("PUT", "/api/app-config/ui.theme", { role: "operator", body: { value: "light" } });
  assert.deepEqual(put.json, { success: true, key: "ui.theme", value: "light" });
  assert.equal((await h.call("GET", "/api/app-config/ui.theme", { role: "viewer" })).json.value, "light");

  // A body without "value" is stored whole.
  const raw = await h.call("PUT", "/api/app-config/hardware.config", { role: "operator", body: { motors: 6 } });
  assert.deepEqual(raw.json.value, { motors: 6 });

  // Persisted through storage, under the appConfig category.
  const stored = await h.call("GET", "/api/settings/appConfig", { role: "operator" });
  assert.ok(stored.json.some((s: any) => s.key === "ui.theme" && s.value === "light"));
});

test("an app-config patch with one unknown key applies nothing", async () => {
  await h.call("PUT", "/api/app-config/ui.theme", { role: "admin", body: { value: "dark" } });
  const bad = await h.call("PATCH", "/api/app-config", { role: "admin", body: { "ui.theme": "system", "bogus.key": 1 } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /bogus\.key/);
  assert.equal((await h.call("GET", "/api/app-config/ui.theme", { role: "viewer" })).json.value, "dark");

  const ok = await h.call("PATCH", "/api/app-config", { role: "admin", body: { patch: { "ui.theme": "system", "hardware.motorCount": 8 } } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.snapshot["ui.theme"], "system");
  assert.equal(ok.json.snapshot["hardware.motorCount"], 8);
  const flat = await h.call("PATCH", "/api/app-config", { role: "admin", body: { "hardware.motorCount": 4 } });
  assert.equal(flat.json.snapshot["hardware.motorCount"], 4);
});

test("settings: system_settings only, validated, and readable by category", async () => {
  assert.equal((await h.call("GET", "/api/settings/general", { role: "viewer" })).status, 403);
  assert.equal((await h.call("POST", "/api/settings", { role: "viewer", body: { key: "k", value: 1, category: "c" } })).status, 403);
  const bad = await h.call("POST", "/api/settings", { role: "operator", body: { value: 1 } });
  assert.equal(bad.status, 400);
  const cat = `cat${randomBytes(3).toString("hex")}`;
  const ok = await h.call("POST", "/api/settings", { role: "operator", body: { key: "alpha", value: { on: true }, category: cat } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.key, "alpha");
  const again = await h.call("POST", "/api/settings", { role: "operator", body: { key: "alpha", value: { on: false }, category: cat } });
  assert.equal(again.status, 200);
  const list = await h.call("GET", `/api/settings/${cat}`, { role: "operator" });
  assert.equal(list.json.length, 1, "an upsert, not a second row");
  assert.deepEqual(list.json[0].value, { on: false });
});

// ---- Operator preferences ----

test("operator preferences are per user and default to nothing selected", async () => {
  assert.equal((await h.call("GET", "/api/operator/preferences")).status, 401);
  const empty = await h.call("GET", "/api/operator/preferences", { role: "viewer" });
  assert.deepEqual(empty.json, { selectedDroneId: null, cameraSettings: null });

  const set = await h.call("PATCH", "/api/operator/preferences", { role: "operator", body: { selectedDroneId: "drone-7" } });
  assert.equal(set.status, 200);
  assert.equal(set.json.selectedDroneId, "drone-7");
  assert.equal((await h.call("GET", "/api/operator/preferences", { role: "operator" })).json.selectedDroneId, "drone-7");
  // Another user's selection is untouched.
  assert.equal((await h.call("GET", "/api/operator/preferences", { role: "viewer" })).json.selectedDroneId, null);

  // Omitting the field keeps it; an empty value clears it.
  const keep = await h.call("PATCH", "/api/operator/preferences", { role: "operator", body: {} });
  assert.equal(keep.json.selectedDroneId, "drone-7");
  const clear = await h.call("PATCH", "/api/operator/preferences", { role: "operator", body: { selectedDroneId: "" } });
  assert.equal(clear.json.selectedDroneId, null);
});

test("OperatorPreferenceService: selected drone and camera settings round-trip", async () => {
  const { operatorPreferenceService: svc } = await import("../../server/services/index.js");
  const user = `svc-${randomBytes(4).toString("hex")}`;
  assert.equal(svc.getPreferences(user), undefined);
  assert.equal(svc.getSelectedDrone(user), null);
  const created = svc.setSelectedDrone(user, "d1");
  assert.equal(created.selectedDroneId, "d1");
  assert.equal(created.cameraSettings, null);
  const updated = svc.setSelectedDrone(user, "d2");
  assert.equal(updated.selectedDroneId, "d2");
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal(svc.getSelectedDrone(user), "d2");

  const cam = svc.updatePreferences(user, { cameraSettings: { zoom: 2, mode: "ir" } });
  assert.deepEqual(cam.cameraSettings, { zoom: 2, mode: "ir" });
  assert.equal(cam.selectedDroneId, "d2", "unspecified fields are kept");

  const fresh = `svc-${randomBytes(4).toString("hex")}`;
  const ins = svc.updatePreferences(fresh, { cameraSettings: { zoom: 1 } });
  assert.deepEqual(ins.cameraSettings, { zoom: 1 });
  assert.equal(ins.selectedDroneId, null);

  // A corrupt stored value reads as "no camera settings" rather than throwing.
  const { getDb } = await import("../../server/db/client.js");
  getDb().prepare("UPDATE operator_preferences SET cameraSettings = ? WHERE userId = ?").run("{not json", fresh);
  assert.equal(svc.getPreferences(fresh)!.cameraSettings, null);
});

// ---- Connection test (Settings panel) ----

async function connTest(body: unknown, role: "operator" | "viewer" = "operator") {
  return h.call("POST", "/api/connections/test", { role, body });
}

test("connection test: system_settings only; serial probes only serial device paths", async () => {
  assert.equal((await connTest({ device: "gps" }, "viewer")).status, 403);
  const noPort = await connTest({ device: "fc", settings: { connectionType: "usb" } });
  assert.equal(noPort.json.success, false);
  assert.match(noPort.json.error, /not set/);
  // RI-SEC4: not a file-existence oracle.
  for (const port of ["/etc/passwd", "/dev/../etc/passwd", "relative/path"]) {
    const r = await connTest({ device: "fc", settings: { connectionType: "gpio", fcPort: port } });
    assert.equal(r.json.success, false, port);
    assert.match(r.json.error, /Not a serial device path/, port);
  }
  const missing = await connTest({ device: "fc", settings: { connectionType: "usb", fcPort: "/dev/ttyNOSUCH9" } });
  assert.equal(missing.json.success, false);
  assert.match(missing.json.error, /not found/);

  const can = await connTest({ device: "fc", settings: { connectionType: "can", canBusId: "2" } });
  assert.equal(can.json.success, true);
  assert.equal(can.json.simulated, true);
  assert.match(can.json.message, /Bus 2/);
  assert.equal((await connTest({ device: "fc", settings: { connectionType: "udp" } })).json.success, true);
});

test("connection test: GPS, LiDAR and unknown devices", async () => {
  assert.equal((await connTest({ device: "gps", settings: { gpsEnabled: false } })).json.success, false);
  assert.equal((await connTest({ device: "gps" })).json.success, true);
  assert.equal((await connTest({ device: "lidar", settings: { lidarEnabled: false } })).json.success, false);
  const lidar = await connTest({ device: "lidar", settings: { lidarAddress: "0x10" } });
  assert.match(lidar.json.message, /0x10/);
  const unknown = await connTest({ device: "toaster" });
  assert.equal(unknown.json.success, false);
  assert.match(unknown.json.error, /Unsupported/);
});

test("connection test: the camera probe reaches only private addresses and valid ports", async () => {
  const skip = await connTest({ device: "camera", settings: { connectionType: "usb" } });
  assert.match(skip.json.message, /skipped/);
  const unset = await connTest({ device: "camera", settings: { connectionType: "wifi" } });
  assert.match(unset.json.error, /not configured/);
  for (const ip of ["8.8.8.8", "example.com", "0.0.0.0"]) {
    const r = await connTest({ device: "camera", settings: { connectionType: "wifi", droneIp: ip, telemetryPort: 80 } });
    assert.equal(r.json.success, false, ip);
    assert.match(r.json.error, /private\/local/, ip);
  }
  const port = await connTest({ device: "camera", settings: { connectionType: "wifi", droneIp: "127.0.0.1", telemetryPort: 70000 } });
  assert.match(port.json.error, /1\.\.65535/);

  const server = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const open = (server.address() as net.AddressInfo).port;
  try {
    const up = await connTest({ device: "camera", settings: { connectionType: "wifi", droneIp: "127.0.0.1", telemetryPort: open } });
    assert.equal(up.json.success, true);
    assert.equal(up.json.port, open);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  // The same port, now closed.
  const down = await connTest({ device: "camera", settings: { connectionType: "wifi", droneIp: "127.0.0.1", telemetryPort: open } });
  assert.equal(down.json.success, false);
  assert.match(down.json.error, /Could not reach/);
});

// ---- Debug events ----

test("debug routes need system_settings; clearing needs an admin", async () => {
  assert.equal((await h.call("GET", "/api/debug/events", { role: "viewer" })).status, 403);
  assert.equal((await h.call("POST", "/api/debug/events/clear", { role: "viewer" })).status, 403);
  // Generate a few events (a follow request with no link records one).
  await h.call("POST", "/api/drone/follow", { role: "operator", body: { targetId: "dbg" } });

  const ev = await h.call("GET", "/api/debug/events?limit=5000", { role: "operator" });
  assert.equal(ev.status, 200);
  assert.ok(ev.json.returned <= 500, "limit is capped");
  assert.ok(ev.json.events.some((e: any) => e.source === "drone.follow"));

  const filtered = await h.call("GET", "/api/debug/events?source=DRONE.FOLLOW&level=info&limit=1", { role: "operator" });
  assert.equal(filtered.json.returned, 1);
  assert.equal(filtered.json.events[0].source, "drone.follow");
  const none = await h.call("GET", "/api/debug/events?level=nonexistent", { role: "operator" });
  assert.equal(none.json.total, 0);

  const opClear = await h.call("POST", "/api/debug/events/clear", { role: "operator" });
  assert.equal(opClear.status, 403);
  const cleared = await h.call("POST", "/api/debug/events/clear", { role: "admin" });
  assert.equal(cleared.status, 200);
  assert.ok(cleared.json.cleared >= 1);
  const after = await h.call("GET", "/api/debug/events", { role: "admin" });
  assert.equal(after.json.total, 1);
  assert.equal(after.json.events[0].source, "debug.events");
  assert.equal(after.json.events[0].details.cleared, cleared.json.cleared);
});

test("debug system report: cloud unconfigured, probe recorded, no credentials", async () => {
  assert.equal((await h.call("GET", "/api/debug/system", { role: "viewer" })).status, 403);
  const r = await h.call("GET", "/api/debug/system", { role: "operator" });
  assert.equal(r.status, 200);
  assert.equal(r.json.cloud.enabled, false);
  assert.equal(r.json.cloud.probe.configured, false);
  assert.equal(r.json.cloud.probe.success, false);
  assert.match(r.json.cloud.probe.error, /not configured/);
  assert.equal(r.json.runtime.pid, process.pid);
  assert.ok(r.json.runtime.activeUserSessions >= 3);
  assert.ok(r.json.debug.totalEvents >= 1);
  assert.equal(typeof r.json.commandDispatch.totalEvents, "number");
  for (const secret of ["serviceAccountJson", "serviceAccountBase64", "serviceAccountPath", "privateKey", "private_key"]) {
    assert.equal(r.text.includes(secret), false, secret);
  }
  const firstAt = r.json.cloud.lastProbeAt;

  const cached = await h.call("GET", "/api/debug/system", { role: "operator" });
  assert.equal(cached.json.cloud.lastProbeAt, firstAt, "the probe result is reused unless asked");
  await new Promise((res) => setTimeout(res, 5));
  const forced = await h.call("GET", "/api/debug/system?probe=yes", { role: "operator" });
  assert.notEqual(forced.json.cloud.lastProbeAt, firstAt);

  const manual = await h.call("POST", "/api/debug/system/probe", { role: "operator" });
  assert.equal(manual.status, 200);
  assert.equal(manual.json.probe.configured, false);
  const events = await h.call("GET", "/api/debug/events?source=debug.system", { role: "operator" });
  assert.ok(events.json.events.some((e: any) => e.message === "Manual system debug probe failed" && e.level === "error"));
});
