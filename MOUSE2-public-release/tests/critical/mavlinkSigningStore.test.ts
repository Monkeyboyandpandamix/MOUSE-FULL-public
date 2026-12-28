/**
 * RI-S9b: per-vehicle signing key store (server/mavlinkSigningStore.ts) and
 * how bridges get their key (server/bridge.ts withSigningEnv / safeSpawn).
 * Keys here are random per run and never printed.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  MavlinkSigningStore,
  SigningStoreError,
  globalSigningKey,
  keyFingerprint,
} from "../../server/mavlinkSigningStore";

const CONN = "tcp:127.0.0.1:5760";
const SCRIPTS = path.resolve(process.cwd(), "scripts");
const tmp = () => mkdtempSync(path.join(tmpdir(), "mouse-signing-"));

/** Every textual form a key could leak in. */
function forms(key: Buffer): string[] {
  return [key.toString("hex"), key.toString("hex").toUpperCase(), key.toString("base64"), key.toString("base64url")];
}

function assertNoKey(text: string, key: Buffer, where: string) {
  for (const f of forms(key)) assert.ok(!text.includes(f), `${where} contains key material`);
}

test("a provisioned key is sealed at rest: 0600 file, no key material, 0700/0600 store key", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    const r = s.beginRotation(CONN, { actor: "t", mode: "provision", droneId: "7" });
    assert.equal(r.current, null);
    assert.equal(r.currentSource, "none");
    assert.equal(r.next.length, 32);
    const raw = readFileSync(s.file, "utf8");
    assertNoKey(raw, r.next, "keys file");
    if (process.platform !== "win32") {
      assert.equal(statSync(s.file).mode & 0o777, 0o600);
      assert.equal(statSync(path.join(dir, "secrets")).mode & 0o777, 0o700);
      assert.equal(statSync(path.join(dir, "secrets", "mavlink_signing_store.key")).mode & 0o777, 0o600);
    }
    // Pending only: bridges still have no per-link key.
    assert.equal(s.activeKeyFor(CONN), null);
    assert.equal(s.list()[0].state, "rotating");
    const e = s.finishRotation(r.link, "new", "t");
    assert.equal(e.hasKey, true);
    assert.equal(e.fingerprint, keyFingerprint(r.next));
    assert.equal(e.droneId, "7");
    assert.deepEqual(s.activeKeyFor("tcp:localhost:5760"), r.next, "same link, other spelling");
    assertNoKey(JSON.stringify(s.list()), r.next, "list()");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotation keeps the old key until the vehicle is seen with the new one", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    const first = s.beginRotation(CONN, { actor: "t", mode: "provision" });
    s.finishRotation(first.link, "new", "t");
    assert.throws(() => s.beginRotation(CONN, { actor: "t", mode: "provision" }), /already has a key/);

    // Vehicle kept its key: nothing changes.
    const r1 = s.beginRotation(CONN, { actor: "t", mode: "rotate" });
    assert.deepEqual(r1.current, first.next);
    assert.equal(r1.currentSource, "entry");
    assert.deepEqual(s.activeKeyFor(CONN), first.next, "bridges keep the active key mid-rotation");
    s.finishRotation(r1.link, "old", "t");
    assert.deepEqual(s.activeKeyFor(CONN), first.next);
    assert.equal(s.list()[0].pendingFingerprint, null);

    // Outcome unknown: both kept, further changes refused until verified.
    const r2 = s.beginRotation(CONN, { actor: "t", mode: "rotate" });
    const e = s.finishRotation(r2.link, "unknown", "t", "link lost");
    assert.equal(e.state, "unconfirmed");
    assert.equal(e.pendingFingerprint, keyFingerprint(r2.next));
    assert.deepEqual(s.activeKeyFor(CONN), first.next);
    assert.throws(() => s.beginRotation(CONN, { actor: "t", mode: "rotate" }), /not confirmed/);
    const c = s.candidateKeys(CONN);
    assert.deepEqual(c.active, first.next);
    assert.deepEqual(c.pending, r2.next);

    s.finishRotation(r2.link, "new", "t");
    assert.deepEqual(s.activeKeyFor(CONN), r2.next);
    assert.equal(s.list()[0].state, "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a first provisioning the vehicle did not take leaves no entry", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    const r = s.beginRotation(CONN, { actor: "t", mode: "provision" });
    s.finishRotation(r.link, "old", "t");
    assert.deepEqual(s.list(), []);
    assert.throws(() => s.beginRotation(CONN, { actor: "t", mode: "rotate" }), /no key yet/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the global key is the 'current' key for a first per-vehicle provisioning", () => {
  const dir = tmp();
  const phrase = `phrase-${randomBytes(8).toString("hex")}`;
  try {
    const s = new MavlinkSigningStore(dir, { env: { MOUSE_MAVLINK_SIGNING_KEY: phrase } });
    const r = s.beginRotation(CONN, { actor: "t", mode: "provision" });
    assert.equal(r.currentSource, "global");
    assert.deepEqual(r.current, createHash("sha256").update(phrase).digest());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("globalSigningKey decodes like scripts/mavlink_common.py", () => {
  const hex = randomBytes(32).toString("hex");
  assert.deepEqual(globalSigningKey({ MOUSE_MAVLINK_SIGNING_KEY: hex }), Buffer.from(hex, "hex"));
  assert.deepEqual(globalSigningKey({ MOUSE_MAVLINK_SIGNING_KEY: "correct horse battery" }), createHash("sha256").update("correct horse battery").digest());
  assert.equal(globalSigningKey({ MOUSE_MAVLINK_SIGNING_KEY: "short" }), null);
  assert.equal(globalSigningKey({}), null);
});

test("with MOUSE_SIGNING_STORE_SECRET the keys file alone opens nothing, and a wrong secret is refused", () => {
  const dir = tmp();
  const secret = randomBytes(24).toString("hex");
  try {
    const s = new MavlinkSigningStore(dir, { env: { MOUSE_SIGNING_STORE_SECRET: secret } });
    const r = s.beginRotation(CONN, { actor: "t", mode: "provision" });
    s.finishRotation(r.link, "new", "t");
    assert.equal(s.storeKeySource(), "env");
    assert.throws(() => statSync(path.join(dir, "secrets", "mavlink_signing_store.key")), /ENOENT/);
    assert.deepEqual(s.activeKeyFor(CONN), r.next);

    const unset = new MavlinkSigningStore(dir, { env: {} });
    assert.throws(() => unset.activeKeyFor(CONN), (e: any) => e instanceof SigningStoreError && /not set/.test(e.message));
    const wrong = new MavlinkSigningStore(dir, { env: { MOUSE_SIGNING_STORE_SECRET: randomBytes(24).toString("hex") } });
    assert.throws(() => wrong.activeKeyFor(CONN), /does not match/);
    // Links without an entry are unaffected by a store that cannot be opened.
    assert.equal(wrong.activeKeyFor("tcp:127.0.0.1:5770"), null);
    assert.throws(() => new MavlinkSigningStore(dir, { env: { MOUSE_SIGNING_STORE_SECRET: "change-this-secret" } }).activeKeyFor(CONN), /placeholder/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sealed key is bound to its link (copying it to another entry does not open)", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    for (const c of [CONN, "tcp:127.0.0.1:5770"]) {
      const r = s.beginRotation(c, { actor: "t", mode: "provision" });
      s.finishRotation(r.link, "new", "t");
    }
    const data = JSON.parse(readFileSync(s.file, "utf8"));
    data.entries[1].active = data.entries[0].active;
    writeFileSync(s.file, JSON.stringify(data));
    assert.ok(s.activeKeyFor(CONN));
    assert.throws(() => s.activeKeyFor("tcp:127.0.0.1:5770"), /cannot be opened/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aliases: one vehicle key on two links; an alias cannot be claimed twice", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    const r = s.beginRotation(CONN, { actor: "t", mode: "provision", aliases: ["udp:192.168.4.1:14550"] });
    s.finishRotation(r.link, "new", "t");
    assert.deepEqual(s.list()[0].aliases, ["udpout:192.168.4.1:14550"]);
    assert.deepEqual(s.activeKeyFor("udpout:192.168.4.1:14550"), r.next);
    assert.throws(() => s.beginRotation("tcp:127.0.0.1:5770", { actor: "t", mode: "provision", aliases: ["udpout:192.168.4.1:14550"] }), /already belongs/);
    assert.throws(() => s.beginRotation("udpout:192.168.4.1:14550", { actor: "t", mode: "rotate" }), /alias of/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid links are refused before anything is stored", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    assert.throws(() => s.beginRotation("tcp:8.8.8.8:5760", { actor: "t", mode: "provision" }), /Invalid connection/);
    assert.throws(() => s.beginRotation("", { actor: "t", mode: "provision" }), /required/);
    assert.deepEqual(s.list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit log: provision/rotate/remove entries carry fingerprints, never keys; file is 0600", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    const r = s.beginRotation(CONN, { actor: "t", mode: "provision" });
    s.finishRotation(r.link, "new", "t");
    s.audit({ event: "provision", actor: "t", link: r.link, fingerprint: keyFingerprint(r.next), outcome: "confirmed" });
    s.remove(CONN);
    s.audit({ event: "remove", actor: "t", link: r.link, fingerprint: keyFingerprint(r.next), outcome: "ok" });
    assertNoKey(readFileSync(s.auditFile, "utf8"), r.next, "audit log");
    assert.deepEqual(s.recentAudit().map((a) => a.event), ["remove", "provision"]);
    if (process.platform !== "win32") assert.equal(statSync(s.auditFile).mode & 0o777, 0o600);
    assert.equal(s.activeKeyFor(CONN), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- bridges ---------------------------------------------------------------

test("safeSpawn hands a bridge its link's key in the environment, never in argv", async (t) => {
  const dir = tmp();
  const prevDir = process.env.DATA_DIR;
  const prevGlobal = process.env.MOUSE_MAVLINK_SIGNING_KEY;
  const globalHex = randomBytes(32).toString("hex");
  process.env.DATA_DIR = dir;
  process.env.MOUSE_MAVLINK_SIGNING_KEY = globalHex;
  const bridge = await import("../../server/bridge");
  const { mavlinkSigningStore } = await import("../../server/mavlinkSigningStore");
  const seen: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  bridge.__setSpawnerForTests(((_cmd: string, args: string[], opts?: any) => {
    seen.push({ args: [...args], env: opts?.env });
    const c: any = new EventEmitter();
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.stdin = new PassThrough();
    c.exitCode = 0;
    c.signalCode = null;
    return c;
  }) as any);
  t.after(() => {
    bridge.__setSpawnerForTests(null);
    if (prevDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDir;
    if (prevGlobal === undefined) delete process.env.MOUSE_MAVLINK_SIGNING_KEY;
    else process.env.MOUSE_MAVLINK_SIGNING_KEY = prevGlobal;
    rmSync(dir, { recursive: true, force: true });
  });

  const store = mavlinkSigningStore();
  const r = store.beginRotation(CONN, { actor: "t", mode: "provision" });
  store.finishRotation(r.link, "new", "t");
  const control = path.join(SCRIPTS, "mavlink_vehicle_control.py");

  // Per-link key, replacing the global one for this process only.
  bridge.safeSpawn("python3", [control, "action", "--connection", CONN, "--action", "arm"]);
  assert.equal(seen[0].env?.MOUSE_MAVLINK_SIGNING_KEY, r.next.toString("hex"));
  for (const a of seen[0].args) assertNoKey(a, r.next, "argv");
  assert.equal(process.env.MOUSE_MAVLINK_SIGNING_KEY, globalHex, "the server's own environment is untouched");

  // --connection=... form and another spelling of the same link.
  bridge.safeSpawn("python3", [control, "action", "--connection=tcp:localhost:5760"]);
  assert.equal(seen[1].env?.MOUSE_MAVLINK_SIGNING_KEY, r.next.toString("hex"));

  // A link with no per-vehicle key inherits the global key (no override passed).
  bridge.safeSpawn("python3", [control, "action", "--connection", "tcp:127.0.0.1:5770"]);
  assert.equal(seen[2].env, undefined);

  // Programs that are not our bridges never get a key.
  bridge.safeSpawn("mavproxy.py", ["--master", CONN, "--connection", CONN]);
  assert.equal(seen[3].env, undefined);
  bridge.safeSpawn("python3", ["/tmp/elsewhere/evil.py", "--connection", CONN]);
  assert.equal(seen[4].env, undefined);
  // The signing script is given its keys by its routes, not here.
  bridge.safeSpawn("python3", [path.join(SCRIPTS, "mavlink_signing.py"), "--connection", CONN], { env: { X: "1" } });
  assert.deepEqual(seen[5].env, { X: "1" });

  // A link whose key cannot be read: the bridge is not started at all.
  writeFileSync(store.file, JSON.stringify({ ...JSON.parse(readFileSync(store.file, "utf8")), check: Buffer.alloc(32).toString("base64") }));
  const before = seen.length;
  const child = bridge.safeSpawn("python3", [control, "action", "--connection", CONN]);
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  await new Promise((res) => child.on("close", res));
  assert.equal(seen.length, before, "not spawned");
  assert.match(JSON.parse(out).error, /signing key for this link cannot be read/);
  assertNoKey(out, r.next, "refusal message");
});

test("a damaged keys file does not stop bridges to other drones (LAND/RTL keep working); key management refuses", () => {
  const dir = tmp();
  try {
    const s = new MavlinkSigningStore(dir, { env: {} });
    const r = s.beginRotation(CONN, { actor: "t", mode: "provision" });
    s.finishRotation(r.link, "new", "t");
    writeFileSync(s.file, "{ not json", { mode: 0o600 });
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      assert.equal(s.activeKeyFor("tcp:127.0.0.1:5999"), null, "bridges fall back to the global key");
      assert.equal(s.activeKeyFor(CONN), null);
    } finally {
      console.error = orig;
    }
    assert.ok(errors.some((e) => /CRITICAL/.test(e) && /damaged/.test(e)), "reported loudly");
    assert.throws(() => s.beginRotation(CONN, { actor: "t", mode: "rotate" }), SigningStoreError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
