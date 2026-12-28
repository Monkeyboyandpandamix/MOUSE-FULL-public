/**
 * RI-S9b: /api/mavlink/signing/* over HTTP through createApp(), with the fake
 * bridge (tests/critical/support/routeHarness.ts). The fake mavlink_signing.py
 * sees the keys the server gives it (in its environment), so the tests can
 * check that no response, log line, audit entry or argv ever carries them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { useRouteHarness, onBridge, calls, argOf, CONN, type SpawnCall } from "./support/routeHarness";

const h = useRouteHarness();
const post = (p: string, body: unknown, role: "admin" | "operator" | "viewer" = "operator") => h.call("POST", p, { role, body });
const get = (p: string, role: "admin" | "operator" | "viewer" = "operator") => h.call("GET", p, { role });

/** Every key value any fake bridge was handed, so we can look for leaks of all of them. */
const seenKeys = new Set<string>();
const logs: string[] = [];
for (const m of ["log", "info", "warn", "error", "debug"] as const) {
  const orig = console[m].bind(console);
  console[m] = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    orig(...args);
  };
}

function keysOf(c: SpawnCall): { current?: string; next?: string } {
  const current = c.env?.MOUSE_MAVLINK_SIGNING_KEY;
  const next = c.env?.MOUSE_MAVLINK_SIGNING_NEW_KEY;
  if (current) seenKeys.add(current);
  if (next) seenKeys.add(next);
  return { current, next };
}

function assertNoKeys(text: string, where: string) {
  for (const k of seenKeys) {
    const b = Buffer.from(k, "hex");
    for (const f of [k, k.toUpperCase(), b.toString("base64"), b.toString("base64url")]) {
      assert.ok(!text.includes(f), `${where} contains key material`);
    }
  }
}

/** A fake vehicle that remembers which key it holds. */
function vehicle() {
  const state = { key: null as string | null };
  onBridge((c) => {
    if (c.script === "mavlink_signing.py") {
      const k = keysOf(c);
      const action = argOf(c, "--action");
      if (action === "rotate") {
        if ((k.current ?? null) !== state.key) return { stdout: { success: false, holds: "old", error: "No heartbeat signed with the current key" }, code: 1 };
        state.key = k.next!;
        return { stdout: { success: true, holds: "new", confirmed: true } };
      }
      if (action === "status") return { stdout: { success: true, signedWithKey: k.current === state.key } };
      if (action === "probe") return { stdout: { success: true, heard: true, signed: state.key !== null } };
      if (action === "disable") {
        if ((k.current ?? null) !== state.key) return { stdout: { success: false, holds: "old", error: "No heartbeat" }, code: 1 };
        state.key = null;
        return { stdout: { success: true, holds: "none", confirmed: true } };
      }
    }
    if (c.script === "mavlink_vehicle_control.py") {
      keysOf(c);
      return { stdout: { success: true, armed: false } };
    }
    return { stdout: { success: false, error: "unexpected" }, code: 1 };
  });
  return state;
}

const signingCalls = (from: number) => calls.slice(from).filter((c) => c.script === "mavlink_signing.py");

function scanEverything(where: string, extra = "") {
  assertNoKeys(extra, `${where}: response`);
  assertNoKeys(logs.join("\n"), `${where}: logs`);
  for (const f of readdirSync(h.dataDir)) {
    const p = path.join(h.dataDir, f);
    if (statSync(p).isFile()) assertNoKeys(readFileSync(p, "utf8"), `${where}: ${f}`);
  }
  for (const c of calls) for (const a of c.args) assertNoKeys(a, `${where}: argv`);
}

test("viewer: 403 on every signing route; nothing spawned", async () => {
  const n = calls.length;
  assert.equal((await get("/api/mavlink/signing", "viewer")).status, 403);
  assert.equal((await get("/api/mavlink/signing/audit", "viewer")).status, 403);
  for (const p of ["provision", "rotate", "verify", "remove"]) {
    assert.equal((await post(`/api/mavlink/signing/${p}`, { connectionString: CONN }, "viewer")).status, 403, p);
  }
  assert.equal(calls.length, n);
});

test("invalid connection: 400, nothing stored or spawned", async () => {
  const n = calls.length;
  const r = await post("/api/mavlink/signing/provision", { connectionString: "tcp:8.8.8.8:5760" });
  assert.equal(r.status, 400);
  assert.equal(calls.length, n);
  assert.deepEqual((await get("/api/mavlink/signing")).json.keys, []);
});

test("provision → bridges sign with the key → rotate → remove, with no key in any output", async () => {
  const v = vehicle();
  let n = calls.length;
  const p = await post("/api/mavlink/signing/provision", { connectionString: CONN, droneId: "7" });
  assert.equal(p.status, 200, p.text);
  const [prov] = signingCalls(n);
  assert.equal(argOf(prov, "--action"), "rotate");
  const k1 = keysOf(prov).next!;
  assert.match(k1, /^[0-9a-f]{64}$/);
  assert.equal(keysOf(prov).current, undefined, "no previous key: the vehicle is addressed unsigned");
  assert.equal(p.json.entry.hasKey, true);
  assert.match(p.json.entry.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(p.json.entry.droneId, "7");
  assert.ok(p.json.entry.setAt);
  scanEverything("provision", p.text);

  // Listing shows status and fingerprint only.
  const list = await get("/api/mavlink/signing");
  assert.equal(list.status, 200);
  assert.equal(list.json.keys.length, 1);
  assert.deepEqual(Object.keys(list.json.keys[0]).sort(), [
    "aliases", "droneId", "fingerprint", "hasKey", "lastError", "link", "pendingFingerprint", "pendingSince", "setAt", "setBy", "state",
  ]);
  assert.equal(list.json.global.configured, false);
  scanEverything("list", list.text);

  // A command bridge on that link now gets the key in its environment.
  n = calls.length;
  const act = await post("/api/mavlink/vehicle/action", { connectionString: CONN, action: "set_mode", mode: "LOITER" });
  assert.equal(act.status, 200, act.text);
  const ctl = calls.slice(n).find((c) => c.script === "mavlink_vehicle_control.py")!;
  assert.equal(ctl.env?.MOUSE_MAVLINK_SIGNING_KEY, k1);

  // Rotate: signed with the old key, new key installed, bridges switch.
  n = calls.length;
  const r = await post("/api/mavlink/signing/rotate", { connectionString: CONN });
  assert.equal(r.status, 200, r.text);
  const [rot] = signingCalls(n);
  assert.equal(keysOf(rot).current, k1);
  const k2 = keysOf(rot).next!;
  assert.notEqual(k2, k1);
  assert.notEqual(r.json.entry.fingerprint, p.json.entry.fingerprint);
  assert.equal(v.key, k2);
  n = calls.length;
  await post("/api/mavlink/vehicle/action", { connectionString: CONN, action: "set_mode", mode: "LOITER" });
  assert.equal(calls.slice(n).find((c) => c.script === "mavlink_vehicle_control.py")!.env?.MOUSE_MAVLINK_SIGNING_KEY, k2);
  scanEverything("rotate", r.text);

  // Remove: the vehicle is told (signed with the current key) and the key is deleted.
  n = calls.length;
  const rm = await post("/api/mavlink/signing/remove", { connectionString: CONN });
  assert.equal(rm.status, 200, rm.text);
  assert.equal(keysOf(signingCalls(n)[0]).current, k2);
  assert.equal(v.key, null);
  assert.deepEqual((await get("/api/mavlink/signing")).json.keys, []);
  n = calls.length;
  await post("/api/mavlink/vehicle/action", { connectionString: CONN, action: "set_mode", mode: "LOITER" });
  assert.equal(calls.slice(n).find((c) => c.script === "mavlink_vehicle_control.py")!.env, undefined);
  scanEverything("remove", rm.text);

  // Audit trail, newest first, without key material.
  const audit = await get("/api/mavlink/signing/audit");
  assert.deepEqual(audit.json.entries.map((e: any) => e.event).slice(0, 3), ["remove", "rotate", "provision"]);
  assert.equal(audit.json.entries[1].previousFingerprint, p.json.entry.fingerprint);
  scanEverything("audit", audit.text);
});

test("a rotation the vehicle refused keeps the old key; an armed vehicle is refused", async () => {
  vehicle();
  const p = await post("/api/mavlink/signing/provision", { connectionString: "tcp:127.0.0.1:5771" });
  assert.equal(p.status, 200);

  let n = calls.length;
  onBridge((c) => {
    if (c.script !== "mavlink_signing.py") return undefined;
    keysOf(c);
    return { stdout: { success: false, holds: "old", error: "did not take the key" }, code: 1 };
  });
  const r = await post("/api/mavlink/signing/rotate", { connectionString: "tcp:127.0.0.1:5771" });
  assert.equal(r.status, 502);
  assert.match(r.json.note, /kept its previous key/);
  assert.equal(r.json.entry.fingerprint, p.json.entry.fingerprint);
  assert.equal(r.json.entry.state, "ok");
  assert.equal(r.json.entry.pendingFingerprint, null);
  assert.equal(signingCalls(n).length, 1);

  onBridge((c) => (c.script === "mavlink_signing.py" ? (keysOf(c), { stdout: { success: false, holds: "old", error: "Vehicle is armed; disarm before changing the signing key" }, code: 1 }) : undefined));
  n = calls.length;
  const armed = await post("/api/mavlink/signing/rotate", { connectionString: "tcp:127.0.0.1:5771" });
  assert.equal(armed.status, 502);
  assert.match(armed.json.error, /armed/);
  assert.equal(armed.json.entry.fingerprint, p.json.entry.fingerprint);
  scanEverything("refused rotation", r.text + armed.text);
});

test("an unconfirmed rotation keeps both keys until verify settles it", async () => {
  const LINK = "tcp:127.0.0.1:5772";
  const v = vehicle();
  const p = await post("/api/mavlink/signing/provision", { connectionString: LINK });
  assert.equal(p.status, 200);
  const k1 = v.key;

  // The vehicle took the new key but nobody saw it.
  onBridge((c) => {
    if (c.script !== "mavlink_signing.py") return undefined;
    const k = keysOf(c);
    v.key = k.next!;
    return { stdout: { success: false, holds: "unknown", error: "not heard" }, code: 1 };
  });
  const r = await post("/api/mavlink/signing/rotate", { connectionString: LINK });
  assert.equal(r.status, 502);
  assert.equal(r.json.entry.state, "unconfirmed");
  assert.equal(r.json.entry.fingerprint, p.json.entry.fingerprint, "active key unchanged");
  assert.ok(r.json.entry.pendingFingerprint);

  // Bridges keep the old key meanwhile; another change is refused.
  let n = calls.length;
  vehicle();
  await post("/api/mavlink/vehicle/action", { connectionString: LINK, action: "set_mode", mode: "LOITER" });
  assert.equal(calls.slice(n).find((c) => c.script === "mavlink_vehicle_control.py")!.env?.MOUSE_MAVLINK_SIGNING_KEY, k1);
  assert.equal((await post("/api/mavlink/signing/rotate", { connectionString: LINK })).status, 409);
  assert.equal((await post("/api/mavlink/signing/remove", { connectionString: LINK })).status, 409);

  // Verify: the vehicle signs with the pending key, so it becomes active.
  const held = { key: null as string | null };
  onBridge((c) => {
    if (c.script !== "mavlink_signing.py") return undefined;
    const k = keysOf(c);
    if (held.key === null) held.key = k.current ?? null; // first status call is with the pending key
    return { stdout: { success: true, signedWithKey: k.current === held.key } };
  });
  n = calls.length;
  const ver = await post("/api/mavlink/signing/verify", { connectionString: LINK });
  assert.equal(ver.status, 200, ver.text);
  assert.equal(ver.json.entry.state, "ok");
  assert.equal(ver.json.entry.fingerprint, r.json.entry.pendingFingerprint);
  assert.equal(ver.json.signsWithStoredKey, true);
  assert.equal(signingCalls(n).length, 1);
  scanEverything("verify", r.text + ver.text);
});

test("command lease: a user without the lease gets 409 and nothing reaches the vehicle", async () => {
  const LINK = "tcp:127.0.0.1:5773";
  vehicle();
  // admin takes the lease by flying the drone
  const a = await post("/api/mavlink/vehicle/action", { connectionString: LINK, action: "set_mode", mode: "GUIDED" }, "admin");
  assert.equal(a.status, 200, a.text);
  const n = calls.length;
  for (const p of ["provision", "rotate", "verify", "remove"]) {
    const r = await post(`/api/mavlink/signing/${p}`, { connectionString: LINK }, "operator");
    assert.equal(r.status, 409, `${p}: ${r.text}`);
    assert.match(r.json.error, /controlled by/);
  }
  assert.equal(signingCalls(n).length, 0);
});

test("forget drops a key without contacting the vehicle; the global key is reported as the fallback", async () => {
  const LINK = "tcp:127.0.0.1:5774";
  vehicle();
  assert.equal((await post("/api/mavlink/signing/provision", { connectionString: LINK })).status, 200);
  process.env.MOUSE_MAVLINK_SIGNING_KEY = "a-global-test-passphrase-" + Date.now();
  try {
    const n = calls.length;
    const r = await post("/api/mavlink/signing/remove", { connectionString: LINK, forget: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(signingCalls(n).length, 0);
    assert.match(r.json.note, /global/);
    const list = await get("/api/mavlink/signing");
    assert.equal(list.json.global.configured, true);
    assert.match(list.json.global.fingerprint, /^[0-9a-f]{16}$/);
    assert.ok(!list.text.includes(process.env.MOUSE_MAVLINK_SIGNING_KEY));
    assert.ok(!list.json.keys.some((k: any) => k.link === LINK));
  } finally {
    delete process.env.MOUSE_MAVLINK_SIGNING_KEY;
  }
});
