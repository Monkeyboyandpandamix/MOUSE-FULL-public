/**
 * The MAVLink mission routes go through the vehicle adapter (server/hal), and
 * drones carry a versioned hardware profile. Runs the real Express app with a
 * FakeVehicleAdapter installed, so no bridge is spawned for vehicle calls.
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { removeAtExit } from "./support/removeAtExit";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-hal-"));
// Random per run; never printed.
const PW = {
  admin: `A1-${randomBytes(12).toString("hex")}`,
  operator: `O1-${randomBytes(12).toString("hex")}`,
  viewer: `V1-${randomBytes(12).toString("hex")}`,
};
const CONN = "tcp:127.0.0.1:5760";

let server: Server;
let base = "";
let hal: typeof import("../../server/hal");
let fake: import("../../server/hal").FakeVehicleAdapter;
let operator = "";
let admin = "";

before(async () => {
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    DEFAULT_ADMIN_PASSWORD: PW.admin,
    DEFAULT_OPERATOR_PASSWORD: PW.operator,
    DEFAULT_VIEWER_PASSWORD: PW.viewer,
    NODE_ENV: "test",
  });
  for (const k of Object.keys(process.env)) {
    if (/^(FIREBASE_|GOOGLE_|GCLOUD_|MOUSE_TELEMETRY_STREAMS|MOUSE_MAVLINK_SIGNING_KEY)/.test(k)) delete process.env[k];
  }
  const { createApp } = await import("../../server/app");
  const { httpServer } = await createApp();
  server = httpServer;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hal = await import("../../server/hal");
  const validator = new hal.BridgeVehicleAdapter({ pythonExec: (await import("../../server/pythonEnv")).PYTHON_EXEC, scriptsDir: path.resolve("scripts") });
  fake = new hal.FakeVehicleAdapter({ connection: CONN, params: { FENCE_MARGIN: 2 }, validator: (w, ap) => validator.validateMission(w, ap) });
  // createApp installed the bridge adapter; the routes must now use this one.
  hal.setVehicleAdapter(fake);
  operator = await login("operator");
  admin = await login("admin");
});

// Tests share CONN as different users; each starts with no command lease held.
beforeEach(async () => {
  const { commandLeases } = await import("../../server/routes/shared");
  commandLeases.clear();
});

after(async () => {
  try {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    removeAtExit(dataDir);
  } finally {
    setImmediate(() => process.exit(process.exitCode ?? 0));
  }
});

async function call(method: string, p: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers["x-session-token"] = opts.token;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + p, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

async function login(username: keyof typeof PW): Promise<string> {
  const r = await call("POST", "/api/auth/login", { body: { username, password: PW[username] } });
  assert.equal(r.status, 200, `login ${username}`);
  return r.json.sessionToken;
}

const wp = (o: Record<string, unknown> = {}) => ({ lat: -35.3632, lng: 149.1652, altitude: 30, action: "flythrough", ...o });
const q = encodeURIComponent(CONN);

test("mission upload, download and diff go through the vehicle adapter", async () => {
  const mission = [wp(), wp({ lat: -35.3628, altitude: 40 }), wp({ action: "do_jump", actionParams: { targetSeq: 1, repeatCount: 2 } })];
  const before = fake.calls.length;
  const up = await call("POST", "/api/mavlink/mission/upload", { token: operator, body: { connectionString: CONN, waypoints: mission } });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.success, true);
  assert.equal(up.json.uploadedItems, 4, "three waypoints plus the ArduPilot home placeholder");
  assert.deepEqual(fake.calls.slice(before).map((c) => c[0]), ["uploadMission"]);

  const down = await call("GET", `/api/mavlink/mission/download?connectionString=${q}`, { token: operator });
  assert.equal(down.status, 200, down.text);
  assert.equal(down.json.count, 3);
  assert.equal(down.json.waypoints[2].actionParams.targetSeq, 1);
  assert.ok(down.json.home, "ArduPilot keeps home at seq 0");

  const same = await call("POST", "/api/mavlink/mission/diff", { token: operator, body: { connectionString: CONN, waypoints: mission } });
  assert.equal(same.status, 200, same.text);
  assert.equal(same.json.identical, true, JSON.stringify(same.json.changes));
  const moved = await call("POST", "/api/mavlink/mission/diff", { token: operator, body: { connectionString: CONN, waypoints: [wp({ altitude: 90 }), mission[1], mission[2]] } });
  assert.equal(moved.json.identical, false);
  assert.equal(moved.json.changes[0].type, "update");
});

test("an adapter refusal keeps the route's status code and reports the vehicle's message", async () => {
  const r = await call("POST", "/api/mavlink/mission/upload", { token: operator, body: { connectionString: "tcp:127.0.0.1:5999", waypoints: [wp()] } });
  assert.equal(r.status, 500);
  assert.match(r.json.error, /No heartbeat/);
  const bad = await call("POST", "/api/mavlink/mission/upload", { token: operator, body: { connectionString: CONN, waypoints: [wp({ altitude: 300 })] } });
  assert.equal(bad.status, 500);
  assert.match(bad.json.error, /altitude/);
});

test("with no error text from the bridge, the routes keep their old default messages", async () => {
  const silent: any = new Proxy({}, {
    get: (_t, prop) => (prop === "kind" ? "silent" : async () => ({ ok: false, reason: "invalid-response", error: null })),
  });
  const previous = hal.setVehicleAdapter(silent);
  try {
    const up = await call("POST", "/api/mavlink/mission/upload", { token: operator, body: { connectionString: CONN, waypoints: [wp()] } });
    assert.equal(up.json.error, "Invalid mission bridge response");
    const fence = await call("GET", `/api/mavlink/fence/download?connectionString=${q}`, { token: operator });
    assert.equal(fence.json.error, "Invalid response from fence bridge");
    const rally = await call("GET", `/api/mavlink/rally/download?connectionString=${q}`, { token: operator });
    assert.equal(rally.json.error, "Invalid rally bridge response");
  } finally {
    hal.setVehicleAdapter(previous);
  }
});

test("fence and rally points go through the vehicle adapter", async () => {
  const zone = { type: "polygon", enabled: true, name: "Field", points: [{ lat: -35.36, lng: 149.16 }, { lat: -35.36, lng: 149.17 }, { lat: -35.37, lng: 149.17 }] };
  const up = await call("POST", "/api/mavlink/fence/upload", { token: admin, body: { connectionString: CONN, zones: [zone] } });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.uploadedPoints, 3);
  assert.equal(up.json.zoneName, "Field");
  const down = await call("GET", `/api/mavlink/fence/download?connectionString=${q}`, { token: operator });
  assert.equal(down.json.count, 3);

  fake.armed = true;
  try {
    const armed = await call("POST", "/api/mavlink/fence/upload", { token: admin, body: { connectionString: CONN, zones: [zone] } });
    assert.equal(armed.status, 500);
    assert.match(armed.json.error, /armed/);
  } finally {
    fake.armed = false;
  }

  // Same user as the fence upload: that upload took the drone's command lease.
  const rally = await call("POST", "/api/mavlink/rally/upload", { token: admin, body: { connectionString: CONN, points: [{ lat: -35.36, lng: 149.16, altitude: 30 }] } });
  assert.equal(rally.status, 200, rally.text);
  const back = await call("GET", `/api/mavlink/rally/download?connectionString=${q}`, { token: operator });
  assert.equal(back.json.count, 1);
});

test("drones store a versioned hardware profile; the server owns its revision", async () => {
  const created = await call("POST", "/api/drones", {
    token: admin,
    body: { name: "Hex 1", callsign: `HEX-${randomBytes(3).toString("hex")}`, hardwareProfile: { schemaVersion: 1, autopilot: "px4", flightController: "Pixhawk 6C", revision: 41 } },
  });
  assert.equal(created.status, 200, created.text);
  const id = created.json.id;
  assert.equal(created.json.hardwareProfile.autopilot, "px4");
  assert.equal(created.json.hardwareProfile.revision, 1, "a client cannot pick the revision");
  assert.equal(created.json.hardwareProfile.source, "manual");

  const next = await call("PATCH", `/api/drones/${id}`, { token: admin, body: { hardwareProfile: { schemaVersion: 1, autopilot: "ardupilot", revision: 1 } } });
  assert.equal(next.status, 200, next.text);
  assert.equal(next.json.hardwareProfile.revision, 2);
  const stored = await call("GET", `/api/drones/${id}`, { token: admin });
  assert.equal(stored.json.hardwareProfile.autopilot, "ardupilot");

  const stale = await call("PATCH", `/api/drones/${id}`, { token: admin, body: { hardwareProfile: { schemaVersion: 1, autopilot: "px4", revision: 1 } } });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.revision, 2);

  const newer = await call("PATCH", `/api/drones/${id}`, { token: admin, body: { hardwareProfile: { schemaVersion: 2, autopilot: "px4" } } });
  assert.equal(newer.status, 400, "a format this server does not know is refused");
  const unknownField = await call("PATCH", `/api/drones/${id}`, { token: admin, body: { hardwareProfile: { schemaVersion: 1, autopilot: "px4", refusesConditionChangeAlt: false } } });
  assert.equal(unknownField.status, 400, "capabilities are not stored in a profile");

  const untouched = await call("PATCH", `/api/drones/${id}`, { token: admin, body: { name: "Hex 1b" } });
  assert.equal(untouched.json.hardwareProfile.revision, 2, "other edits leave the profile alone");
});

test("mission validate uses the drone's hardware profile when the request names no autopilot", async () => {
  const mission = [wp(), { action: "condition_change_alt", actionParams: { rateMps: 1, targetAltM: 40 } }, wp({ altitude: 40 })];
  const mk = async (autopilot: string) => {
    const r = await call("POST", "/api/drones", { token: admin, body: { name: autopilot, callsign: `V-${randomBytes(3).toString("hex")}`, hardwareProfile: { schemaVersion: 1, autopilot } } });
    assert.equal(r.status, 200, r.text);
    return r.json.id as string;
  };
  const px4 = await mk("px4");
  const ardupilot = await mk("ardupilot");

  // Both autopilots refuse change-altitude items (PX4 since the PX4 SITL run), each with its own reason,
  // so the reason shows which rules were applied.
  const viaPx4 = await call("POST", "/api/mavlink/mission/validate", { token: operator, body: { waypoints: mission, droneId: px4 } });
  assert.equal(viaPx4.status, 400, viaPx4.text);
  assert.match(viaPx4.json.errors[0], /PX4 does not support 'change altitude'/);
  const viaArdu = await call("POST", "/api/mavlink/mission/validate", { token: operator, body: { waypoints: mission, droneId: ardupilot } });
  assert.equal(viaArdu.status, 400, viaArdu.text);
  assert.match(viaArdu.json.errors[0], /ArduPilot does not support 'change altitude'/);
  // The request's own autopilot wins; with neither, ArduPilot as before.
  const named = await call("POST", "/api/mavlink/mission/validate", { token: operator, body: { waypoints: mission, droneId: ardupilot, autopilot: "px4" } });
  assert.equal(named.status, 400, named.text);
  assert.match(named.json.errors[0], /PX4 does not support/);
  const generic = await call("POST", "/api/mavlink/mission/validate", { token: operator, body: { waypoints: mission, droneId: ardupilot, autopilot: "generic" } });
  assert.equal(generic.status, 200, generic.text);
  const neither = await call("POST", "/api/mavlink/mission/validate", { token: operator, body: { waypoints: mission } });
  assert.equal(neither.status, 400);
  assert.match(neither.json.errors[0], /ArduPilot does not support/);
});
