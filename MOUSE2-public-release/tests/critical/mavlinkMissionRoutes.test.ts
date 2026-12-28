/**
 * MAVLink mission, fence and rally upload/download (server/routes/mavlinkMission.ts)
 * over HTTP through createApp(), with a FakeVehicleAdapter installed in the HAL
 * (as halRoutes.test.ts does), so no bridge runs and no vehicle is needed.
 *
 * Covers what halRoutes.test.ts does not: sessions and roles, input the route
 * refuses before it reaches the vehicle, the command lease (a second user is
 * refused; reads and plans are not; a failed upload takes no lease), the
 * circle-to-polygon fence conversion, zone selection, the drift record
 * (/api/drones/:id/fc-state) and diff entries for added and removed items.
 *
 * Mission content checks are the mission bridge's own offline validator, as
 * in halRoutes.test.ts. Passwords are random per run and never printed.
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { removeAtExit } from "./support/removeAtExit";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-mission-"));
const PW = {
  admin: `A1-${randomBytes(12).toString("hex")}`,
  operator: `O1-${randomBytes(12).toString("hex")}`,
  viewer: `V1-${randomBytes(12).toString("hex")}`,
};
type Role = keyof typeof PW;
const CONN = "tcp:127.0.0.1:5760";
const q = encodeURIComponent(CONN);

let server: Server;
let base = "";
let hal: typeof import("../../server/hal");
let fake: import("../../server/hal").FakeVehicleAdapter;
const tokens: Record<Role, string> = { admin: "", operator: "", viewer: "" };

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
  fake = new hal.FakeVehicleAdapter({ connection: CONN, validator: (w, ap) => validator.validateMission(w, ap) });
  hal.setVehicleAdapter(fake);
  for (const role of Object.keys(PW) as Role[]) {
    const r = await call("POST", "/api/auth/login", { body: { username: role, password: PW[role] } });
    assert.equal(r.status, 200, `login ${role}`);
    tokens[role] = r.json.sessionToken;
  }
});

beforeEach(async () => {
  const { commandLeases } = await import("../../server/routes/shared");
  commandLeases.clear();
  fake.armed = false;
  fake.reachable = true;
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

async function call(method: string, p: string, opts: { role?: Role; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  const token = opts.token ?? (opts.role ? tokens[opts.role] : undefined);
  if (token) headers["x-session-token"] = token;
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

const wp = (o: Record<string, unknown> = {}) => ({ lat: -35.3632, lng: 149.1652, altitude: 30, action: "flythrough", ...o });
const square = (name = "Field", o: Record<string, unknown> = {}) => ({
  type: "polygon",
  enabled: true,
  name,
  points: [{ lat: -35.36, lng: 149.16 }, { lat: -35.36, lng: 149.17 }, { lat: -35.37, lng: 149.17 }],
  ...o,
});
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** Every route of the module that reaches the vehicle, with a valid request. */
const ROUTES: Array<{ name: string; method: string; path: string; body?: unknown }> = [
  { name: "mission upload", method: "POST", path: "/api/mavlink/mission/upload", body: { connectionString: CONN, waypoints: [wp()] } },
  { name: "mission download", method: "GET", path: `/api/mavlink/mission/download?connectionString=${q}` },
  { name: "mission validate", method: "POST", path: "/api/mavlink/mission/validate", body: { waypoints: [wp()] } },
  { name: "mission diff", method: "POST", path: "/api/mavlink/mission/diff", body: { connectionString: CONN, waypoints: [wp()] } },
  { name: "fence upload", method: "POST", path: "/api/mavlink/fence/upload", body: { connectionString: CONN, zones: [square()] } },
  { name: "fence download", method: "GET", path: `/api/mavlink/fence/download?connectionString=${q}` },
  { name: "rally upload", method: "POST", path: "/api/mavlink/rally/upload", body: { connectionString: CONN, points: [{ lat: -35.36, lng: 149.16, altitude: 30 }] } },
  { name: "rally download", method: "GET", path: `/api/mavlink/rally/download?connectionString=${q}` },
];

test("every mission, fence and rally route needs a session", async () => {
  const before = fake.calls.length;
  for (const r of ROUTES) {
    const res = await call(r.method, r.path, { body: r.body });
    assert.equal(res.status, 401, r.name);
    const forged = await call(r.method, r.path, { token: "not-a-session", body: r.body });
    assert.equal(forged.status, 401, `${r.name} with a made-up token`);
  }
  assert.equal(fake.calls.length, before, "nothing reached the vehicle");
});

test("a viewer can neither read nor change the vehicle's mission, fence or rally points", async () => {
  const before = fake.calls.length;
  for (const r of ROUTES) {
    const res = await call(r.method, r.path, { role: "viewer", body: r.body });
    assert.equal(res.status, 403, r.name);
    assert.match(res.json.error, r.path.includes("/fence/") ? /manage_geofences/ : /mission_planning/, r.name);
  }
  assert.equal(fake.calls.length, before, "nothing reached the vehicle");
});

test("an operator can run every route", async () => {
  for (const r of ROUTES) {
    const res = await call(r.method, r.path, { role: "operator", body: r.body });
    assert.equal(res.status, 200, `${r.name}: ${res.text}`);
  }
});

test("an admin can run every route", async () => {
  for (const r of ROUTES) {
    const res = await call(r.method, r.path, { role: "admin", body: r.body });
    assert.equal(res.status, 200, `${r.name}: ${res.text}`);
  }
});

test("requests refused for their content never reach the vehicle", async () => {
  const cases: Array<[string, string, unknown, RegExp]> = [
    ["POST", "/api/mavlink/mission/upload", { waypoints: [wp()] }, /connectionString is required/],
    ["POST", "/api/mavlink/mission/upload", { connectionString: "   ", waypoints: [wp()] }, /connectionString is required/],
    ["POST", "/api/mavlink/mission/upload", { connectionString: CONN }, /waypoints are required/],
    ["POST", "/api/mavlink/mission/upload", { connectionString: CONN, waypoints: [] }, /waypoints are required/],
    ["POST", "/api/mavlink/mission/upload", { connectionString: CONN, waypoints: { 0: wp() } }, /waypoints are required/],
    ["POST", "/api/mavlink/mission/validate", { waypoints: [] }, /waypoints are required/],
    ["POST", "/api/mavlink/mission/diff", { waypoints: [wp()] }, /connectionString is required/],
    ["POST", "/api/mavlink/mission/diff", { connectionString: CONN, waypoints: [] }, /waypoints are required/],
    ["POST", "/api/mavlink/fence/upload", { zones: [square()] }, /connectionString is required/],
    ["POST", "/api/mavlink/fence/upload", { connectionString: CONN, zones: [] }, /zones are required/],
    ["POST", "/api/mavlink/fence/upload", { connectionString: CONN, zones: [square("A", { enabled: false })] }, /no enabled zones/],
    ["POST", "/api/mavlink/fence/upload", { connectionString: CONN, zones: [square("A", { points: [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }] })] }, /cannot be converted/],
    ["POST", "/api/mavlink/fence/upload", { connectionString: CONN, zones: [square("A", { points: [{ lat: 1, lng: 1 }, { lat: "x", lng: 2 }, { lat: 3, lng: null }] })] }, /cannot be converted/],
    ["POST", "/api/mavlink/fence/upload", { connectionString: CONN, zones: [{ type: "circle", enabled: true, center: { lat: -35.36, lng: 149.16 }, radius: 0 }] }, /cannot be converted/],
    ["POST", "/api/mavlink/fence/upload", { connectionString: CONN, zones: [{ type: "unknown", enabled: true }] }, /cannot be converted/],
    ["POST", "/api/mavlink/rally/upload", { points: [] }, /connectionString is required/],
  ];
  const getCases: Array<[string, RegExp]> = [
    ["/api/mavlink/mission/download", /connectionString is required/],
    ["/api/mavlink/fence/download", /connectionString is required/],
    ["/api/mavlink/rally/download?connectionString=", /connectionString is required/],
  ];
  const before = fake.calls.length;
  for (const [method, p, body, msg] of cases) {
    const r = await call(method, p, { role: "operator", body });
    assert.equal(r.status, 400, `${p} ${JSON.stringify(body)}: ${r.text}`);
    assert.equal(r.json.success, false);
    assert.match(r.json.error, msg, p);
  }
  for (const [p, msg] of getCases) {
    const r = await call("GET", p, { role: "operator" });
    assert.equal(r.status, 400, p);
    assert.match(r.json.error, msg);
  }
  assert.deepEqual(fake.calls.slice(before), [], "nothing reached the vehicle");
});

test("a connection string the server does not accept is refused, not opened", async () => {
  for (const bad of ["tcp:127.0.0.1:5760 --baud 1", "/etc/passwd", "tcp:127.0.0.1:99999"]) {
    const r = await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: bad, waypoints: [wp()] } });
    assert.notEqual(r.status, 200, bad);
    assert.equal(r.json?.success, false, bad);
  }
});

test("a circle zone is uploaded as an 18-point polygon on the circle", async () => {
  const center = { lat: -35.3632, lng: 149.1652 };
  const radius = 200;
  const r = await call("POST", "/api/mavlink/fence/upload", { role: "operator", body: { connectionString: CONN, zones: [{ type: "circle", enabled: true, name: "Ring", center, radius }] } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.uploadedPoints, 18);
  assert.equal(r.json.zoneName, "Ring");
  const down = await call("GET", `/api/mavlink/fence/download?connectionString=${q}`, { role: "operator" });
  assert.equal(down.json.count, 18);
  for (const p of down.json.points) {
    const dy = (p.lat - center.lat) * 111320;
    const dx = (p.lng - center.lng) * 111320 * Math.cos((center.lat * Math.PI) / 180);
    const d = Math.hypot(dx, dy);
    assert.ok(Math.abs(d - radius) < 1, `point ${d.toFixed(2)} m from the centre`);
  }
});

test("the first enabled zone is uploaded; points that are not numbers are dropped", async () => {
  const pts = [{ lat: -35.36, lng: 149.16 }, { lat: "bad", lng: 149.165 }, { lat: -35.36, lng: 149.17 }, { lat: -35.37, lng: 149.17 }];
  const r = await call("POST", "/api/mavlink/fence/upload", {
    role: "operator",
    body: { connectionString: CONN, zones: [square("Off", { enabled: false }), square("On", { points: pts }), square("Later")] },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.zoneName, "On");
  assert.equal(r.json.uploadedPoints, 3);
});

test("an armed vehicle refuses a fence upload and the route reports it", async () => {
  fake.armed = true;
  const r = await call("POST", "/api/mavlink/fence/upload", { role: "operator", body: { connectionString: CONN, zones: [square()] } });
  assert.equal(r.status, 500);
  assert.match(r.json.error, /armed/);
});

test("the command lease: another user is refused while one holds the drone; reads and plans are not", async () => {
  const up = await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: CONN, waypoints: [wp()] } });
  assert.equal(up.status, 200, up.text);

  // The admin has emergency_override, but an upload only makes a vehicle safer by accident: refused.
  for (const [p, body] of [
    ["/api/mavlink/mission/upload", { connectionString: CONN, waypoints: [wp()] }],
    // The same link spelled differently is the same drone.
    ["/api/mavlink/mission/upload", { connectionString: "tcp:localhost:5760", waypoints: [wp()] }],
    ["/api/mavlink/fence/upload", { connectionString: CONN, zones: [square()] }],
    ["/api/mavlink/rally/upload", { connectionString: CONN, points: [] }],
  ] as const) {
    const before = fake.calls.length;
    const r = await call("POST", p, { role: "admin", body });
    assert.equal(r.status, 409, `${p} ${JSON.stringify(body)}: ${r.text}`);
    assert.match(r.json.error, /Drone controlled by/, p);
    assert.match(r.json.lease.heldBy, /operator/i, `${p}: held by the operator`);
    assert.equal(fake.calls.length, before, `${p} must not reach the vehicle`);
  }

  // Validating, diffing and downloading do not change the vehicle and need no lease.
  const validate = await call("POST", "/api/mavlink/mission/validate", { role: "admin", body: { waypoints: [wp()] } });
  assert.equal(validate.status, 200, validate.text);
  const diff = await call("POST", "/api/mavlink/mission/diff", { role: "admin", body: { connectionString: CONN, waypoints: [wp()] } });
  assert.equal(diff.status, 200, diff.text);
  const down = await call("GET", `/api/mavlink/mission/download?connectionString=${q}`, { role: "admin" });
  assert.equal(down.status, 200, down.text);

  // The holder keeps working.
  const again = await call("POST", "/api/mavlink/rally/upload", { role: "operator", body: { connectionString: CONN, points: [{ lat: -35.36, lng: 149.16, alt: 25 }] } });
  assert.equal(again.status, 200, again.text);
  const rally = await call("GET", `/api/mavlink/rally/download?connectionString=${q}`, { role: "operator" });
  assert.deepEqual(rally.json.points, [{ lat: -35.36, lng: 149.16, altitude: 25 }], "alt is accepted for altitude");
});

test("an upload the vehicle refuses takes no lease", async () => {
  const refused = await call("POST", "/api/mavlink/mission/upload", { role: "admin", body: { connectionString: CONN, waypoints: [wp({ altitude: 300 })] } });
  assert.equal(refused.status, 500, refused.text);
  fake.reachable = false;
  const lost = await call("POST", "/api/mavlink/fence/upload", { role: "admin", body: { connectionString: CONN, zones: [square()] } });
  assert.equal(lost.status, 500, lost.text);
  assert.match(lost.json.error, /No heartbeat/);
  fake.reachable = true;
  const other = await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: CONN, waypoints: [wp()] } });
  assert.equal(other.status, 200, `the admin's failed uploads must not hold the drone: ${other.text}`);
});

test("uploads record what was applied for the drone on that link only", async () => {
  const mk = async (connectionString: string) => {
    const r = await call("POST", "/api/drones", { role: "admin", body: { name: "Quad", callsign: `Q-${randomBytes(3).toString("hex")}`, connectionString } });
    assert.equal(r.status, 200, r.text);
    return r.json.id as string;
  };
  const elsewhere = await mk("serial:/dev/ttyUSB9");
  const onLink = await mk(CONN);
  const state = async (id: string) => (await call("GET", `/api/drones/${id}/fc-state`, { role: "operator" })).json;
  const settle = () => new Promise((r) => setTimeout(r, 100));
  const waitFor = async (id: string, hash: string) => {
    let s: any = null;
    for (let i = 0; i < 50 && s?.missionHash !== hash; i++) {
      s = await state(id);
      if (s?.missionHash !== hash) await new Promise((r) => setTimeout(r, 20));
    }
    return s;
  };

  const mission = [wp(), wp({ altitude: 45 })];
  // Named, and it is the drone on this link: recorded, with who applied it.
  const up = await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: CONN, waypoints: mission, droneId: onLink } });
  assert.equal(up.status, 200, up.text);
  const s1 = await waitFor(onLink, sha(mission));
  assert.equal(s1.missionHash, sha(mission));
  assert.ok(s1.mission.appliedBy, "who applied it is recorded");

  // Named, but that drone is on another link: it was sent nothing, so nothing is recorded for it.
  const other = [wp({ altitude: 50 })];
  const up2 = await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: CONN, waypoints: other, droneId: elsewhere } });
  assert.equal(up2.status, 200, up2.text);
  await settle();
  assert.notEqual((await state(elsewhere))?.missionHash, sha(other));

  // No droneId: the drone registered on this link gets the record.
  const third = [wp({ altitude: 60 })];
  const up3 = await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: CONN, waypoints: third } });
  assert.equal(up3.status, 200, up3.text);
  assert.equal((await waitFor(onLink, sha(third))).missionHash, sha(third));

  // A refused upload records nothing.
  const changed = [wp({ altitude: 300 })];
  await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: CONN, waypoints: changed, droneId: onLink } });
  await settle();
  assert.equal((await state(onLink)).missionHash, sha(third));
});

test("two different circle fences record different applied hashes (FENCE-HASH)", async () => {
  const r = await call("POST", "/api/drones", { role: "admin", body: { name: "Fence", callsign: `F-${randomBytes(3).toString("hex")}`, connectionString: CONN } });
  const id = r.json.id as string;
  const circle = (radius: number, maxAltitude = 120) => ({ type: "circle", enabled: true, center: { lat: -35.3632, lng: 149.1652 }, radius, maxAltitude });
  const hashAfter = async (zone: unknown) => {
    const up = await call("POST", "/api/mavlink/fence/upload", { role: "operator", body: { connectionString: CONN, zones: [zone], droneId: id } });
    assert.equal(up.status, 200, up.text);
    await new Promise((r) => setTimeout(r, 100)); // the record is written after the drone/link check
    return (await call("GET", `/api/drones/${id}/fc-state`, { role: "operator" })).json.fenceHash as string;
  };
  const small = await hashAfter(circle(100));
  const large = await hashAfter(circle(400));
  const lower = await hashAfter(circle(400, 60));
  assert.notEqual(small, large, "a new radius is a new fence");
  assert.notEqual(large, lower, "a new ceiling is a new fence");
  assert.equal(await hashAfter(circle(100)), small, "the same fence hashes the same");
});

test("diff lists items to add to and remove from the vehicle", async () => {
  const two = [wp(), wp({ lat: -35.3628, altitude: 40 })];
  const up = await call("POST", "/api/mavlink/mission/upload", { role: "operator", body: { connectionString: CONN, waypoints: two } });
  assert.equal(up.status, 200, up.text);

  const more = await call("POST", "/api/mavlink/mission/diff", { role: "operator", body: { connectionString: CONN, waypoints: [...two, wp({ lat: -35.3620 })] } });
  assert.equal(more.json.identical, false);
  assert.equal(more.json.localCount, 3);
  assert.equal(more.json.fcCount, 2);
  assert.deepEqual(more.json.changes.map((c: any) => [c.order, c.type]), [[3, "add_to_fc"]]);

  const fewer = await call("POST", "/api/mavlink/mission/diff", { role: "operator", body: { connectionString: CONN, waypoints: [two[0]] } });
  assert.deepEqual(fewer.json.changes.map((c: any) => [c.order, c.type]), [[2, "remove_from_fc"]]);

  // Within tolerance (0.5 m altitude, 1e-5 deg) is the same mission.
  const near = await call("POST", "/api/mavlink/mission/diff", { role: "operator", body: { connectionString: CONN, waypoints: [wp({ altitude: 30.3 }), two[1]] } });
  assert.equal(near.json.identical, true, JSON.stringify(near.json.changes));
  const action = await call("POST", "/api/mavlink/mission/diff", { role: "operator", body: { connectionString: CONN, waypoints: [wp({ action: "hover" }), two[1]] } });
  assert.deepEqual(action.json.changes.map((c: any) => [c.order, c.type]), [[1, "update"]]);
});

test("an adapter that throws gives a 500 with its message, not a crash", async () => {
  const throwing: any = new Proxy({}, { get: (_t, prop) => (prop === "kind" ? "throwing" : async () => { throw new Error("adapter exploded"); }) });
  const previous = hal.setVehicleAdapter(throwing);
  try {
    for (const r of ROUTES) {
      const res = await call(r.method, r.path, { role: "operator", body: r.body });
      assert.equal(res.status, 500, r.name);
      assert.equal(res.json.error, "adapter exploded", r.name);
    }
  } finally {
    hal.setVehicleAdapter(previous);
  }
});

// FENCE-KIND: the FC fence is a keep-in polygon, so a no-fly zone must never be
// written as the vehicle fence (it would fence the vehicle inside the area it
// has to avoid).
test("a no-fly zone is never uploaded as the vehicle fence", async () => {
  const nofly = square("No-fly", { id: "nf", kind: "exclusion" });
  const keepIn = square("Keep-in", { id: "ki" });
  const before = await call("GET", `/api/mavlink/fence/download?connectionString=${q}`, { role: "operator" });

  const only = await call("POST", "/api/mavlink/fence/upload", { role: "operator", body: { connectionString: CONN, zones: [nofly] } });
  assert.equal(only.status, 400, only.text);
  assert.match(only.json.error, /No enabled keep-in \(inclusion\) zone/);

  const named = await call("POST", "/api/mavlink/fence/upload", { role: "operator", body: { connectionString: CONN, zones: [nofly, keepIn], zoneId: "nf" } });
  assert.equal(named.status, 400, named.text);
  assert.match(named.json.error, /"No-fly" is a no-fly \(exclusion\) zone/);

  const missing = await call("POST", "/api/mavlink/fence/upload", { role: "operator", body: { connectionString: CONN, zones: [keepIn], zoneId: "nope" } });
  assert.equal(missing.status, 400, missing.text);
  assert.match(missing.json.error, /Zone nope is not among the enabled zones/);

  const after = await call("GET", `/api/mavlink/fence/download?connectionString=${q}`, { role: "operator" });
  assert.deepEqual(after.json.points, before.json.points, "the vehicle fence is unchanged");

  // With a no-fly zone listed first, the keep-in zone is the one uploaded and the
  // no-fly zone is reported as left to the server enforcer.
  const ok = await call("POST", "/api/mavlink/fence/upload", { role: "operator", body: { connectionString: CONN, zones: [nofly, keepIn] } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.zoneName, "Keep-in");
  assert.equal(ok.json.zoneId, "ki");
  assert.deepEqual(ok.json.notUploaded, [{ id: "nf", name: "No-fly", kind: "exclusion" }]);
});
