/**
 * HTTP-level tests of the real Express app: every middleware and every route in
 * server/routes.ts and server/routes/*.ts, mounted by createApp() on an ephemeral port with a fresh
 * data directory. Requests go through Node's fetch, so authentication,
 * authorization, validation and headers are tested as a browser meets them.
 *
 * Nothing here reaches a vehicle: requests that would spawn a MAVLink bridge
 * are either refused before it or use a documentation-only address
 * (203.0.113.0/24, never routed).
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { removeAtExit } from "./support/removeAtExit";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-http-"));
// Random per run; never printed or written anywhere but the temp auth file (hashed).
const PW = {
  admin: `A1-${randomBytes(12).toString("hex")}`,
  operator: `O1-${randomBytes(12).toString("hex")}`,
  viewer: `V1-${randomBytes(12).toString("hex")}`,
};

let server: Server;
let base = "";

before(async () => {
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    DEFAULT_ADMIN_PASSWORD: PW.admin,
    DEFAULT_OPERATOR_PASSWORD: PW.operator,
    DEFAULT_VIEWER_PASSWORD: PW.viewer,
    NODE_ENV: "test",
    // One proxy hop, so the account-lockout test can come from many client
    // addresses (X-Forwarded-For). Requests without the header are 127.0.0.1.
    TRUST_PROXY: "1",
  });
  // No cloud back end in this test, whatever the shell has set.
  for (const k of Object.keys(process.env)) {
    if (/^(FIREBASE_|GOOGLE_|GCLOUD_|MOUSE_TELEMETRY_STREAMS|MOUSE_MAVLINK_SIGNING_KEY|MOUSE_MAX_TAKEOFF_ALT_M)/.test(k)) delete process.env[k];
  }
  const { createApp } = await import("../../server/app");
  const { app, httpServer } = await createApp();
  server = httpServer;
  expressApp = app;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ({ __resetLoginLimitsForTests: resetLoginLimits } = await import("../../server/rateLimit"));
});

let resetLoginLimits: () => void = () => {};
let expressApp: any;
// Each test starts with empty login counters; the limits themselves are unchanged.
beforeEach(() => resetLoginLimits());

after(async () => {
  // registerRoutes starts timers (cloud retry queue, session revalidation,
  // runtime-state flush) that have no stop hook; this file runs in its own
  // process, so end it here, whatever the cleanup below does.
  try {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    // Those timers may still be writing into the directory: delete it at exit.
    removeAtExit(dataDir);
  } finally {
    setImmediate(() => process.exit(process.exitCode ?? 0));
  }
});

async function call(method: string, p: string, opts: { token?: string; body?: unknown; raw?: string; from?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.from) headers["x-forwarded-for"] = opts.from;
  if (opts.token) headers["x-session-token"] = opts.token;
  let body: string | undefined;
  if (opts.raw !== undefined) {
    headers["content-type"] = "application/json";
    body = opts.raw;
  } else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + p, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}

async function login(username: keyof typeof PW): Promise<string> {
  const r = await call("POST", "/api/auth/login", { body: { username, password: PW[username] } });
  assert.equal(r.status, 200, `login ${username}: ${r.text}`);
  assert.ok(typeof r.json?.sessionToken === "string" && r.json.sessionToken.length >= 32);
  return r.json.sessionToken;
}

test("health is public and every response carries the security headers", async () => {
  const r = await call("GET", "/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "ok");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.ok(r.headers.get("content-security-policy") || r.headers.get("content-security-policy-report-only"));
  assert.equal(r.headers.get("x-powered-by"), null);
});

test("the server keeps its state in DATA_DIR", () => {
  assert.ok(existsSync(path.join(dataDir, "auth_users.json")));
  assert.ok(existsSync(path.join(dataDir, "mouse_gcs.db")));
});

test("API routes need a session", async () => {
  for (const [m, p] of [["GET", "/api/drones"], ["GET", "/api/admin/users"], ["POST", "/api/mavlink/vehicle/action"]]) {
    const r = await call(m, p, { body: m === "POST" ? {} : undefined });
    assert.equal(r.status, 401, `${m} ${p}`);
  }
  const forged = await call("GET", "/api/drones", { token: randomBytes(32).toString("hex") });
  assert.equal(forged.status, 401);
});

test("login rejects a wrong password and a missing field without saying which part was wrong", async () => {
  const wrong = await call("POST", "/api/auth/login", { body: { username: "viewer", password: "not-the-password" } });
  assert.equal(wrong.status, 401);
  const nouser = await call("POST", "/api/auth/login", { body: { username: "nobody-here", password: "x" } });
  assert.equal(nouser.status, 401);
  assert.equal(wrong.json.error, nouser.json.error);
  const missing = await call("POST", "/api/auth/login", { body: { username: "viewer" } });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.sessionToken, undefined);
});

test("a session reports its user and role, and logout ends it", async () => {
  const token = await login("operator");
  const s = await call("GET", "/api/auth/session", { token });
  assert.equal(s.status, 200);
  assert.equal(JSON.stringify(s.json).includes("operator"), true);
  assert.equal(JSON.stringify(s.json).includes(PW.operator), false);
  const out = await call("POST", "/api/auth/logout", { token });
  assert.ok(out.status === 200 || out.status === 204, out.text);
  assert.equal((await call("GET", "/api/drones", { token })).status, 401);
});

test("a viewer cannot fly, configure or manage users, in any spelling of the path", async () => {
  const token = await login("viewer");
  const denied: Array<[string, string, unknown]> = [
    ["POST", "/api/mavlink/vehicle/action", { connectionString: "udpout:203.0.113.5:14550", action: "arm" }],
    ["POST", "/API/Mavlink/Vehicle/Action", { connectionString: "udpout:203.0.113.5:14550", action: "arm" }],
    ["POST", "/api//mavlink/vehicle/action/", { connectionString: "udpout:203.0.113.5:14550", action: "arm" }],
    ["POST", "/api/commands/dispatch", { commandType: "abort" }],
    ["POST", "/api/mavlink/fence/upload", {}],
    ["POST", "/api/admin/users", { username: "x", password: "y", role: "admin" }],
    ["GET", "/api/admin/users", undefined],
  ];
  for (const [m, p, body] of denied) {
    const r = await call(m, p, { token, body });
    assert.ok(r.status === 403 || r.status === 404, `${m} ${p} gave ${r.status}`);
    assert.notEqual(r.json?.success, true, `${m} ${p}`);
  }
  // Reading is allowed.
  assert.equal((await call("GET", "/api/drones", { token })).status, 200);
});

test("the admin user list never contains password hashes or salts", async () => {
  const token = await login("admin");
  const r = await call("GET", "/api/admin/users", { token });
  assert.equal(r.status, 200);
  const text = r.text.toLowerCase();
  for (const k of ["passwordhash", "\"hash\"", "\"salt\"", PW.admin.toLowerCase(), PW.viewer.toLowerCase()]) {
    assert.equal(text.includes(k), false, `response contains ${k}`);
  }
});

test("an operator's vehicle command is validated before any bridge starts", async () => {
  const token = await login("operator");
  const badAction = await call("POST", "/api/mavlink/vehicle/action", {
    token, body: { connectionString: "udpout:203.0.113.5:14550", action: "self_destruct" },
  });
  assert.equal(badAction.status, 400);
  const noConn = await call("POST", "/api/mavlink/vehicle/action", { token, body: { action: "arm" } });
  assert.equal(noConn.status, 400);
  // A public address is not an allowed MAVLink peer (documentation range, never routed).
  const publicPeer = await call("POST", "/api/mavlink/vehicle/action", {
    token, body: { connectionString: "udpout:203.0.113.5:14550", action: "disarm" },
  });
  assert.notEqual(publicPeer.status, 200, publicPeer.text);
  assert.notEqual(publicPeer.json?.success, true);
  assert.match(String(publicPeer.json?.error || ""), /allow|private|not permitted|refus|invalid/i);
});

test("malformed and oversized JSON bodies are refused", async () => {
  const token = await login("operator");
  const bad = await call("POST", "/api/mavlink/vehicle/action", { token, raw: "{not json" });
  assert.equal(bad.status, 400);
  const big = await call("POST", "/api/mavlink/vehicle/action", { token, raw: JSON.stringify({ pad: "x".repeat(2.5 * 1024 * 1024) }) });
  assert.equal(big.status, 413);
});

test("one address gets five login attempts a minute", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    statuses.push((await call("POST", "/api/auth/login", { body: { username: "operator", password: `wrong-${i}` } })).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  // Even the right password, from that address, until the minute is up.
  const right = await call("POST", "/api/auth/login", { body: { username: "operator", password: PW.operator } });
  assert.equal(right.status, 429);
});

test("guesses spread over many addresses still lock the account, and the right password is refused while locked", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) {
    const r = await call("POST", "/api/auth/login", { from: `198.51.100.${i + 1}`, body: { username: "viewer", password: `wrong-${i}` } });
    statuses.push(r.status);
  }
  // 10 failures (none hits the per-address limit), then the account is locked.
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
  assert.equal(statuses[10], 429);
  const right = await call("POST", "/api/auth/login", { from: "198.51.100.200", body: { username: "viewer", password: PW.viewer } });
  assert.equal(right.status, 429);
  assert.ok(Number(right.headers.get("retry-after")) > 0);
  assert.equal(right.json?.sessionToken, undefined);
  // Another account is unaffected.
  assert.equal((await call("POST", "/api/auth/login", { from: "198.51.100.201", body: { username: "operator", password: PW.operator } })).status, 200);
});

/**
 * One side-effect-free request per route module in server/routes/. Each must
 * reach its handler: not 404, not the SPA's HTML, not a 5xx. A module added
 * later without an entry here fails the coverage check below.
 */
const MODULE_PROBES: Record<string, { method: string; path: string; body?: unknown }> = {
  admin: { method: "GET", path: "/api/admin/users" },
  airspace: { method: "GET", path: "/api/airspace/sources" },
  appConfig: { method: "GET", path: "/api/app-config" },
  audio: { method: "GET", path: "/api/audio/status" },
  auth: { method: "GET", path: "/api/auth/session" },
  automation: { method: "GET", path: "/api/automation/scripts" },
  backlog: { method: "GET", path: "/api/backlog" },
  cameraSettings: { method: "GET", path: "/api/camera-settings" },
  cloud: { method: "GET", path: "/api/cloud/config/public" },
  commands: { method: "GET", path: "/api/commands" },
  debug: { method: "GET", path: "/api/health" },
  debugEvents: { method: "GET", path: "/api/debug/events" },
  drones: { method: "GET", path: "/api/drones" },
  firmware: { method: "GET", path: "/api/firmware/status" },
  flightSessions: { method: "GET", path: "/api/flight-sessions" },
  google: { method: "GET", path: "/api/google/status" },
  // No connectionString: refused with 400 before the vehicle is contacted.
  lostLink: { method: "GET", path: "/api/mavlink/failsafe/lost-link" },
  // Read-only: lists link shares; starts nothing.
  linkShare: { method: "GET", path: "/api/mavlink/link-share" },
  mavlinkSigning: { method: "GET", path: "/api/mavlink/signing" },
  mapping: { method: "GET", path: "/api/mapping/3d/status" },
  // Read-only: lists follow sessions; starts nothing.
  follow: { method: "GET", path: "/api/follow/status" },
  // Read-only: motor auto-LAND countdowns; commands nothing.
  motorAutoLand: { method: "GET", path: "/api/motor-autoland/status" },
  // No connectionString: refused with 400 before any MAVLink bridge starts.
  mavlinkConfig: { method: "GET", path: "/api/mavlink/mode-mapping" },
  mavlinkControl: { method: "POST", path: "/api/mavlink/vehicle/action", body: {} },
  mavlinkLinks: { method: "GET", path: "/api/mavlink/radio-sik/modem-profiles" },
  mavlinkMission: { method: "GET", path: "/api/mavlink/dataflash/list" },
  media: { method: "GET", path: "/api/media" },
  messages: { method: "GET", path: "/api/messages" },
  missions: { method: "GET", path: "/api/missions" },
  operations: { method: "GET", path: "/api/ops/summary" },
  // Refused by the geofence handler's own validation (400), before any drone lookup.
  geofences: { method: "PUT", path: "/api/geofences/no-such-drone", body: { zones: "not a list" } },
  operator: { method: "GET", path: "/api/operator/preferences" },
  plugins: { method: "GET", path: "/api/plugins" },
  servo: { method: "GET", path: "/api/servo/status" },
  stabilization: { method: "GET", path: "/api/stabilization/frame-geometries" },
  gpsDenied: { method: "POST", path: "/api/gps-denied/source-set", body: { connectionString: "tcp:127.0.0.1:9", set: 9 } },
  telemetryData: { method: "GET", path: "/api/flight-logs/recent" },
  // Read-only: lists enrolled companion devices and pending enrollments.
  remoteLink: { method: "GET", path: "/api/remote-link/devices" },
  terminalCommands: { method: "GET", path: "/api/terminal-commands" },
};
const NOT_ROUTE_MODULES = new Set(["shared", "deps", "middleware"]);

test("every route module in server/routes/ has a probe", () => {
  const dir = path.resolve(import.meta.dirname, "../../server/routes");
  const modules = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -3)).filter((m) => !NOT_ROUTE_MODULES.has(m));
  assert.deepEqual(modules.filter((m) => !(m in MODULE_PROBES)), [], "add a probe for each new route module");
});

test("every route module is mounted and answers through its handler", async () => {
  const token = await login("admin");
  const failures: string[] = [];
  for (const [mod, p] of Object.entries(MODULE_PROBES)) {
    const r = await call(p.method, p.path, { token, body: p.body });
    const json = (r.headers.get("content-type") || "").includes("application/json");
    if (r.status === 404 || r.status >= 500 || !json) failures.push(`${mod}: ${p.method} ${p.path} -> ${r.status} ${json ? "" : "(not JSON)"}`);
  }
  assert.deepEqual(failures, []);
});

test("extracted modules still sit behind the shared auth middleware", async () => {
  for (const p of Object.values(MODULE_PROBES)) {
    if (p.path === "/api/health" || p.path === "/api/auth/session" || p.path === "/api/cloud/config/public" || p.path === "/api/airspace/sources") continue;
    const r = await call(p.method, p.path, { body: p.body });
    assert.equal(r.status, 401, `${p.method} ${p.path} without a session`);
  }
});

// ---- Behaviour: missions and waypoints ----

test("missions: create, read, update and delete, with coordinates validated", async () => {
  const op = await login("operator");
  const viewer = await login("viewer");
  const good = { name: "Survey A", homeLatitude: 29.7174, homeLongitude: -95.4018, homeAltitude: 12 };

  assert.equal((await call("POST", "/api/missions", { token: viewer, body: good })).status, 403, "viewer cannot plan");
  for (const bad of [{ ...good, homeLatitude: 91 }, { ...good, homeLongitude: -181 }, { ...good, homeLatitude: "29.7" }, { name: "x" }]) {
    assert.equal((await call("POST", "/api/missions", { token: op, body: bad })).status, 400, JSON.stringify(bad));
  }

  const created = await call("POST", "/api/missions", { token: op, body: good });
  assert.equal(created.status, 200, created.text);
  const id = created.json.id;
  assert.equal(created.json.status, "planned");
  assert.ok((await call("GET", "/api/missions", { token: op })).json.some((m: any) => m.id === id));
  assert.equal((await call("GET", "/api/missions", { token: viewer })).status, 403, "missions need mission_planning");
  assert.equal((await call("GET", "/api/missions/no-such-mission", { token: op })).status, 404);

  // A PATCH is validated like a create and cannot rewrite the id or reset fields it leaves out.
  for (const bad of [{ homeLatitude: 95 }, { homeLongitude: "west" }, { homeAltitude: Number.MAX_VALUE }]) {
    assert.equal((await call("PATCH", `/api/missions/${id}`, { token: op, body: bad })).status, 400, JSON.stringify(bad));
  }
  const patched = await call("PATCH", `/api/missions/${id}`, { token: op, body: { id: "hijacked", name: "Survey B", status: "active" } });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.id, id);
  assert.equal(patched.json.name, "Survey B");
  const renamed = await call("PATCH", `/api/missions/${id}`, { token: op, body: { name: "Survey C" } });
  assert.equal(renamed.json.status, "active", "an omitted field keeps its value");
  assert.equal(renamed.json.homeLatitude, good.homeLatitude);
  assert.equal((await call("GET", "/api/missions/hijacked", { token: op })).status, 404);
  assert.equal((await call("PATCH", "/api/missions/no-such-mission", { token: op, body: { name: "n" } })).status, 404);

  assert.equal((await call("DELETE", `/api/missions/${id}`, { token: op })).status, 200);
  assert.equal((await call("GET", `/api/missions/${id}`, { token: op })).status, 404);
});

test("waypoints: validated on create and update, ordered, and removed with their mission", async () => {
  const op = await login("operator");
  const mission = (await call("POST", "/api/missions", { token: op, body: { name: "WP test", homeLatitude: 29.7, homeLongitude: -95.4 } })).json;
  const wp = (order: number, extra: object = {}) => ({ missionId: mission.id, order, latitude: 29.7 + order / 1000, longitude: -95.4, altitude: 30, ...extra });

  for (const bad of [wp(0, { latitude: 90.5 }), wp(0, { altitude: "high" }), wp(-1), wp(0.5), wp(0, { speed: -2 })]) {
    assert.equal((await call("POST", "/api/waypoints", { token: op, body: bad })).status, 400, JSON.stringify(bad));
  }
  const second = (await call("POST", "/api/waypoints", { token: op, body: wp(1) })).json;
  const first = (await call("POST", "/api/waypoints", { token: op, body: wp(0) })).json;
  let list = (await call("GET", `/api/missions/${mission.id}/waypoints`, { token: op })).json;
  assert.deepEqual(list.map((w: any) => w.id), [first.id, second.id], "sorted by order");

  for (const bad of [{ latitude: "abc" }, { longitude: 200 }, { order: -3 }]) {
    assert.equal((await call("PATCH", `/api/waypoints/${first.id}`, { token: op, body: bad })).status, 400, JSON.stringify(bad));
  }
  const moved = await call("PATCH", `/api/waypoints/${first.id}`, { token: op, body: { order: 2, id: "other" } });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.id, first.id);
  assert.equal(moved.json.latitude, first.latitude);
  list = (await call("GET", `/api/missions/${mission.id}/waypoints`, { token: op })).json;
  assert.deepEqual(list.map((w: any) => w.id), [second.id, first.id]);

  await call("DELETE", `/api/missions/${mission.id}`, { token: op });
  assert.deepEqual((await call("GET", `/api/missions/${mission.id}/waypoints`, { token: op })).json, []);
});

// ---- Behaviour: user administration ----

test("admin: only user managers see or change accounts", async () => {
  const op = await login("operator");
  for (const [m, p] of [["GET", "/api/admin/users"], ["POST", "/api/admin/users"], ["GET", "/api/admin/groups"], ["DELETE", "/api/admin/users/x"]] as const) {
    assert.equal((await call(m, p, { token: op, body: m === "POST" ? {} : undefined })).status, 403, `${m} ${p}`);
  }
});

test("admin: create, disable, reset and delete an account, ending its sessions each time", async () => {
  const admin = await login("admin");
  const username = `pilot${randomBytes(3).toString("hex")}`;
  const pw1 = `P1-${randomBytes(12).toString("hex")}`;
  const pw2 = `P2-${randomBytes(12).toString("hex")}`;
  // Each login from its own documentation address, so the per-address limit (5/min) is not what refuses it.
  let n = 0;
  const userLogin = async (password: string) => call("POST", "/api/auth/login", { from: `198.51.100.${50 + n++}`, body: { username, password } });

  assert.equal((await call("POST", "/api/admin/users", { token: admin, body: { username, password: "short", role: "operator" } })).status, 400, "short password");
  const created = await call("POST", "/api/admin/users", { token: admin, body: { username, password: pw1, role: "operator", fullName: "Test Pilot" } });
  assert.equal(created.status, 200, created.text);
  const id = created.json.user.id;
  assert.equal(JSON.stringify(created.json).includes(pw1), false);

  let s = await userLogin(pw1);
  assert.equal(s.status, 200);
  let token = s.json.sessionToken;
  assert.equal((await call("GET", "/api/missions", { token })).status, 200);

  // Disabling ends the session and blocks new logins.
  assert.equal((await call("PATCH", `/api/admin/users/${id}`, { token: admin, body: { enabled: false } })).status, 200);
  assert.equal((await call("GET", "/api/missions", { token })).status, 401);
  assert.notEqual((await userLogin(pw1)).status, 200);
  assert.equal((await call("PATCH", `/api/admin/users/${id}`, { token: admin, body: { enabled: true } })).status, 200);

  // A role change reaches the open session.
  token = (await userLogin(pw1)).json.sessionToken;
  assert.equal((await call("PATCH", `/api/admin/users/${id}`, { token: admin, body: { role: "viewer" } })).status, 200);
  assert.equal((await call("POST", "/api/missions", { token, body: { name: "n", homeLatitude: 0, homeLongitude: 0 } })).status, 403);

  // A password reset ends the session; only the new password works.
  assert.equal((await call("POST", `/api/admin/users/${id}/reset-password`, { token: admin, body: { password: pw2 } })).status, 200);
  assert.equal((await call("GET", "/api/missions", { token })).status, 401);
  assert.notEqual((await userLogin(pw1)).status, 200);
  s = await userLogin(pw2);
  assert.equal(s.status, 200);
  token = s.json.sessionToken;

  assert.equal((await call("DELETE", `/api/admin/users/${id}`, { token: admin })).status, 200);
  assert.equal((await call("GET", "/api/missions", { token })).status, 401);
  assert.notEqual((await userLogin(pw2)).status, 200);
});

test("admin: an administrator cannot disable or delete their own account", async () => {
  const admin = await login("admin");
  const me = (await call("GET", "/api/auth/session", { token: admin })).json;
  const myId = me?.user?.id ?? me?.session?.userId ?? me?.userId;
  assert.ok(myId, `session has a user id: ${JSON.stringify(Object.keys(me ?? {}))}`);
  assert.equal((await call("PATCH", `/api/admin/users/${myId}`, { token: admin, body: { enabled: false } })).status, 400);
  assert.equal((await call("DELETE", `/api/admin/users/${myId}`, { token: admin })).status, 400);
  assert.equal((await call("GET", "/api/admin/users", { token: admin })).status, 200, "still signed in");
});

// ---- Behaviour: cloud configuration ----

test("cloud config: only user managers change it, and service-account secrets are never returned", async () => {
  const admin = await login("admin");
  const op = await login("operator");
  assert.equal((await call("POST", "/api/cloud/config", { token: op, body: { projectId: "p" } })).status, 403);

  // Seeded on disk, not POSTed: a POST runs a live health probe. No projectId, so cloud sync stays off.
  const secret = `-----BEGIN PRIVATE KEY-----${randomBytes(24).toString("hex")}`;
  const file = path.join(dataDir, "cloud_runtime_config.json");
  writeFileSync(file, JSON.stringify({ apiKey: "public-web-key", serviceAccountJson: JSON.stringify({ private_key: secret }), serviceAccountBase64: Buffer.from(secret).toString("base64") }));
  try {
    const full = await call("GET", "/api/cloud/config", { token: admin });
    assert.equal(full.status, 200, full.text);
    assert.equal(full.json.hasServiceAccountJson, true);
    assert.equal(full.json.hasServiceAccountBase64, true);
    const pub = await call("GET", "/api/cloud/config/public");
    assert.equal(pub.status, 200);
    assert.equal(pub.json.apiKey, "public-web-key");
    assert.equal(pub.json.enabled, false);
    for (const r of [full, pub, await call("GET", "/api/cloud/status", { token: admin })]) {
      assert.equal(r.text.includes(secret.slice(-20)), false, "private key leaked");
      assert.equal(r.text.includes(Buffer.from(secret).toString("base64").slice(0, 24)), false, "base64 key leaked");
      assert.equal(/serviceAccountJson"\s*:\s*"/.test(r.text), false);
    }
  } finally {
    rmSync(file, { force: true });
  }
});

test("cloud config: the service-account path cannot point at arbitrary server files", async () => {
  const admin = await login("admin");
  const file = path.join(dataDir, "cloud_runtime_config.json");
  for (const bad of ["/etc/passwd", "relative/key.json", path.join(dataDir, "missing.json"), 42]) {
    const r = await call("POST", "/api/cloud/config", { token: admin, body: { serviceAccountPath: bad } });
    assert.equal(r.status, 400, `${bad}: ${r.text}`);
    assert.equal(r.text.includes("root:"), false);
  }
  assert.equal(existsSync(file), false, "a rejected config must not be saved");
});

// ---- Behaviour: drones ----

test("drones: edits are validated, change only what they send, and cannot rename the record", async () => {
  const admin = await login("admin");
  const viewer = await login("viewer");
  const callsign = `T-${randomBytes(3).toString("hex")}`;
  assert.equal((await call("POST", "/api/drones", { token: viewer, body: { name: "x", callsign } })).status, 403);

  const created = await call("POST", "/api/drones", { token: admin, body: { name: "Test", callsign, maxSpeed: 9 } });
  assert.equal(created.status, 200, created.text);
  const id = created.json.id;
  assert.equal((await call("POST", "/api/drones", { token: admin, body: { name: "Dup", callsign } })).status, 409);
  assert.equal((await call("POST", "/api/drones", { token: admin, body: { name: "Bad", callsign: "B-1", latitude: 91 } })).status, 400);

  // Only the name changes: no defaults are filled in, and the id in the body is ignored.
  const renamed = await call("PATCH", `/api/drones/${id}`, { token: admin, body: { id: "hijacked", name: "Renamed" } });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.id, id);
  assert.equal(renamed.json.name, "Renamed");
  assert.equal(renamed.json.maxSpeed, 9);
  assert.equal((await call("GET", "/api/drones/hijacked", { token: admin })).status, 404);

  for (const body of [{ latitude: 500 }, { longitude: "abc" }, { altitude: 1e308 }, { maxSpeed: "fast" }]) {
    const r = await call("PATCH", `/api/drones/${id}`, { token: admin, body });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
  }
  assert.equal((await call("PATCH", "/api/drones/missing", { token: admin, body: { name: "n" } })).status, 404);

  for (const body of [{}, { latitude: 29.7, longitude: 200 }, { latitude: "29.7", longitude: -95.4 }]) {
    const r = await call("PATCH", `/api/drones/${id}/location`, { token: admin, body });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
  }
  const moved = await call("PATCH", `/api/drones/${id}/location`, { token: admin, body: { latitude: 29.7, longitude: -95.4, altitude: 30, heading: 90 } });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.latitude, 29.7);
  assert.ok(moved.json.lastSeen);

  assert.equal((await call("DELETE", `/api/drones/${id}`, { token: admin })).status, 200);
  assert.equal((await call("GET", `/api/drones/${id}`, { token: admin })).status, 404);
});

// ---- Behaviour: messages ----

async function userIdOf(token: string): Promise<string> {
  const r = await call("GET", "/api/auth/session", { token });
  assert.equal(r.status, 200, r.text);
  return r.json.session.userId;
}

test("messages: direct messages reach only their parties, and only the sender or an admin edits them", async () => {
  const admin = await login("admin");
  const op = await login("operator");
  const viewer = await login("viewer");
  const viewerId = await userIdOf(viewer);
  const opId = await userIdOf(op);
  const text = `dm-${randomBytes(4).toString("hex")}`;

  assert.equal((await call("POST", "/api/messages", { token: op, body: { content: "   " } })).status, 400);
  const sent = await call("POST", "/api/messages", { token: op, body: { content: text, recipients: [{ id: viewerId, type: "user" }] } });
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.json.senderId, opId, "the sender comes from the session, not the body");
  const id = sent.json.id;

  const has = async (token: string, q = "") => (await call("GET", `/api/messages${q}`, { token })).json.some((m: any) => m.id === id);
  assert.equal(await has(viewer), true);
  assert.equal(await has(op), true);
  assert.equal(await has(admin), false, "an admin's own inbox has no DM between others");
  assert.equal(await has(admin, "?scope=all"), true);
  // A non-admin cannot read someone else's inbox by asking for it.
  const third = await call("GET", `/api/messages?userId=${encodeURIComponent(viewerId)}&scope=all`, { token: op });
  assert.equal(third.status, 200);
  assert.ok(third.json.every((m: any) => m.senderId === opId || !m.recipientId || m.recipientId === opId || (m.recipients || []).some((r: any) => r.id === opId)));

  // A spoofed sender is ignored.
  const spoof = await call("POST", "/api/messages", { token: viewer, body: { content: "hi", senderId: opId, senderName: "operator" } });
  assert.equal(spoof.json.senderId, viewerId);

  assert.equal((await call("PATCH", `/api/messages/${id}`, { token: viewer, body: { content: "edited" } })).status, 403);
  assert.equal((await call("DELETE", `/api/messages/${id}`, { token: viewer })).status, 403);
  const edited = await call("PATCH", `/api/messages/${id}`, { token: op, body: { content: "edited" } });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.content, "edited");

  assert.equal((await call("GET", "/api/messages/history", { token: op })).status, 403);
  assert.equal((await call("POST", "/api/messages/sync", { token: op, body: [] })).status, 403);

  assert.equal(edited.text.includes(text), false, "the edit response carries the old text");

  assert.equal((await call("DELETE", `/api/messages/${id}`, { token: admin })).status, 200);
  // Deleting keeps a tombstone; its old text goes to admins only, through /history.
  for (const token of [viewer, op, admin]) {
    const list = await call("GET", "/api/messages?scope=all", { token });
    const m = list.json.find((x: any) => x.id === id);
    assert.equal(m?.deleted, true);
    assert.equal(list.text.includes(text) || list.text.includes('"edited"'), false, "deleted text visible in the message list");
  }
  const history = await call("GET", "/api/messages/history", { token: admin });
  assert.equal(history.json.find((x: any) => x.id === id)?.originalContent, text);
  assert.equal((await call("DELETE", `/api/messages/${spoof.json.id}`, { token: viewer })).status, 200);
});

// ---- Behaviour: automation ----

test("automation: scripts belong to their author, and a script cannot command an unbounded takeoff", async () => {
  const admin = await login("admin");
  const op = await login("operator");
  const viewer = await login("viewer");
  assert.equal((await call("GET", "/api/automation/scripts", { token: viewer })).status, 403);

  const created = await call("POST", "/api/automation/scripts", { token: op, body: { name: "Climb", code: "takeoff(5000)" } });
  assert.equal(created.status, 200, created.text);
  const id = created.json.script.id;
  assert.equal((await call("GET", "/api/automation/scripts", { token: admin })).json.scripts.some((r: any) => r.id === id), false);
  assert.equal((await call("PATCH", `/api/automation/scripts/${id}`, { token: admin, body: { name: "x" } })).status, 403);
  assert.equal((await call("DELETE", `/api/automation/scripts/${id}`, { token: admin })).status, 403);

  // Refused before any bridge starts: above the default 120 m ceiling.
  const run = await call("POST", "/api/automation/scripts/execute", {
    token: op,
    body: { scriptId: id, scriptName: "Climb", code: "takeoff(5000)", connectionString: "udpout:127.0.0.1:14550" },
  });
  assert.equal(run.json?.success, false, run.text);
  assert.match(String(run.json?.run?.error || run.json?.error), /above the 120 m limit/);

  const noMapping = await call("POST", "/api/automation/scripts/execute", { token: op, body: { scriptId: id, scriptName: "Climb", code: "print('hi')" } });
  assert.equal(noMapping.status, 400);

  const action = await call("POST", "/api/mavlink/vehicle/action", {
    token: op, body: { connectionString: "udpout:127.0.0.1:14550", action: "takeoff", altitude: 121 },
  });
  assert.equal(action.status, 400);
  assert.match(String(action.json?.error), /limit/);

  const renamed = await call("PATCH", `/api/automation/scripts/${id}`, { token: op, body: { name: "Renamed" } });
  assert.equal(renamed.json.script.name, "Renamed");
  assert.equal((await call("DELETE", `/api/automation/scripts/${id}`, { token: op })).status, 200);
});

// ---- Behaviour: flight sessions, media, backlog ----

test("flight sessions: an edit does not reset the status it did not mention", async () => {
  const admin = await login("admin");
  const droneId = `fs-${randomBytes(3).toString("hex")}`;
  const started = await call("POST", "/api/flight-sessions/start", { token: admin, body: { droneId } });
  assert.equal(started.status, 200, started.text);
  const id = started.json.session.id;
  const ended = await call("POST", "/api/flight-sessions/end", { token: admin, body: { sessionId: id } });
  assert.equal(ended.status, 200, ended.text);
  const status = (await call("GET", `/api/flight-sessions/${id}`, { token: admin })).json.status;
  assert.notEqual(status, "active");

  const noted = await call("PATCH", `/api/flight-sessions/${id}`, { token: admin, body: { notes: "windy", id: "other" } });
  assert.equal(noted.status, 200, noted.text);
  assert.equal(noted.json.status, status, "PATCH reset the session to active");
  assert.equal(noted.json.id, id);
  assert.equal((await call("PATCH", `/api/flight-sessions/${id}`, { token: admin, body: { rating: 9 } })).status, 400);
  assert.equal((await call("DELETE", `/api/flight-sessions/${id}`, { token: admin })).status, 200);
});

test("media: a client-supplied path is never queued or read for cloud upload", async () => {
  const admin = await login("admin");
  const op = await login("operator");
  const viewer = await login("viewer");
  const target = path.join(dataDir, "auth_users.json");
  const body = { type: "photo", filename: "x.jpg", mimeType: "image/jpeg", storagePath: target, syncStatus: "pending", capturedAt: new Date().toISOString() };
  assert.equal((await call("POST", "/api/media", { token: viewer, body })).status, 403);

  const created = await call("POST", "/api/media", { token: op, body });
  assert.equal(created.status, 200, created.text);
  const backlog = await call("GET", "/api/backlog", { token: admin });
  assert.equal(backlog.status, 200, backlog.text);
  assert.equal(JSON.stringify(backlog.json).includes(target), false, "an outside path reached the upload backlog");

  // Queued directly by an admin: the uploader refuses to read it.
  const queued = await call("POST", "/api/backlog", { token: admin, body: { dataType: "media", data: { fileName: "auth.json" }, localFilePath: target, recordedAt: new Date().toISOString() } });
  assert.equal(queued.status, 200, queued.text);
  const sync = await call("POST", "/api/cloud/media/sync-pending", { token: admin });
  assert.equal(sync.status, 200, sync.text);
  const r = sync.json.results.find((x: any) => x.id === queued.json.id);
  assert.equal(r?.synced, false);
  assert.match(String(r?.error), /outside the media staging folder/);

  const id = created.json.id;
  const patched = await call("PATCH", `/api/media/${id}`, { token: op, body: { id: "other", filename: "y.jpg" } });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.id, id);
  assert.equal(patched.json.syncStatus, "pending", "PATCH reset syncStatus to its default");
  assert.equal((await call("PATCH", `/api/media/${id}`, { token: op, body: { fileSize: "big" } })).status, 400);
  assert.equal((await call("DELETE", `/api/media/${id}`, { token: op })).status, 200);
});

// ---- Behaviour: telemetry data and 3D mapping ----

test("telemetry: recorded flight logs are validated, and list limits stay in range", async () => {
  const admin = await login("admin");
  const droneId = `tl-${randomBytes(3).toString("hex")}`;
  for (const body of [{ droneId, latitude: 500, longitude: 0 }, { droneId, latitude: "29.7" }, { droneId, altitude: 1e308 }]) {
    const r = await call("POST", "/api/telemetry/record", { token: admin, body });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
  }
  const ok = await call("POST", "/api/telemetry/record", { token: admin, body: { droneId, latitude: 29.7, longitude: -95.4, altitude: 10, armed: true } });
  assert.equal(ok.status, 200, ok.text);
  for (let i = 0; i < 3; i++) {
    assert.equal((await call("POST", "/api/flight-logs", { token: admin, body: { droneId, latitude: 29.7, longitude: -95.4 } })).status, 200);
  }
  assert.equal((await call("POST", "/api/flight-logs", { token: admin, body: { droneId, longitude: 181 } })).status, 400);
  const one = await call("GET", "/api/flight-logs/recent?limit=1", { token: admin });
  assert.equal(one.json.length, 1);
  // A negative limit used to reach slice(0, -n): everything but the last n.
  const neg = await call("GET", "/api/flight-logs/recent?limit=-1", { token: admin });
  const all = await call("GET", "/api/flight-logs/recent?limit=1000", { token: admin });
  assert.equal(neg.json.length, Math.min(100, all.json.length));
  assert.equal((await call("GET", "/api/flight-logs/recent?limit=abc", { token: admin })).status, 200);
});

test("3D mapping: malformed frames cannot poison the session state", async () => {
  const admin = await login("admin");
  assert.equal((await call("POST", "/api/mapping/3d/reset", { token: admin })).status, 200);
  const bad = await call("POST", "/api/mapping/3d/frame", {
    token: admin,
    body: { frameWidth: "wide", odometry: { dx: "abc", dy: 1e308, confidence: "x" }, detections: [{ x: "?", y: null }] },
  });
  assert.equal(bad.status, 200, bad.text);
  assert.equal((await call("POST", "/api/mapping/3d/frame", { token: admin, body: { frameWidth: 100, frameHeight: 100, odometry: { dx: 3, dy: 4 } } })).status, 200);
  const st = (await call("GET", "/api/mapping/3d/status", { token: admin })).json.status;
  assert.equal(st.framesCaptured, 2);
  assert.ok(Number.isFinite(st.distanceEstimate), `distance ${st.distanceEstimate}`);
  assert.ok(st.distanceEstimate <= 1005, `distance ${st.distanceEstimate}`);
  assert.ok(Number.isFinite(st.coveragePercent) && Number.isFinite(st.confidence));
  assert.equal(JSON.stringify(st).includes("NaN") || JSON.stringify(st).includes("null,\"y\""), false);
  assert.equal((await call("POST", "/api/mapping/3d/reset", { token: admin })).status, 200);
});

test("camera settings: edits are validated and cannot replace the record id", async () => {
  const op = await login("operator");
  const droneId = `cam-${randomBytes(3).toString("hex")}`;
  const first = await call("PATCH", `/api/camera-settings?droneId=${droneId}`, { token: op, body: { droneId, activeCamera: "thermal", gimbalPitch: -30 } });
  assert.equal(first.status, 200, first.text);
  const id = first.json.id;
  // The VideoFeed panel's own payload shape still passes.
  const again = await call("PATCH", `/api/camera-settings?droneId=${droneId}`, {
    token: op,
    body: { droneId, id: "other", activeCamera: "gimbal", gimbalPitch: -10, gimbalYaw: 0, recordingEnabled: false, model: "Skydroid C12", resolution: "2K", thermalResolution: "384x288", lens: "7mm", streamUrl: "", streamEnabled: false },
  });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.id, id);
  assert.equal(again.json.activeCamera, "gimbal");
  const pitchOnly = await call("PATCH", `/api/camera-settings?droneId=${droneId}`, { token: op, body: { gimbalPitch: -45 } });
  assert.equal(pitchOnly.json.activeCamera, "gimbal", "an edit reset activeCamera to its default");
  assert.equal((await call("PATCH", `/api/camera-settings?droneId=${droneId}`, { token: op, body: { gimbalPitch: "down" } })).status, 400);
});

test("stabilization and servo routes refuse malformed input with 400", async () => {
  const admin = await login("admin");
  for (const [p, body] of [
    ["/api/stabilization/params", { mass: "heavy" }],
    ["/api/stabilization/environment", { windSpeed: { x: "gale" } }],
    ["/api/stabilization/payload", { releaseProgress: 5 }],
    ["/api/stabilization/motors", { rpms: [1, "x"] }],
  ] as const) {
    const r = await call("POST", p, { token: admin, body });
    assert.equal(r.status, 400, `${p}: ${r.text}`);
  }
  for (const angle of ["--help", 181, -1, 12.5, null]) {
    const r = await call("POST", "/api/servo/control", { token: admin, body: { action: "angle", angle } });
    assert.equal(r.status, 400, `angle ${angle}: ${r.text}`);
  }
});

test("MAVLink parameters: export is reachable, and names and imports are bounded", async () => {
  const admin = await login("admin");
  const conn = encodeURIComponent("udpout:203.0.113.5:14550"); // refused before any bridge starts
  // GET /params/export used to be caught by GET /params/:name (a 404 "parameter not found").
  const exp = await call("GET", `/api/mavlink/params/export?connectionString=${conn}`, { token: admin });
  assert.notEqual(exp.status, 404, exp.text);
  assert.equal(exp.status, 500, exp.text);

  for (const bad of ["--help", "A B", "THIS_NAME_IS_TOO_LONG", "x;y"]) {
    const r = await call("PATCH", `/api/mavlink/params/${encodeURIComponent(bad)}`, { token: admin, body: { connectionString: "udpout:127.0.0.1:14550", value: 1 } });
    assert.equal(r.status, 400, `${bad}: ${r.text}`);
  }
  const many = Array.from({ length: 5001 }, (_, i) => ({ name: `P${i}`, value: 1 }));
  const imp = await call("POST", "/api/mavlink/params/import", { token: admin, body: { connectionString: "udpout:127.0.0.1:14550", params: many } });
  assert.equal(imp.status, 400, imp.text);
});

test("no route is unreachable behind an earlier parameterised route", () => {
  // Express tries routes in registration order: GET /x/:id registered before
  // GET /x/export answers every /x/export request itself (as /params/:name did).
  const routes: Array<{ method: string; path: string }> = [];
  for (const layer of expressApp._router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      for (const p of [].concat(layer.route.path)) if (typeof p === "string") routes.push({ method, path: p });
    }
  }
  assert.ok(routes.length > 200, `only ${routes.length} routes found`);
  const toRegex = (p: string) => new RegExp("^" + p.split("/").map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/") + "$");
  const shadowed: string[] = [];
  routes.forEach((later, i) => {
    if (later.path.includes(":")) return;
    for (const earlier of routes.slice(0, i)) {
      if (earlier.method !== later.method || !earlier.path.includes(":")) continue;
      if (toRegex(earlier.path).test(later.path)) {
        // Allowed only when the earlier handler hands this path on (next()), as GET /params/:name does.
        if (earlier.path === "/api/mavlink/params/:name" && later.path === "/api/mavlink/params/export") continue;
        shadowed.push(`${later.method.toUpperCase()} ${later.path} is caught by ${earlier.path}`);
      }
    }
  });
  assert.deepEqual(shadowed, []);
});

test("backlog: DELETE /clear clears synced items instead of deleting an item called 'clear'", async () => {
  const admin = await login("admin");
  const q = await call("POST", "/api/backlog", { token: admin, body: { dataType: "telemetry", data: { a: 1 }, recordedAt: new Date().toISOString() } });
  assert.equal(q.status, 200, q.text);
  assert.equal((await call("PATCH", `/api/backlog/${q.json.id}/synced`, { token: admin })).status, 200);
  const cleared = await call("DELETE", "/api/backlog/clear", { token: admin });
  assert.equal(cleared.status, 200, cleared.text);
  // GET /api/backlog lists pending items only, so look at the store itself.
  const stored = readFileSync(path.join(dataDir, "offline_backlog.json"), "utf8");
  assert.equal(stored.includes(q.json.id), false, "the synced item is still there");
});

test("serial passthrough: the MAVLink master gets the bridges' connection rules", async () => {
  const admin = await login("admin");
  for (const connectionString of ["tcp:203.0.113.5:5760", "udpin:198.51.100.9:14550", "/etc/passwd"]) {
    const r = await call("POST", "/api/mavlink/serial-passthrough/start", { token: admin, body: { connectionString, localPort: 5760 } });
    assert.equal(r.status, 400, `${connectionString}: ${r.text}`);
  }
  assert.equal((await call("POST", "/api/mavlink/serial-passthrough/start", { token: admin, body: { connectionString: "/dev/ttyACM0", localPort: 1.5 } })).status, 400);
});

test("configuration workflows write nothing unless the vehicle is confirmed disarmed", async () => {
  const admin = await login("admin");
  const conn = "udpout:203.0.113.5:14550";
  // A refused link cannot confirm "disarmed": each workflow must stop before writing anything.
  const cases: Array<[string, unknown]> = [
    ["/api/mavlink/airframe/apply", { connectionString: conn, profileId: "quad_x", rebootAfter: false }],
    ["/api/mavlink/airframe/reconfigure", { connectionString: conn, profileId: "quad_x", rebootAfter: false }],
    ["/api/mavlink/mode-mapping/apply", { connectionString: conn, mapping: { FLTMODE1: 5 } }],
    ["/api/mavlink/calibration/start", { connectionString: conn, mode: "esc" }],
    ["/api/mavlink/optional-hardware/apply", { connectionString: conn, profileId: "dronecan_core" }],
  ];
  for (const [p, body] of cases) {
    const r = await call("POST", p, { token: admin, body });
    assert.equal(r.status, 409, `${p}: ${r.text}`);
    assert.equal(r.json.applied ?? r.json.baseApplied, undefined, "parameters were written");
  }
  // The mode-mapping workflow writes only its own parameters.
  const other = await call("POST", "/api/mavlink/mode-mapping/apply", { token: admin, body: { connectionString: conn, mapping: { ARMING_CHECK: 0 } } });
  assert.equal(other.status, 400, other.text);
  assert.match(other.json.error, /ARMING_CHECK/);
});

test("airframe profiles: 3-8 motors offered, bad requests refused before the vehicle is touched", async () => {
  const admin = await login("admin");
  const list = await call("GET", "/api/mavlink/airframe/profiles", { token: admin });
  assert.equal(list.status, 200, list.text);
  const counts = new Set(Object.values(list.json.profiles).map((p: any) => p.motors));
  for (const n of [3, 4, 5, 6, 8]) assert.ok(counts.has(n), `no ${n}-motor profile`);
  assert.match(list.json.profiles.penta.script, /MotorsMatrix:init\(5\)/);
  // A link that cannot confirm "disarmed" gets 409; these must be 400 first (validated before any bridge runs).
  const conn = "udpout:203.0.113.5:14550";
  for (const body of [
    { connectionString: conn, profileId: "penta_x" },
    { connectionString: conn, profileId: "penta", geometry: [{ angleDeg: 0, spin: "cw" }] },
    { connectionString: conn, profileId: "quad_x", geometry: [] },
    { connectionString: conn, profileId: "hexa_x", escProtocol: "warp9" },
  ]) {
    const r = await call("POST", "/api/mavlink/airframe/apply", { token: admin, body });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
  }
  const tri = await call("POST", "/api/mavlink/airframe/apply", { token: admin, body: { connectionString: conn, profileId: "tri", rebootAfter: false } });
  assert.equal(tri.status, 409, tri.text);
  assert.equal((await call("GET", "/api/mavlink/airframe/detect", { token: admin })).status, 400);
});

test("legacy motor telemetry: 4-motor clients unchanged, 3-8 motors accepted, the rest refused", async () => {
  const admin = await login("admin");
  const viewer = await login("viewer");
  // An old 4-motor client: same body as before, stored as sent, no motorCount added.
  const quad = await call("POST", "/api/motor-telemetry", {
    token: admin,
    body: { motor1Rpm: 5000, motor2Rpm: 5100, motor3Rpm: 4900, motor4Rpm: 5050, motor1Temp: 40, escTemp: 45 },
  });
  assert.equal(quad.status, 200, quad.text);
  assert.equal(quad.json.motor4Rpm, 5050);
  assert.equal(quad.json.motorCount, undefined);
  // A hexa with flat fields and a declared count.
  const hexa = await call("POST", "/api/motor-telemetry", {
    token: admin,
    body: { motorCount: 6, motor5Rpm: 5200, motor6Rpm: 5300, motor6Current: 12.5 },
  });
  assert.equal(hexa.status, 200, hexa.text);
  assert.equal(hexa.json.motor6Rpm, 5300);
  // An octo as an array: stored as motor1..motor8 fields with motorCount 8.
  const motors = Array.from({ length: 8 }, (_, i) => ({ rpm: 5000 + i, temp: 40 + i, current: 10 + i }));
  const octo = await call("POST", "/api/motor-telemetry", { token: admin, body: { motors } });
  assert.equal(octo.status, 200, octo.text);
  assert.equal(octo.json.motorCount, 8);
  assert.equal(octo.json.motor8Rpm, 5007);
  assert.equal(octo.json.motor8Temp, 47);
  assert.equal(octo.json.motors, undefined, "the array is not stored as well");
  const tri = await call("POST", "/api/motor-telemetry", { token: admin, body: { motors: motors.slice(0, 3) } });
  assert.equal(tri.status, 200, tri.text);
  assert.equal(tri.json.motorCount, 3);
  for (const body of [
    { motor9Rpm: 1000 }, // above 8 motors
    { motor0Rpm: 1000 },
    { motorCount: 2 },
    { motorCount: 9 },
    { motorCount: 4.5 },
    { motorCount: 4, motor5Rpm: 1000 }, // a motor the frame does not have
    { motors: motors.slice(0, 2) }, // fewer than 3
    { motors: [...motors, motors[0]] }, // more than 8
    { motors: motors.slice(0, 4), motorCount: 6 }, // count and array disagree
    { motors: motors.slice(0, 4), motor1Rpm: 1 }, // both forms at once
    { motors: [{ rpm: "fast" }, {}, {}] },
    { motors: [{ rpm: 1, colour: "red" }, {}, {}] },
    { motor1Rpm: -5 },
    { motor1Rpm: "5000" },
    [1, 2, 3],
  ]) {
    const r = await call("POST", "/api/motor-telemetry", { token: admin, body });
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
  }
  // Nothing about the permission changed: a viewer may read but not write.
  assert.equal((await call("POST", "/api/motor-telemetry", { token: viewer, body: { motor1Rpm: 1 } })).status, 403);
  const recent = await call("GET", "/api/motor-telemetry/recent?limit=10", { token: viewer });
  assert.equal(recent.status, 200, recent.text);
  assert.ok(recent.json.some((r: any) => r.motorCount === 8 && r.motor8Rpm === 5007));
  assert.ok(recent.json.some((r: any) => r.motor4Rpm === 5050 && r.motorCount === undefined));
  assert.equal(recent.json.length, 4, "the refused bodies stored nothing");
});

test("mission validate applies the upload's own rules (no vehicle needed)", async () => {
  const operator = await login("operator");
  const wp = (o: Record<string, unknown> = {}) => ({ lat: 29.7174, lng: -95.4018, altitude: 30, action: "flythrough", ...o });
  const ok = await call("POST", "/api/mavlink/mission/validate", { token: operator, body: { waypoints: [wp(), wp({ altitude: 60 })] } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.valid, true);
  // The old route allowed 500 m, read null as 0 and checked no action parameters.
  for (const [label, waypoints] of [
    ["300 m, above the 120 m mission ceiling", [wp({ altitude: 300 })]],
    ["null latitude", [wp({ lat: null })]],
    ["negative hover time", [wp(), wp({ action: "hover", actionParams: { hoverTime: -5 } })]],
    ["jump repeated forever", [wp(), wp(), wp({ action: "do_jump", actionParams: { targetSeq: 1, repeatCount: -1 } })]],
  ] as const) {
    const r = await call("POST", "/api/mavlink/mission/validate", { token: operator, body: { waypoints } });
    assert.equal(r.status, 400, `${label}: ${r.text}`);
    assert.equal(r.json.valid, false, label);
    assert.ok(Array.isArray(r.json.errors) && r.json.errors[0].length > 0, label);
  }
});

test("applied mission and fence records use a real content hash", async () => {
  const { contentHash } = await import("../../server/routes/mavlinkMission");
  const a = [{ lat: 29.7174, lng: -95.4018, altitude: 30 }, { lat: 29.72, lng: -95.4, altitude: 30 }];
  const b = [{ lat: 29.7174, lng: -95.4018, altitude: 30 }, { lat: 29.72, lng: -95.4, altitude: 110 }];
  // Same first 64 characters of JSON: the old "hash" recorded them as the same mission.
  assert.equal(JSON.stringify(a).slice(0, 64), JSON.stringify(b).slice(0, 64));
  assert.notEqual(contentHash(a), contentHash(b));
  assert.match(contentHash(a), /^[0-9a-f]{64}$/);
});

test("an /api path no route answers is a JSON 404, not the web app", async () => {
  const admin = await login("admin");
  const r = await call("GET", "/api/no-such-route", { token: admin });
  assert.equal(r.status, 404, r.text);
  assert.equal(r.json?.success, false);
  assert.match(String(r.json?.error), /No API route/);
});

test("malformed JSON is a 400 that says so; it never hangs", async () => {
  const admin = await login("admin");
  const r = await call("POST", "/api/ops/customers", { token: admin, raw: "{not json" });
  assert.equal(r.status, 400, r.text);
  assert.ok(r.json?.error, r.text);
});
