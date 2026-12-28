/**
 * Remote link routes and the relay WebSocket (REMOTE-LINK-1) through the real
 * app (createApp): permissions, the enrollment lifecycle over HTTP, the TLS
 * rule, rate limits, the WebSocket login, revocation and rotation.
 * TRUST_PROXY=1 lets a test pose as a remote client (X-Forwarded-For) with or
 * without TLS at the proxy (X-Forwarded-Proto).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { useRouteHarness } from "./support/routeHarness";

const PORT_BASE = 20000 + Math.floor(Math.random() * 30000);
const h = useRouteHarness({ TRUST_PROXY: "1", MOUSE_REMOTE_LINK_PORT_BASE: String(PORT_BASE), MOUSE_REMOTE_LINK_PORT_COUNT: "20" });

let ipSeq = 1;
/** A fresh remote client address per call site, so per-address limits do not leak between tests. */
const remoteIp = () => `198.51.100.${ipSeq++}`;

async function raw(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(h.base + p, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

/** By default from a new remote address over TLS (at the proxy), so tests do not share the per-address limit. */
const enroll = (code: string, headers: Record<string, string> = { "x-forwarded-for": remoteIp(), "x-forwarded-proto": "https" }) =>
  raw("POST", "/api/remote-link/enroll", headers, { code });

let droneSeq = 0;
async function newDrone(): Promise<string> {
  droneSeq++;
  const r = await h.call("POST", "/api/drones", { role: "admin", body: { name: `RL ${droneSeq}`, callsign: `RL-${droneSeq}-${Date.now()}`, connectionString: "tcp:127.0.0.1:5760" } });
  assert.equal(r.status, 200, r.text);
  return String(r.json.id);
}

async function newCode(droneId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId, ...extra } });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.secretCode, /^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/);
  assert.equal(r.json.enrollment.codeHash, undefined);
  return r.json.secretCode;
}

function wsUrl(): string {
  return h.base.replace(/^http/, "ws") + "/api/remote-link/ws";
}

/** Opens the relay WebSocket; resolves with the socket, or the HTTP status it was refused with. */
function openWs(headers: Record<string, string>, url = wsUrl()): Promise<{ ws?: WebSocket; status?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      resolve({ status: res.statusCode });
      res.resume();
    });
    ws.once("error", () => resolve({ status: -1 }));
  });
}

const until = async (cond: () => boolean | Promise<boolean>, ms = 5000, what = "condition") => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("admin routes need system_settings; device routes need no session", async () => {
  assert.equal((await h.call("GET", "/api/remote-link/devices")).status, 401);
  assert.equal((await h.call("GET", "/api/remote-link/devices", { role: "viewer" })).status, 403);
  assert.equal((await h.call("POST", "/api/remote-link/enrollments", { role: "viewer", body: { droneId: "1" } })).status, 403);
  assert.equal((await h.call("POST", "/api/remote-link/devices/0123456789abcdef/revoke", { role: "viewer" })).status, 403);
  assert.equal((await h.call("GET", "/api/remote-link/audit", { role: "viewer" })).status, 403);
  assert.equal((await h.call("GET", "/api/remote-link/devices", { role: "operator" })).status, 200);
  // Public, but still checked: an unknown code is 401, not "Authentication required" for a session.
  const r = await enroll("AAAAA-AAAAA-AAAAA-AAAAA");
  assert.equal(r.status, 401);
  assert.equal(r.json.error, "Invalid or expired enrollment code");
});

test("enrollment: validation, single use, drone bound to its local relay port, no secrets in the listing or audit", async () => {
  assert.equal((await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: {} })).status, 400);
  assert.equal((await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId: "no-such-drone" } })).status, 404);
  const droneId = await newDrone();
  for (const ttlMinutes of [0, 61, "x"]) {
    assert.equal((await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId, ttlMinutes } })).status, 400);
  }
  const code = await newCode(droneId, { deviceName: "pi-1" });
  const pending = await h.call("GET", "/api/remote-link/devices", { role: "admin" });
  assert.equal(pending.json.enrollments.filter((e: any) => e.droneId === droneId).length, 1);

  const r = await enroll(code);
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.credential, /^mrl1_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
  assert.equal(r.json.wsPath, "/api/remote-link/ws");
  assert.equal((await enroll(code)).status, 401, "single use");

  const drone = await h.call("GET", `/api/drones/${droneId}`, { role: "admin" });
  const list = await h.call("GET", "/api/remote-link/devices", { role: "admin" });
  const dev = list.json.devices.find((d: any) => d.id === r.json.deviceId);
  assert.equal(drone.json.connectionString, `tcp:127.0.0.1:${dev.localPort}`);
  assert.equal(dev.connectionString, drone.json.connectionString);
  assert.equal(dev.name, "pi-1");
  assert.equal(dev.link.listening, true);
  assert.equal(dev.link.connected, false);
  assert.ok(dev.localPort >= PORT_BASE && dev.localPort < PORT_BASE + 20);
  const listed = JSON.stringify(list.json);
  assert.equal(/secretHash|codeHash/.test(listed), false);
  // The secret is base64url and may itself contain "_": take everything after "mrl1_<id>_".
  const secret = r.json.credential.split("_").slice(2).join("_");
  assert.equal(secret.length, 43);
  const audit = await h.call("GET", "/api/remote-link/audit", { role: "admin" });
  assert.ok(audit.json.entries.some((e: any) => e.event === "device.enrolled" && e.deviceId === r.json.deviceId));
  const auditText = JSON.stringify(audit.json) + readFileSync(path.join(h.dataDir, "remote_link_audit.jsonl"), "utf8");
  assert.equal(auditText.includes(secret) || auditText.includes(code.replace(/-/g, "")), false);
  // The command lease and allowlists see a plain loopback TCP link.
  const { validateConnectionString, connectionIdentity } = await import("../../server/mavlinkConnection");
  assert.equal(validateConnectionString(drone.json.connectionString), drone.json.connectionString);
  assert.equal(connectionIdentity(drone.json.connectionString), `tcp:127.0.0.1:${dev.localPort}`);

  // A cancelled enrollment cannot be used.
  const code2 = await newCode(droneId);
  const id2 = (await h.call("GET", "/api/remote-link/devices", { role: "admin" })).json.enrollments[0].id;
  assert.equal((await h.call("DELETE", `/api/remote-link/enrollments/${id2}`, { role: "admin" })).status, 200);
  assert.equal((await enroll(code2)).status, 401);
});

test("a relay port is a real drone to the simulator-only interlocks, and shareable for the stream and manual control", async () => {
  const droneId = await newDrone();
  const r = await enroll(await newCode(droneId));
  assert.equal(r.status, 200);
  const conn = (await h.call("GET", `/api/drones/${droneId}`, { role: "admin" })).json.connectionString as string;
  const { experimentalActuationAllowed, followActuationAllowed } = await import("../../server/actuationInterlock");
  const { checkStreamLink } = await import("../../server/services/telemetryStream");
  const { supportsPersistentSession } = await import("../../server/services/manualControlSession");
  const env = {} as NodeJS.ProcessEnv;
  // Loopback, but not a simulator: refused without the owner's opt-in.
  assert.equal(experimentalActuationAllowed(conn, env).allowed, false);
  assert.equal(followActuationAllowed("ground", conn, env).allowed, false);
  // SITL on loopback is still allowed.
  assert.equal(experimentalActuationAllowed("tcp:127.0.0.1:5760", env).allowed, true);
  assert.equal(followActuationAllowed("ground", "tcp:127.0.0.1:5760", env).allowed, true);
  // Several bridges may share the relay port (the hub is a router).
  assert.equal(checkStreamLink(conn, conn), conn);
  assert.throws(() => checkStreamLink("tcp:127.0.0.1:5760", "tcp:127.0.0.1:5760"), /needs its own link/);
  assert.equal(supportsPersistentSession(conn), true);
  assert.equal(supportsPersistentSession("tcp:127.0.0.1:5760"), false);
  // Once revoked, the port is no longer a relay port.
  await h.call("POST", `/api/remote-link/devices/${r.json.deviceId}/revoke`, { role: "admin" });
  assert.equal(supportsPersistentSession(conn), false);
});

test("TLS is required unless the client is on this machine", async () => {
  const ip = remoteIp();
  const plain = await enroll("AAAAA-AAAAA-AAAAA-AAAAA", { "x-forwarded-for": ip, "x-forwarded-proto": "http" });
  assert.equal(plain.status, 403);
  assert.match(plain.json.error, /TLS is required/);
  const tls = await enroll("AAAAA-AAAAA-AAAAA-AAAAA", { "x-forwarded-for": ip, "x-forwarded-proto": "https" });
  assert.equal(tls.status, 401, "reached the code check");
  const local = await enroll("AAAAA-AAAAA-AAAAA-AAAAA", {});
  assert.equal(local.status, 401, "plain HTTP from this machine reaches the code check");
  const rot = await raw("POST", "/api/remote-link/device/rotate", { "x-forwarded-for": ip });
  assert.equal(rot.status, 403);
  assert.equal((await openWs({ "x-forwarded-for": ip, authorization: "Bearer x" })).status, 403);
});

test("enrollment is rate limited per address (5 a minute)", async () => {
  const ip = remoteIp();
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    statuses.push((await enroll(`AAAAA-AAAAA-AAAAA-AAAA${i}`, { "x-forwarded-for": ip, "x-forwarded-proto": "https" })).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  // Even a valid code from that address, until the minute is up.
  const code = await newCode(await newDrone());
  const blocked = await enroll(code, { "x-forwarded-for": ip, "x-forwarded-proto": "https" });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "60");
  assert.equal((await enroll(code, { "x-forwarded-for": remoteIp(), "x-forwarded-proto": "https" })).status, 200);
});

test("relay WebSocket: credential in the Authorization header only; frames reach the local port; revocation cuts it at once", async () => {
  const droneId = await newDrone();
  const r = await enroll(await newCode(droneId));
  const cred = r.json.credential as string;
  const port = (await h.call("GET", "/api/remote-link/devices", { role: "admin" })).json.devices.find((d: any) => d.id === r.json.deviceId).localPort;

  assert.equal((await openWs({})).status, 401);
  assert.equal((await openWs({ authorization: "Basic abc" })).status, 401);
  assert.equal((await openWs({}, `${wsUrl()}?credential=${encodeURIComponent(cred)}`)).status, 401, "credential in the URL is ignored");
  assert.equal((await openWs({ authorization: `Bearer ${cred}x` })).status, 401);

  const { ws } = await openWs({ authorization: `Bearer ${cred}` });
  assert.ok(ws, "authenticated");
  const closed = new Promise<{ code: number; at: number }>((res) => ws!.on("close", (code) => res({ code, at: Date.now() })));
  await until(async () => {
    const l = await h.call("GET", "/api/remote-link/devices", { role: "admin" });
    return l.json.devices.find((d: any) => d.id === r.json.deviceId)?.link?.connected === true;
  }, 5000, "connected status");

  // A bridge on the local port hears the drone, and the drone hears the bridge.
  const sock = net.connect(port, "127.0.0.1");
  const got: Buffer[] = [];
  sock.on("data", (d) => got.push(d));
  await new Promise<void>((res) => sock.once("connect", () => res()));
  await new Promise((res) => setTimeout(res, 50));
  const hb = Buffer.from([0xfd, 9, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 2, 3, 81, 4, 3, 0x12, 0x34]);
  ws!.send(hb);
  await until(() => Buffer.concat(got).equals(hb), 5000, "downlink to bridge");
  const fromDrone: Buffer[] = [];
  ws!.on("message", (d: Buffer) => fromDrone.push(Buffer.from(d)));
  const gcsHb = Buffer.from(hb);
  gcsHb[5] = 255;
  sock.write(gcsHb);
  await until(() => Buffer.concat(fromDrone).equals(gcsHb), 5000, "uplink to drone");

  // Revoke over the API: the drone's socket closes with 4403 and the bridge's port goes away.
  const t0 = Date.now();
  const rev = await h.call("POST", `/api/remote-link/devices/${r.json.deviceId}/revoke`, { role: "admin", body: { reason: "test" } });
  assert.equal(rev.status, 200);
  assert.ok(rev.json.device.revokedAt);
  const c = await closed;
  assert.equal(c.code, 4403);
  assert.ok(c.at - t0 < 1500, `closed ${c.at - t0} ms after the revoke request`);
  await new Promise<void>((res) => (sock.destroyed ? res() : sock.once("close", () => res())));
  await assert.rejects(
    new Promise((res, rej) => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => { s.destroy(); res(null); });
      s.once("error", rej);
    }),
    /ECONNREFUSED/,
  );
  assert.equal((await openWs({ authorization: `Bearer ${cred}` })).status, 401, "revoked credential refused");
  assert.equal((await h.call("POST", "/api/remote-link/devices/0123456789abcdef/revoke", { role: "admin" })).status, 404);
  assert.equal((await h.call("POST", "/api/remote-link/devices/not-an-id/revoke", { role: "admin" })).status, 400);
});

test("rotation: the device gets a new credential; the old one ends when the new one is used", async () => {
  const r = await enroll(await newCode(await newDrone()));
  const old = r.json.credential as string;
  assert.equal((await raw("POST", "/api/remote-link/device/rotate", {})).status, 401);
  const rot = await raw("POST", "/api/remote-link/device/rotate", { authorization: `Bearer ${old}` });
  assert.equal(rot.status, 200, rot.text);
  const next = rot.json.credential as string;
  assert.notEqual(next, old);
  const a = await openWs({ authorization: `Bearer ${next}` });
  assert.ok(a.ws);
  a.ws!.close();
  assert.equal((await openWs({ authorization: `Bearer ${old}` })).status, 401);
});

test("failed WebSocket logins are rate limited per address (10 a minute)", async () => {
  const ip = remoteIp();
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await openWs({ authorization: "Bearer nope", "x-forwarded-for": ip, "x-forwarded-proto": "https" })).status!);
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429]);
});

test("the browser's /ws channel still works next to the relay path; unknown paths are refused", async () => {
  const ui = await new Promise<boolean>((resolve) => {
    const ws = new WebSocket(h.base.replace(/^http/, "ws") + "/ws");
    ws.once("open", () => { ws.close(); resolve(true); });
    ws.once("error", () => resolve(false));
  });
  assert.equal(ui, true);
  assert.equal((await openWs({}, h.base.replace(/^http/, "ws") + "/nope")).status, 400);
});
