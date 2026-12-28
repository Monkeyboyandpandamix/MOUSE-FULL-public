/**
 * Remote-link policy (REMOTE-LINK-POLICY, owner decision 2026-12-08), without
 * the HTTP app (remoteLinkPolicyRoutes.test.ts covers that): the policy file,
 * the spawn gate, credential ageing, heartbeat parsing and the GCS-failsafe
 * checker with a fake hub and a fake parameter reader.
 */
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  RemoteLinkPolicyStore,
  PolicyError,
  RECOVERY_MODES,
  allowedWhileRestricted,
  clearFailsafeStatus,
  setFailsafeStatus,
  spawnGateFor,
  restrictionReasons,
  rotationRequired,
  maxCredentialAgeMs,
  __resetRemoteLinkPolicyForTests,
  type RemoteLinkPolicy,
} from "../../server/remoteLink/policy";
import { FailsafePolicyChecker, failsafeParamsFor } from "../../server/remoteLink/policyChecker";
import { failsafeStatus } from "../../server/remoteLink/policy";
import { RemoteLinkStore } from "../../server/remoteLink/deviceStore";
import { heartbeatTypeAutopilot } from "../../server/remoteLink/mavlinkFramer";
import { SAFE_MODES } from "../../server/commandLease";
import { mavlinkSigningStore } from "../../server/mavlinkSigningStore";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "mouse-rlp-"));
  dirs.push(d);
  return d;
}
const savedDataDir = process.env.DATA_DIR;
before(() => {
  process.env.DATA_DIR = tmp();
  delete process.env.MOUSE_SIGNING_STORE_SECRET;
  delete process.env.MOUSE_MAVLINK_SIGNING_KEY;
});
after(() => {
  if (savedDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = savedDataDir;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ALL_ON: RemoteLinkPolicy = { requireSigning: true, requireGcsFailsafe: true, shortCodes: true, updatedAt: null, updatedBy: null };
const DAY = 86_400_000;

// -- policy file -------------------------------------------------------------------------

test("policy: all three protections on by default; at least one must stay on; saved 0600", () => {
  const dir = tmp();
  const s = new RemoteLinkPolicyStore(dir);
  assert.deepEqual(s.get(), ALL_ON);
  let r = s.update({ requireSigning: false }, "admin (u1)");
  assert.deepEqual(r.changed, ["requireSigning"]);
  assert.equal(r.policy.requireSigning, false);
  assert.equal(r.policy.updatedBy, "admin (u1)");
  if (process.platform !== "win32") assert.equal(statSync(s.file).mode & 0o777, 0o600);
  r = s.update({ requireGcsFailsafe: false }, "admin (u1)");
  assert.equal(r.policy.shortCodes, true);
  // The last one cannot go.
  assert.throws(() => s.update({ shortCodes: false }, "admin (u1)"), (e: any) => e instanceof PolicyError && e.status === 400 && /At least one/.test(e.message));
  assert.throws(() => s.update({ requireSigning: false, requireGcsFailsafe: false, shortCodes: false }, "x"), PolicyError);
  // But swapping which one is on, in one request, is fine.
  r = s.update({ requireSigning: true, shortCodes: false }, "admin (u1)");
  assert.deepEqual([r.policy.requireSigning, r.policy.requireGcsFailsafe, r.policy.shortCodes], [true, false, false]);
  // Validation.
  assert.throws(() => s.update({ requireSigning: "no" }, "x"), /true or false/);
  assert.throws(() => s.update({ bogus: true }, "x"), /Unknown setting/);
  assert.throws(() => s.update(null, "x"), PolicyError);
  assert.equal(s.update({ requireSigning: true }, "x").changed.length, 0, "no change, no write");
  // Persisted.
  const again = new RemoteLinkPolicyStore(dir);
  assert.deepEqual([again.get().requireSigning, again.get().requireGcsFailsafe, again.get().shortCodes], [true, false, false]);
});

test("policy: a damaged file, or one with every protection off, means all on (fail closed)", () => {
  for (const body of ["{not json", JSON.stringify({ requireSigning: false, requireGcsFailsafe: false, shortCodes: false }), JSON.stringify({ requireSigning: "yes" })]) {
    const dir = tmp();
    writeFileSync(path.join(dir, "remote_link_policy.json"), body);
    const err = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(new RemoteLinkPolicyStore(dir).get(), ALL_ON, body);
    } finally {
      console.error = err;
    }
  }
});

// -- credentials and codes ------------------------------------------------------------

function clock(start = Date.parse("2026-12-08T12:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

test("shortCodes: 5-minute codes by default and at most; off: 15 by default, 60 at most", () => {
  const c = clock();
  const store = new RemoteLinkStore(tmp(), { now: c.now });
  const short = { defaultTtlMinutes: 5, maxTtlMinutes: 5 };
  const a = store.createEnrollment({ droneId: "d1", createdBy: "a", ...short });
  assert.equal(Date.parse(a.enrollment.expiresAt) - c.now(), 5 * 60_000);
  assert.throws(() => store.createEnrollment({ droneId: "d1", createdBy: "a", ttlMinutes: 6, ...short }), /from 1 to 5 \(short enrollment codes are required/);
  assert.equal(Date.parse(store.createEnrollment({ droneId: "d1", createdBy: "a", ttlMinutes: 2, ...short }).enrollment.expiresAt) - c.now(), 2 * 60_000);
  const b = store.createEnrollment({ droneId: "d1", createdBy: "a" });
  assert.equal(Date.parse(b.enrollment.expiresAt) - c.now(), 15 * 60_000);
  assert.equal(Date.parse(store.createEnrollment({ droneId: "d1", createdBy: "a", ttlMinutes: 60 }).enrollment.expiresAt) - c.now(), 60 * 60_000);
  assert.throws(() => store.createEnrollment({ droneId: "d1", createdBy: "a", ttlMinutes: 61 }), /from 1 to 60/);
});

test("shortCodes: credentials must rotate after 30 days and are refused after 7 more (audited) until re-enrolled", () => {
  const c = clock();
  const store = new RemoteLinkStore(tmp(), { now: c.now });
  const { code } = store.createEnrollment({ droneId: "d1", createdBy: "a" });
  const { credential, device } = store.redeemEnrollment(code, { address: "198.51.100.1" })!;
  const max = maxCredentialAgeMs(ALL_ON)!;
  assert.equal(max, 37 * DAY);
  assert.equal(maxCredentialAgeMs({ ...ALL_ON, shortCodes: false }), null);

  c.advance(29 * DAY);
  assert.equal(rotationRequired(store.credentialAgeMs(device.id), ALL_ON), false);
  c.advance(2 * DAY); // day 31: in the grace period
  assert.equal(rotationRequired(store.credentialAgeMs(device.id), ALL_ON), true);
  assert.equal(rotationRequired(store.credentialAgeMs(device.id), { ...ALL_ON, shortCodes: false }), false);
  assert.ok(store.authenticate(credential, "198.51.100.1", { maxCredentialAgeMs: max }), "still accepted in the grace period");

  // Rotating in the grace period: the new credential completes it and the clock restarts.
  const next = store.rotate(device.id, "198.51.100.1");
  c.advance(1 * DAY);
  const after = store.authenticate(next, "198.51.100.1", { maxCredentialAgeMs: max });
  assert.ok(after);
  assert.equal(after!.credentialIssuedAt, new Date(c.now()).toISOString());
  assert.equal(rotationRequired(store.credentialAgeMs(device.id), ALL_ON), false);

  // Never rotated again: refused once 37 days have passed.
  c.advance(37 * DAY + 1000);
  assert.equal(store.authenticate(next, "198.51.100.1", { maxCredentialAgeMs: max }), null);
  const refused = store.recentAudit(5).find((e) => e.event === "device.auth_refused");
  assert.match(refused!.detail!, /credential expired/);
  assert.equal(JSON.stringify(store.recentAudit(50)).includes(next.split("_").slice(2).join("_")), false, "no secret in the audit");
  // Without the policy the same credential still works (the protection is off).
  assert.ok(store.authenticate(next, "198.51.100.1", {}));
  // Re-enrollment gives a fresh credential.
  const re = store.redeemEnrollment(store.createEnrollment({ droneId: "d1", createdBy: "a" }).code, { address: "x" })!;
  assert.ok(store.authenticate(re.credential, "x", { maxCredentialAgeMs: max }));
});

test("a device record from before credentialSetAt counts from its last finished rotation, else enrollment", async () => {
  const { credentialIssuedAt } = await import("../../server/remoteLink/deviceStore");
  assert.equal(credentialIssuedAt({ createdAt: "2026-01-01T00:00:00.000Z", rotatedAt: null }), "2026-01-01T00:00:00.000Z");
  assert.equal(credentialIssuedAt({ createdAt: "2026-01-01T00:00:00.000Z", rotatedAt: "2026-02-01T00:00:00.000Z", pendingSecretHash: null }), "2026-02-01T00:00:00.000Z");
  assert.equal(credentialIssuedAt({ createdAt: "2026-01-01T00:00:00.000Z", rotatedAt: "2026-02-01T00:00:00.000Z", pendingSecretHash: "ab" }), "2026-01-01T00:00:00.000Z");
});

// -- heartbeat ---------------------------------------------------------------------------

test("heartbeat: MAV_TYPE and MAV_AUTOPILOT from v1, v2 and trimmed v2 frames", () => {
  const v2 = Buffer.from([0xfd, 9, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 2, 3, 81, 4, 3, 0x12, 0x34]);
  assert.deepEqual(heartbeatTypeAutopilot(v2), { type: 2, autopilot: 3 });
  const px4 = Buffer.from(v2);
  px4[15] = 12;
  assert.deepEqual(heartbeatTypeAutopilot(px4), { type: 2, autopilot: 12 });
  const v1 = Buffer.from([0xfe, 9, 0, 1, 1, 0, 0, 0, 0, 0, 6, 8, 0, 0, 3, 0x12, 0x34]);
  assert.deepEqual(heartbeatTypeAutopilot(v1), { type: 6, autopilot: 8 });
  // MAVLink2 trims trailing zeros: a 5-byte payload has autopilot 0 (generic).
  const trimmed = Buffer.from([0xfd, 5, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 2, 0x12, 0x34]);
  assert.deepEqual(heartbeatTypeAutopilot(trimmed), { type: 2, autopilot: 0 });
  const notHb = Buffer.from(v2);
  notHb[7] = 1;
  assert.equal(heartbeatTypeAutopilot(notHb), null);
});

// -- spawn gate ------------------------------------------------------------------------

const PY = (script: string, ...rest: string[]) => [path.join("scripts", script), ...rest];

test("gate: a restricted drone gets setup and recovery bridges only, never flight or the telemetry stream", () => {
  __resetRemoteLinkPolicyForTests();
  const port = 47_000 + Math.floor(Math.random() * 1000);
  const conn = `tcp:127.0.0.1:${port}`;
  const dev = { id: "1111111111111111", droneId: "d9", localPort: port };
  const allowed = [
    PY("mavlink_signing.py", "provision", "--connection", conn),
    PY("mavlink_params.py", "get", "--connection", conn, "--name", "FS_GCS_ENABLE"),
    PY("mavlink_params.py", "set", "--connection", conn, "--name", "FS_GCS_ENABLE", "--value", "1"),
    PY("mavlink_params.py", "list", "--connection", conn),
    PY("mavlink_inspector.py", "--connection", conn, "--timeout", "6"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "rtl"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "land"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "hold"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "disarm"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "require_disarmed"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "set_mode", "--mode", "RTL"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "set_mode", "--mode", "smart_rtl"),
  ];
  const refused = [
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "arm"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "takeoff", "--altitude", "10"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "set_mode", "--mode", "GUIDED"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "set_mode", "--mode", "AUTO"),
    PY("mavlink_vehicle_control.py", "action", "--connection", conn, "--action", "reboot"),
    PY("mavlink_vehicle_control.py", "manual", "--connection", conn),
    PY("mavlink_vehicle_control.py", "manual-session", "--connection", conn),
    PY("mavlink_telemetry_stream.py", "--connection", conn),
    PY("mavlink_mission.py", "upload", "--connection", conn),
    PY("mavlink_fence.py", "upload", "--connection", conn),
    PY("mavlink_gps_denied.py", "configure", "--connection", conn),
    PY("mavlink_link_share.py", "--connection", conn),
    PY("mavlink_calibration.py", "start", "--connection", conn),
  ];
  for (const a of allowed) assert.equal(allowedWhileRestricted(a), true, a.join(" "));
  for (const a of refused) assert.equal(allowedWhileRestricted(a), false, a.join(" "));

  // Default policy, no signing key, failsafe not checked: restricted for both reasons.
  const reasons = restrictionReasons(dev);
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /signing required: no per-drone MAVLink signing key for tcp:127\.0\.0\.1:\d+: provision one/);
  assert.match(reasons[1], /GCS failsafe required: Not checked yet/);
  const g = spawnGateFor(dev, refused[0]);
  assert.match(g!.refuse!, /Drone d9 .* is restricted by the remote-link policy: signing required: .*GCS failsafe required/);
  assert.match(g!.refuse!, /only setup .* and recovery commands/);
  assert.equal(spawnGateFor(dev, allowed[1]), null, "a parameter read passes, with nothing to do after");
  // A write of a GCS-failsafe parameter (or an import) re-checks once the bridge exits.
  assert.equal(typeof spawnGateFor(dev, allowed[2])!.onSpawn, "function");
  assert.equal(spawnGateFor(dev, allowed[2])!.refuse, undefined);
  assert.equal(typeof spawnGateFor(dev, PY("mavlink_params.py", "import", "--connection", conn))!.onSpawn, "function");
  assert.equal(spawnGateFor(dev, PY("mavlink_params.py", "set", "--connection", conn, "--name", "ATC_RAT_RLL_P", "--value", "0.1")), null);

  // Failsafe confirmed: still restricted by signing alone.
  setFailsafeStatus(dev.id, { state: "ok", reason: "FS_GCS_ENABLE is 1", checkedAt: new Date().toISOString(), autopilot: "ardupilot", param: "FS_GCS_ENABLE", value: 1 });
  assert.deepEqual(restrictionReasons(dev).map((r) => r.split(":")[0]), ["signing required"]);
  // Provision a per-drone key for the relay link (as the signing route does): no longer restricted.
  const ss = mavlinkSigningStore();
  const rot = ss.beginRotation(conn, { actor: "test", mode: "provision" });
  rot.next.fill(0);
  ss.finishRotation(rot.link, "new", "test");
  assert.deepEqual(restrictionReasons(dev), []);
  assert.equal(spawnGateFor(dev, refused[0]), null);
  // Failsafe blocked again: restricted again.
  setFailsafeStatus(dev.id, { state: "blocked", reason: "FS_GCS_ENABLE is 0", checkedAt: null, autopilot: "ardupilot", param: "FS_GCS_ENABLE", value: 0 });
  assert.match(spawnGateFor(dev, refused[0])!.refuse!, /GCS failsafe required: FS_GCS_ENABLE is 0/);
  // A protection that is off is not checked.
  assert.deepEqual(restrictionReasons(dev, { ...ALL_ON, requireGcsFailsafe: false }), []);
  clearFailsafeStatus(dev.id);
  ss.remove(conn);
});

test("gate: recovery modes are exactly the command lease's safe modes", () => {
  assert.deepEqual([...RECOVERY_MODES].sort(), [...SAFE_MODES].sort());
});

// -- GCS failsafe checker ---------------------------------------------------------------

class FakeHub extends EventEmitter {
  connected = new Set<string>();
  ident = new Map<string, { mavAutopilot: number; mavType: number | null }>();
  isConnected(id: string) {
    return this.connected.has(id);
  }
  vehicleIdentity(id: string) {
    return this.connected.has(id) ? this.ident.get(id) ?? null : null;
  }
  connectedDeviceIds() {
    return [...this.connected];
  }
  attach(id: string) {
    this.connected.add(id);
    this.emit("attached", { deviceId: id });
  }
}

function rig(params: Record<string, number | string>, policy: RemoteLinkPolicy = ALL_ON) {
  const hub = new FakeHub();
  const reads: Array<{ conn: string; name: string }> = [];
  const changes: Array<{ id: string; state: string }> = [];
  const devices = [{ id: "2222222222222222", droneId: "d2", localPort: 47999 } as any];
  const checker = new FailsafePolicyChecker({
    hub,
    devices: () => devices,
    policy: () => policy,
    heartbeatWaitMs: 200,
    pollMs: 10,
    retryMs: 60,
    readParam: async (conn, name) => {
      reads.push({ conn, name });
      const v = params[name];
      if (typeof v === "number") return { ok: true, value: v };
      return { ok: false, error: typeof v === "string" ? v : `Parameter not found or timed out: ${name}` };
    },
    onChange: (id, s) => changes.push({ id, state: s.state }),
  });
  return { hub, reads, changes, checker, id: devices[0].id };
}

const until = async (cond: () => boolean, ms = 3000, what = "condition") => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

test("checker: ArduPilot FS_GCS_ENABLE 0 blocks, non-zero allows; read through the relay link, never written", async () => {
  clearFailsafeStatus();
  const params: Record<string, number> = { FS_GCS_ENABLE: 0 };
  const r = rig(params);
  r.checker.start();
  try {
    assert.equal(failsafeStatus(r.id).state, "checking", "unknown until checked");
    r.hub.ident.set(r.id, { mavAutopilot: 3, mavType: 2 });
    r.hub.attach(r.id);
    await until(() => failsafeStatus(r.id).state === "blocked", 3000, "blocked");
    const s = failsafeStatus(r.id);
    assert.equal(s.autopilot, "ardupilot");
    assert.equal(s.param, "FS_GCS_ENABLE");
    assert.match(s.reason, /FS_GCS_ENABLE is 0: the vehicle's GCS failsafe is off/);
    assert.equal(r.reads[0].conn, "tcp:127.0.0.1:47999");
    // Blocked: read again every retry interval; once the vehicle has it on, allowed.
    const n = r.reads.length;
    await until(() => r.reads.length > n, 2000, "periodic re-check");
    params.FS_GCS_ENABLE = 3;
    await until(() => failsafeStatus(r.id).state === "ok", 2000, "ok");
    assert.equal(failsafeStatus(r.id).value, 3);
    // Ok: no more periodic reads.
    const m = r.reads.length;
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(r.reads.length, m);
    // Every attach re-checks (state goes through "checking").
    params.FS_GCS_ENABLE = 0;
    r.hub.attach(r.id);
    await until(() => failsafeStatus(r.id).state === "blocked", 2000, "blocked after re-attach");
    assert.ok(r.changes.some((c) => c.state === "checking"));
    assert.ok(r.reads.every((x) => ["FS_GCS_ENABLE", "FS_GCS_ENABL"].includes(x.name)));
  } finally {
    r.checker.stop();
  }
});

test("checker: PX4 uses NAV_DLL_ACT; ArduPlane's FS_GCS_ENABL; other autopilots and no heartbeat are not ok", async () => {
  assert.deepEqual(failsafeParamsFor("px4"), ["NAV_DLL_ACT"]);
  assert.deepEqual(failsafeParamsFor("generic"), []);
  assert.deepEqual(failsafeParamsFor(null), []);

  clearFailsafeStatus();
  let r = rig({ NAV_DLL_ACT: 0 });
  r.checker.start();
  r.hub.ident.set(r.id, { mavAutopilot: 12, mavType: 2 });
  r.hub.attach(r.id);
  await until(() => failsafeStatus(r.id).state === "blocked", 2000, "px4 blocked");
  assert.equal(failsafeStatus(r.id).autopilot, "px4");
  assert.match(failsafeStatus(r.id).reason, /NAV_DLL_ACT is 0/);
  r.checker.stop();

  clearFailsafeStatus();
  r = rig({ NAV_DLL_ACT: 2 });
  r.checker.start();
  r.hub.ident.set(r.id, { mavAutopilot: 12, mavType: 2 });
  r.hub.attach(r.id);
  await until(() => failsafeStatus(r.id).state === "ok", 2000, "px4 ok");
  r.checker.stop();

  clearFailsafeStatus();
  r = rig({ FS_GCS_ENABL: 1 }); // ArduPlane
  r.checker.start();
  r.hub.ident.set(r.id, { mavAutopilot: 3, mavType: 1 });
  r.hub.attach(r.id);
  await until(() => failsafeStatus(r.id).state === "ok", 2000, "plane ok");
  assert.deepEqual(r.reads.map((x) => x.name), ["FS_GCS_ENABLE", "FS_GCS_ENABL"]);
  r.checker.stop();

  clearFailsafeStatus();
  r = rig({ FS_GCS_ENABLE: "Timed out: link busy" });
  r.checker.start();
  r.hub.ident.set(r.id, { mavAutopilot: 3, mavType: 2 });
  r.hub.attach(r.id);
  await until(() => failsafeStatus(r.id).state === "blocked", 2000, "unreadable blocked");
  assert.match(failsafeStatus(r.id).reason, /Could not read the GCS failsafe .*link busy/);
  assert.deepEqual(r.reads.map((x) => x.name).slice(0, 1), ["FS_GCS_ENABLE"]);
  r.checker.stop();

  clearFailsafeStatus();
  r = rig({});
  r.checker.start();
  r.hub.ident.set(r.id, { mavAutopilot: 0, mavType: 2 }); // generic
  r.hub.attach(r.id);
  await until(() => failsafeStatus(r.id).state === "blocked", 2000, "generic blocked");
  assert.match(failsafeStatus(r.id).reason, /no known GCS-failsafe parameter/);
  assert.equal(r.reads.length, 0);
  r.checker.stop();

  clearFailsafeStatus();
  r = rig({ FS_GCS_ENABLE: 1 });
  r.checker.start();
  r.hub.attach(r.id); // no heartbeat yet
  await until(() => /No flight-controller heartbeat/.test(failsafeStatus(r.id).reason), 2000, "no heartbeat");
  assert.equal(failsafeStatus(r.id).state, "checking");
  r.hub.ident.set(r.id, { mavAutopilot: 3, mavType: 2 }); // heard later: the retry picks it up
  await until(() => failsafeStatus(r.id).state === "ok", 3000, "ok after heartbeat");
  r.checker.stop();
});

test("checker: nothing is read while the protection is off or the drone is away", async () => {
  clearFailsafeStatus();
  const r = rig({ FS_GCS_ENABLE: 1 }, { ...ALL_ON, requireGcsFailsafe: false });
  r.checker.start();
  r.hub.ident.set(r.id, { mavAutopilot: 3, mavType: 2 });
  r.hub.attach(r.id);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.reads.length, 0);
  r.checker.stop();

  clearFailsafeStatus();
  const r2 = rig({ FS_GCS_ENABLE: 1 });
  r2.checker.start();
  await r2.checker.check(r2.id, "test");
  assert.equal(failsafeStatus(r2.id).state, "checking");
  assert.match(failsafeStatus(r2.id).reason, /Waiting for the drone to connect/);
  assert.equal(r2.reads.length, 0);
  r2.checker.stop();
});
