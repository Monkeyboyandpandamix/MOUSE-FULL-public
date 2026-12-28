/**
 * Remote-link policy (REMOTE-LINK-POLICY) through the real app: the policy API
 * and its permissions, short enrollment codes, the spawn gate on a real relay
 * link (fake bridges), the GCS-failsafe check driven by a fake companion's
 * heartbeat and a fake parameter bridge, and credential ageing on the WebSocket.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { useRouteHarness, onBridge, calls, argOf } from "./support/routeHarness";

const PORT_BASE = 20000 + Math.floor(Math.random() * 30000);
const h = useRouteHarness({ TRUST_PROXY: "1", MOUSE_REMOTE_LINK_PORT_BASE: String(PORT_BASE), MOUSE_REMOTE_LINK_PORT_COUNT: "20" });

let ipSeq = 1;
const remoteIp = () => `203.0.113.${ipSeq++}`;
const DAY = 86_400_000;

async function raw(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(h.base + p, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

let droneSeq = 0;
async function enrolledDrone(): Promise<{ droneId: string; deviceId: string; credential: string; conn: string }> {
  droneSeq++;
  const d = await h.call("POST", "/api/drones", { role: "admin", body: { name: `RLP ${droneSeq}`, callsign: `RLP-${droneSeq}-${Date.now()}`, connectionString: "tcp:127.0.0.1:5760" } });
  assert.equal(d.status, 200, d.text);
  const c = await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId: String(d.json.id) } });
  assert.equal(c.status, 200, c.text);
  const e = await raw("POST", "/api/remote-link/enroll", { "x-forwarded-for": remoteIp(), "x-forwarded-proto": "https" }, { code: c.json.secretCode });
  assert.equal(e.status, 200, e.text);
  const conn = (await h.call("GET", `/api/drones/${d.json.id}`, { role: "admin" })).json.connectionString;
  return { droneId: String(d.json.id), deviceId: e.json.deviceId, credential: e.json.credential, conn };
}

function openWs(credential: string): Promise<{ ws?: WebSocket; status?: number; texts: string[] }> {
  const texts: string[] = [];
  return new Promise((resolve) => {
    const ws = new WebSocket(h.base.replace(/^http/, "ws") + "/api/remote-link/ws", { headers: { authorization: `Bearer ${credential}` } });
    ws.on("message", (d: Buffer, isBinary: boolean) => {
      if (!isBinary) texts.push(d.toString());
    });
    ws.once("open", () => resolve({ ws, texts }));
    ws.once("unexpected-response", (_req, res) => {
      resolve({ status: res.statusCode, texts });
      res.resume();
    });
    ws.once("error", () => resolve({ status: -1, texts }));
  });
}

const until = async (cond: () => boolean | Promise<boolean>, ms = 8000, what = "condition") => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** A MAVLink2 HEARTBEAT from system 1, component 1: MAV_TYPE 2 (quad), given MAV_AUTOPILOT. */
const heartbeat = (autopilot: number) => Buffer.from([0xfd, 9, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 2, autopilot, 81, 4, 3, 0x12, 0x34]);

/** Runs one bridge through the real safeSpawn; resolves with its stdout. */
async function spawnBridge(args: string[]): Promise<string> {
  const { safeSpawn } = await import("../../server/bridge");
  const child = safeSpawn("python3", args);
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  await new Promise<void>((r) => child.on("close", () => r()));
  return out;
}

async function devicePolicy(deviceId: string) {
  const l = await h.call("GET", "/api/remote-link/devices", { role: "admin" });
  return l.json.devices.find((d: any) => d.id === deviceId)?.policy;
}

test("policy API: system_settings only; defaults all on; the last protection cannot be turned off; changes audited", async () => {
  assert.equal((await h.call("GET", "/api/remote-link/policy")).status, 401);
  assert.equal((await h.call("GET", "/api/remote-link/policy", { role: "viewer" })).status, 403);
  assert.equal((await h.call("PUT", "/api/remote-link/policy", { role: "viewer", body: { requireSigning: false } })).status, 403);
  const g = await h.call("GET", "/api/remote-link/policy", { role: "admin" });
  assert.equal(g.status, 200);
  assert.deepEqual([g.json.policy.requireSigning, g.json.policy.requireGcsFailsafe, g.json.policy.shortCodes], [true, true, true]);
  assert.deepEqual(g.json.limits, { shortCodeTtlMinutes: 5, credentialRotateAfterDays: 30, credentialGraceDays: 7 });

  assert.equal((await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { requireSigning: "off" } })).status, 400);
  const off2 = await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { requireSigning: false, requireGcsFailsafe: false } });
  assert.equal(off2.status, 200, off2.text);
  assert.deepEqual(off2.json.changed, ["requireSigning", "requireGcsFailsafe"]);
  const last = await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { shortCodes: false } });
  assert.equal(last.status, 400);
  assert.match(last.json.error, /At least one remote-link protection must stay on/);
  assert.equal((await h.call("GET", "/api/remote-link/policy", { role: "admin" })).json.policy.shortCodes, true);
  const back = await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { requireSigning: true, requireGcsFailsafe: true } });
  assert.equal(back.status, 200);
  const audit = (await h.call("GET", "/api/remote-link/audit", { role: "admin" })).json.entries;
  assert.ok(audit.some((e: any) => e.event === "policy.updated" && /requireSigning=off/.test(e.detail) && /\(\d+\)$/.test(e.actor)));
  assert.ok(audit.some((e: any) => e.event === "policy.update_refused"));
});

test("shortCodes: codes default to 5 minutes and longer ones need the protection off", async () => {
  const d = await h.call("POST", "/api/drones", { role: "admin", body: { name: "codes", callsign: `C-${Date.now()}`, connectionString: "tcp:127.0.0.1:5760" } });
  const droneId = String(d.json.id);
  const a = await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId } });
  const ttl = Date.parse(a.json.enrollment.expiresAt) - Date.parse(a.json.enrollment.createdAt);
  assert.equal(ttl, 5 * 60_000);
  const long = await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId, ttlMinutes: 15 } });
  assert.equal(long.status, 400);
  assert.match(long.json.error, /from 1 to 5/);
  assert.equal((await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { shortCodes: false } })).status, 200);
  try {
    const b = await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId } });
    assert.equal(Date.parse(b.json.enrollment.expiresAt) - Date.parse(b.json.enrollment.createdAt), 15 * 60_000);
    assert.equal((await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId, ttlMinutes: 60 } })).status, 200);
    assert.equal((await h.call("POST", "/api/remote-link/enrollments", { role: "admin", body: { droneId, ttlMinutes: 61 } })).status, 400);
  } finally {
    assert.equal((await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { shortCodes: true } })).status, 200);
  }
});

test("a restricted remote drone: flight refused with the reason, setup allowed; GCS failsafe read from the vehicle; fixed by a parameter write", async () => {
  const dev = await enrolledDrone();
  let fsValue = 0;
  onBridge((c) => {
    if (c.script === "mavlink_params.py" && c.args[1] === "get") return { stdout: { success: true, name: argOf(c, "--name"), value: fsValue } };
    if (c.script === "mavlink_params.py" && c.args[1] === "set") {
      fsValue = Number(argOf(c, "--value"));
      return { stdout: { success: true, name: argOf(c, "--name"), value: fsValue } };
    }
    if (c.script === "mavlink_vehicle_control.py") return { stdout: { success: true, ack: 0 } };
    return { stdout: { success: false, error: "unexpected" }, code: 1 };
  });

  // Not connected yet: restricted, and why.
  let p = await devicePolicy(dev.deviceId);
  assert.equal(p.restricted, true);
  assert.equal(p.signing.ok, false);
  assert.equal(p.gcsFailsafe.state, "checking");

  // The HTTP command route gets the refusal, and no bridge runs for it.
  const before = calls.length;
  const arm = await h.call("POST", "/api/mavlink/vehicle/action", { role: "admin", body: { connectionString: dev.conn, action: "arm" } });
  assert.equal(arm.status, 500);
  assert.match(arm.json.error, /restricted by the remote-link policy: signing required: no per-drone MAVLink signing key/);
  assert.equal(calls.slice(before).filter((c) => c.script === "mavlink_vehicle_control.py").length, 0);
  // The telemetry stream is refused too (through safeSpawn directly).
  assert.match(await spawnBridge(["scripts/mavlink_telemetry_stream.py", "--connection", dev.conn]), /restricted by the remote-link policy/);

  // The companion connects; its flight controller says ArduPilot. The server reads FS_GCS_ENABLE (0): blocked.
  const { ws } = await openWs(dev.credential);
  assert.ok(ws);
  try {
    const hbTimer = setInterval(() => ws!.send(heartbeat(3)), 100);
    try {
      await until(async () => (await devicePolicy(dev.deviceId)).gcsFailsafe.state === "blocked", 10000, "failsafe blocked");
      p = await devicePolicy(dev.deviceId);
      assert.equal(p.gcsFailsafe.autopilot, "ardupilot");
      assert.equal(p.gcsFailsafe.param, "FS_GCS_ENABLE");
      assert.match(p.reasons.join(" "), /FS_GCS_ENABLE is 0/);
      const reads = calls.filter((c) => c.script === "mavlink_params.py" && argOf(c, "--connection") === dev.conn);
      assert.ok(reads.length >= 1);
      assert.ok(reads.every((c) => c.args[1] === "get"), "the server only reads the parameter");

      // Recovery still runs on a restricted link.
      const rtl = await h.call("POST", "/api/mavlink/vehicle/action", { role: "admin", body: { connectionString: dev.conn, action: "set_mode", mode: "RTL" } });
      assert.equal(rtl.status, 200, rtl.text);

      // Signing off (an admin's choice), failsafe still required and blocked: still refused.
      assert.equal((await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { requireSigning: false } })).status, 200);
      const arm2 = await h.call("POST", "/api/mavlink/vehicle/action", { role: "admin", body: { connectionString: dev.conn, action: "arm" } });
      assert.match(arm2.json.error, /GCS failsafe required: FS_GCS_ENABLE is 0/);

      // The operator turns the failsafe on through the parameter bridge: re-checked, allowed.
      await spawnBridge(["scripts/mavlink_params.py", "set", "--connection", dev.conn, "--name", "FS_GCS_ENABLE", "--value", "3"]);
      await until(async () => (await devicePolicy(dev.deviceId)).gcsFailsafe.state === "ok", 10000, "failsafe ok");
      p = await devicePolicy(dev.deviceId);
      assert.equal(p.restricted, false);
      assert.equal(p.gcsFailsafe.value, 3);
      const n = calls.length;
      const arm3 = await h.call("POST", "/api/mavlink/vehicle/action", { role: "admin", body: { connectionString: dev.conn, action: "arm" } });
      assert.equal(arm3.status, 200, arm3.text);
      assert.equal(calls.slice(n).filter((c) => c.script === "mavlink_vehicle_control.py").length, 1);
      const audit = (await h.call("GET", "/api/remote-link/audit", { role: "admin" })).json.entries;
      assert.ok(audit.some((e: any) => e.event === "policy.failsafe_blocked" && e.deviceId === dev.deviceId));
      assert.ok(audit.some((e: any) => e.event === "policy.failsafe_ok" && e.deviceId === dev.deviceId));
    } finally {
      clearInterval(hbTimer);
    }
  } finally {
    ws!.close();
    await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { requireSigning: true } });
    onBridge(() => undefined);
  }
});

test("shortCodes: a credential over 30 days old is told to rotate on connect; over 37 days it is refused, rotation included", async () => {
  const dev = await enrolledDrone();
  const { remoteLinkStore } = await import("../../server/remoteLink");
  const rec = (remoteLinkStore() as any).data.devices.find((d: any) => d.id === dev.deviceId);
  rec.credentialSetAt = new Date(Date.now() - 31 * DAY).toISOString();

  const a = await openWs(dev.credential);
  assert.ok(a.ws, "still accepted in the grace period");
  await until(() => a.texts.length > 0, 5000, "rotation notice");
  const notice = JSON.parse(a.texts[0]);
  assert.equal(notice.type, "rotate_required");
  a.ws!.close();
  let audit = (await h.call("GET", "/api/remote-link/audit", { role: "admin" })).json.entries;
  assert.ok(audit.some((e: any) => e.event === "device.rotation_requested" && e.deviceId === dev.deviceId));
  const listed = (await h.call("GET", "/api/remote-link/devices", { role: "admin" })).json.devices.find((d: any) => d.id === dev.deviceId);
  assert.equal(listed.policy.credential.rotationRequired, true);

  // The companion rotates; its first use of the new credential resets the clock: no notice.
  const rot = await raw("POST", "/api/remote-link/device/rotate", { authorization: `Bearer ${dev.credential}` });
  assert.equal(rot.status, 200, rot.text);
  const b = await openWs(rot.json.credential);
  assert.ok(b.ws);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(b.texts, []);
  b.ws!.close();

  // Past the grace period: refused, and it cannot rotate itself out of it.
  rec.credentialSetAt = new Date(Date.now() - 38 * DAY).toISOString();
  assert.equal((await openWs(rot.json.credential)).status, 401);
  assert.equal((await raw("POST", "/api/remote-link/device/rotate", { authorization: `Bearer ${rot.json.credential}` })).status, 401);
  audit = (await h.call("GET", "/api/remote-link/audit", { role: "admin" })).json.entries;
  assert.ok(audit.some((e: any) => e.event === "device.auth_refused" && e.deviceId === dev.deviceId && /credential expired/.test(e.detail)));
  assert.equal(JSON.stringify(audit).includes(rot.json.credential), false);

  // With the protection off the age is not enforced (another protection stays on).
  assert.equal((await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { shortCodes: false } })).status, 200);
  try {
    const c = await openWs(rot.json.credential);
    assert.ok(c.ws);
    c.ws!.close();
  } finally {
    await h.call("PUT", "/api/remote-link/policy", { role: "admin", body: { shortCodes: true } });
  }
});
