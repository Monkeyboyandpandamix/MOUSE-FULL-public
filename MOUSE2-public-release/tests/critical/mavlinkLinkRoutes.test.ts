/**
 * server/routes/mavlinkLinks.ts over HTTP through createApp(), with a fake
 * process spawner (tests/critical/support/routeHarness.ts): SiK radio
 * parameters and modem, serial passthrough, RTK/NTRIP profiles and streaming,
 * GPS injection. Every route here needs system_settings.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { useRouteHarness, onBridge, bridgeCalls, calls, argOf, CONN, type SpawnCall } from "./support/routeHarness";

for (const k of ["MOUSE_SIK_AT_CMD", "MOUSE_SERIAL_PASSTHROUGH_CMD", "MOUSE_NTRIP_CLIENT_CMD", "MOUSE_GPS_INJECT_CMD"]) delete process.env[k];
const h = useRouteHarness();

const post = (p: string, body: unknown, role: "admin" | "operator" | "viewer" = "operator") => h.call("POST", p, { role, body });
const get = (p: string, role: "admin" | "operator" | "viewer" = "operator") => h.call("GET", p, { role });
const spawnsOf = (command: string, from: number): SpawnCall[] => calls.slice(from).filter((c) => c.command === command);

/** A fake parameter store behind mavlink_params.py get/set. */
function paramBridge(store: Record<string, number>, opts: { failSet?: (name: string) => boolean; drift?: Record<string, number> } = {}) {
  onBridge((c) => {
    if (c.script !== "mavlink_params.py") return { stdout: { success: false }, code: 1 };
    const name = argOf(c, "--name")!;
    if (c.args[1] === "set") {
      if (opts.failSet?.(name)) return { stdout: { success: false, error: `PARAM_SET ${name} not acknowledged` }, code: 1 };
      store[name] = Number(argOf(c, "--value"));
      return { stdout: { success: true, name, value: store[name] } };
    }
    if (!(name in store)) return { stdout: { success: false, error: "Parameter not found" }, code: 1 };
    return { stdout: { success: true, name, value: opts.drift?.[name] ?? store[name] } };
  });
}

test("link routes need a session and system_settings: a viewer is refused before anything starts", async () => {
  const n = calls.length;
  const routes: Array<[string, string, unknown?]> = [
    ["GET", `/api/mavlink/radio-sik/status?connectionString=${encodeURIComponent(CONN)}`],
    ["POST", "/api/mavlink/radio-sik/apply", { connectionString: CONN }],
    ["POST", "/api/mavlink/radio-sik/apply-verify", { connectionString: CONN }],
    ["POST", "/api/mavlink/radio-sik/modem-query", { port: "/dev/ttyUSB0" }],
    ["GET", "/api/mavlink/radio-sik/modem-profiles"],
    ["POST", "/api/mavlink/radio-sik/modem-apply-profile", { port: "/dev/ttyUSB0", profileId: "robust" }],
    ["GET", "/api/mavlink/serial-passthrough/status"],
    ["POST", "/api/mavlink/serial-passthrough/start", { connectionString: "/dev/ttyACM0" }],
    ["POST", "/api/mavlink/serial-passthrough/stop", {}],
    ["GET", "/api/mavlink/rtk/profiles"],
    ["GET", "/api/mavlink/rtk/profiles/export"],
    ["POST", "/api/mavlink/rtk/profiles", { name: "n", host: "h", mountpoint: "m" }],
    ["POST", "/api/mavlink/rtk/profiles/import", { profiles: [] }],
    ["DELETE", "/api/mavlink/rtk/profiles/x"],
    ["GET", "/api/mavlink/rtk/status"],
    ["POST", "/api/mavlink/rtk/start", { host: "h", mountpoint: "m", connectionString: "c" }],
    ["POST", "/api/mavlink/rtk/reconnect", { profileId: "x", connectionString: "c" }],
    ["POST", "/api/mavlink/rtk/stop", {}],
    ["GET", "/api/mavlink/gps-inject/status"],
    ["POST", "/api/mavlink/gps-inject/start", { connectionString: "c", host: "h", mountpoint: "m" }],
    ["POST", "/api/mavlink/gps-inject/stop", {}],
  ];
  for (const [m, p, body] of routes) {
    assert.equal((await h.call(m, p, { body })).status, 401, `${m} ${p}`);
    assert.equal((await h.call(m, p, { role: "viewer", body })).status, 403, `${m} ${p}`);
  }
  assert.equal(calls.length, n);
});

// ---------- SiK radio parameters ----------

test("SiK status reads the serial port's stream-rate parameters; unreadable ones are null", async () => {
  paramBridge({ SERIAL2_PROTOCOL: 2, SERIAL2_BAUD: 57, SR2_POSITION: 2, TELEM_DELAY: 0 });
  const n = calls.length;
  const r = await get(`/api/mavlink/radio-sik/status?connectionString=${encodeURIComponent(CONN)}&serialPort=2`);
  assert.equal(r.status, 200);
  assert.equal(r.json.serialPort, 2);
  assert.equal(r.json.values.SERIAL2_BAUD, 57);
  assert.equal(r.json.values.SR2_EXTRA1, null);
  assert.equal(bridgeCalls(n).length, 10);
  assert.ok(bridgeCalls(n).every((c) => c.args[1] === "get" && argOf(c, "--connection") === CONN));
  const clamped = await get(`/api/mavlink/radio-sik/status?connectionString=${encodeURIComponent(CONN)}&serialPort=99`);
  assert.equal(clamped.json.serialPort, 8);
  assert.equal((await get("/api/mavlink/radio-sik/status")).status, 400);
});

test("SiK apply writes the profile's parameters for the chosen serial port", async () => {
  const store: Record<string, number> = {};
  paramBridge(store);
  const r = await post("/api/mavlink/radio-sik/apply", { connectionString: CONN, serialPort: 3, profile: "low_latency" });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.equal(r.json.failed.length, 0);
  assert.equal(store.SERIAL3_BAUD, 115);
  assert.equal(store.SR3_POSITION, 8);
  assert.equal(store.TELEM_DELAY, 0);
});

test("SiK apply refuses bad input before writing any parameter", async () => {
  paramBridge({});
  const n = calls.length;
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ profile: "long_range" }, /connectionString/],
    [{ connectionString: CONN, profile: "max_power" }, /profile must be/],
    // A non-numeric value used to reach the bridge as "--value NaN", which
    // Python's float() accepts: the flight controller got a NaN parameter.
    [{ connectionString: CONN, overrides: { SERIAL1_BAUD: "fast" } }, /override/i],
    [{ connectionString: CONN, overrides: { SR1_POSITION: null } }, /override/i],
    [{ connectionString: CONN, overrides: { "bad name!": 1 } }, /override/i],
    [{ connectionString: CONN, overrides: { THIS_NAME_IS_TOO_LONG_FOR_MAVLINK: 1 } }, /override/i],
    [{ connectionString: CONN, serialPort: "abc" }, /serialPort/],
    [{ connectionString: CONN, serialPort: 1.5 }, /serialPort/],
  ];
  for (const p of ["/api/mavlink/radio-sik/apply", "/api/mavlink/radio-sik/apply-verify"]) {
    for (const [body, err] of cases) {
      const r = await post(p, body);
      assert.equal(r.status, 400, `${p} ${JSON.stringify(body)}`);
      assert.match(r.json.error, err);
    }
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("SiK apply: numeric overrides are applied on top of the profile", async () => {
  const store: Record<string, number> = {};
  paramBridge(store);
  const r = await post("/api/mavlink/radio-sik/apply", { connectionString: CONN, profile: "long_range", overrides: { SR1_EXTRA1: "4", sr1_extra2: 5 } });
  assert.equal(r.json.success, true);
  assert.equal(store.SR1_EXTRA1, 4);
  assert.equal(store.SR1_EXTRA2, 5);
});

test("SiK apply does not report success when parameter writes failed", async () => {
  paramBridge({}, { failSet: () => true });
  const all = await post("/api/mavlink/radio-sik/apply", { connectionString: CONN });
  assert.equal(all.json.success, false, "no parameter was written");
  assert.equal(all.json.failed.length, 8);
  assert.match(all.json.error, /8 of 8/);
  paramBridge({}, { failSet: (name) => name === "SERIAL1_BAUD" });
  const one = await post("/api/mavlink/radio-sik/apply", { connectionString: CONN });
  assert.equal(one.json.success, false);
  assert.equal(one.json.applied.length, 7);
  assert.deepEqual(one.json.failed.map((f: any) => f.name), ["SERIAL1_BAUD"]);
});

test("SiK apply-verify reads every parameter back and reports mismatches", async () => {
  const store: Record<string, number> = {};
  paramBridge(store);
  const ok = await post("/api/mavlink/radio-sik/apply-verify", { connectionString: CONN, verifyDelayMs: 100 });
  assert.equal(ok.json.success, true);
  assert.equal(ok.json.verifiedOk, true);
  assert.equal(ok.json.verified.SERIAL1_BAUD, 57);

  paramBridge(store, { drift: { SR1_POSITION: 9 } });
  const drift = await post("/api/mavlink/radio-sik/apply-verify", { connectionString: CONN, verifyDelayMs: 100 });
  assert.equal(drift.json.verifiedOk, false);
  assert.deepEqual(drift.json.mismatches, [{ name: "SR1_POSITION", expected: 2, actual: 9 }]);
});

// ---------- SiK modem (AT commands) ----------

test("SiK modem query: port and command are allowlisted, and nothing runs without a configured tool", async () => {
  const n = calls.length;
  assert.equal((await post("/api/mavlink/radio-sik/modem-query", {})).status, 400);
  for (const body of [{ port: "/dev/ttyUSB0; reboot" }, { port: "/dev/ttyUSB0", command: "ATI $(id)" }]) {
    const r = await post("/api/mavlink/radio-sik/modem-query", body);
    assert.ok(r.status >= 400, JSON.stringify(body));
    assert.equal(r.json.success, false);
  }
  delete process.env.MOUSE_SIK_AT_CMD;
  assert.equal((await post("/api/mavlink/radio-sik/modem-query", { port: "/dev/ttyUSB0" })).status, 503);
  assert.equal(calls.length, n);
});

test("SiK modem query runs the configured tool with the port and command as separate arguments", async () => {
  process.env.MOUSE_SIK_AT_CMD = "sik-at-tool --port {port} --cmd {cmd}";
  try {
    onBridge(() => ({ stdout: "OK\r\nSiK 2.0", code: 0 }));
    const n = calls.length;
    const r = await post("/api/mavlink/radio-sik/modem-query", { port: "/dev/ttyUSB0", command: "ATI5" });
    assert.equal(r.status, 200);
    assert.equal(r.json.success, true);
    assert.match(r.json.stdout, /SiK/);
    const [c] = spawnsOf("sik-at-tool", n);
    assert.deepEqual(c.args, ["--port", "/dev/ttyUSB0", "--cmd", "ATI5"]);
    onBridge(() => ({ stderr: "no radio", code: 2 }));
    const fail = await post("/api/mavlink/radio-sik/modem-query", { port: "/dev/ttyUSB0" });
    assert.equal(fail.json.success, false);
    assert.equal(fail.json.code, 2);
  } finally {
    delete process.env.MOUSE_SIK_AT_CMD;
  }
});

test("SiK modem profile: every AT command of the profile runs; failures are counted", async () => {
  const profiles = await get("/api/mavlink/radio-sik/modem-profiles");
  assert.ok(profiles.json.profiles.robust.length > 0);
  assert.equal((await post("/api/mavlink/radio-sik/modem-apply-profile", { port: "/dev/ttyUSB0" })).status, 400);
  process.env.MOUSE_SIK_AT_CMD = "sik-at-tool --port {port} --cmd {cmd}";
  try {
    assert.equal((await post("/api/mavlink/radio-sik/modem-apply-profile", { port: "/dev/ttyUSB0", profileId: "nope" })).status, 404);
    onBridge((c) => ({ code: argOf(c, "--cmd") === "AT&W" ? 1 : 0 }));
    const n = calls.length;
    const r = await post("/api/mavlink/radio-sik/modem-apply-profile", { port: "/dev/ttyUSB0", profileId: "robust" });
    assert.equal(r.status, 200);
    assert.deepEqual(spawnsOf("sik-at-tool", n).map((c) => argOf(c, "--cmd")), profiles.json.profiles.robust);
    assert.equal(r.json.failedCount, 1);
    assert.equal(r.json.success, false);
  } finally {
    delete process.env.MOUSE_SIK_AT_CMD;
  }
});

// ---------- serial passthrough ----------

test("serial passthrough: the connection gets the bridges' rules and the port must be valid", async () => {
  process.env.MOUSE_SERIAL_PASSTHROUGH_CMD = "passthru --master={conn} --out=udp:127.0.0.1:{port}";
  try {
    const n = calls.length;
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /connectionString/],
      [{ connectionString: "/etc/passwd" }, /Invalid connection/],
      [{ connectionString: "tcp:8.8.8.8:5760" }, /Invalid connection/],
      [{ connectionString: "/dev/ttyACM0", localPort: 70000 }, /localPort/],
      [{ connectionString: "/dev/ttyACM0", localPort: 14550.5 }, /localPort/],
    ];
    for (const [body, err] of cases) {
      const r = await post("/api/mavlink/serial-passthrough/start", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.json.error, err);
    }
    delete process.env.MOUSE_SERIAL_PASSTHROUGH_CMD;
    assert.equal((await post("/api/mavlink/serial-passthrough/start", { connectionString: "/dev/ttyACM0" })).status, 503);
    assert.equal(calls.length, n);
  } finally {
    delete process.env.MOUSE_SERIAL_PASSTHROUGH_CMD;
  }
});

test("serial passthrough: start, refuse a second start, stop", async () => {
  process.env.MOUSE_SERIAL_PASSTHROUGH_CMD = "passthru --master={conn} --out=udp:127.0.0.1:{port}";
  try {
    onBridge(() => ({ hang: true }));
    const n = calls.length;
    const r = await post("/api/mavlink/serial-passthrough/start", { connectionString: "/dev/ttyACM0", localPort: 14660 });
    assert.equal(r.status, 200);
    assert.equal(r.json.state.running, true);
    assert.deepEqual(spawnsOf("passthru", n)[0].args, ["--master=/dev/ttyACM0", "--out=udp:127.0.0.1:14660"]);
    assert.equal((await post("/api/mavlink/serial-passthrough/start", { connectionString: "/dev/ttyACM0" })).status, 409);
    assert.equal((await get("/api/mavlink/serial-passthrough/status")).json.state.running, true);
    const stop = await post("/api/mavlink/serial-passthrough/stop", {});
    assert.equal(stop.json.state.running, false);
    assert.equal((await get("/api/mavlink/serial-passthrough/status")).json.state.running, false);
  } finally {
    delete process.env.MOUSE_SERIAL_PASSTHROUGH_CMD;
  }
});

// ---------- RTK / NTRIP ----------

test("RTK profiles: saved with a password that no response ever contains", async () => {
  const secret = `pw-${randomBytes(8).toString("hex")}`;
  assert.equal((await post("/api/mavlink/rtk/profiles", { name: "x", host: "h" })).status, 400);
  const saved = await post("/api/mavlink/rtk/profiles", { id: "base-1", name: "Base", host: "caster.example.net", port: 2101, mountpoint: "MNT1", username: "u1", password: secret });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.profile.password, "[REDACTED]");
  const list = await get("/api/mavlink/rtk/profiles");
  const exported = await get("/api/mavlink/rtk/profiles/export");
  for (const r of [saved, list, exported]) assert.equal(r.text.includes(secret), false);
  assert.equal(list.json.profiles.find((p: any) => p.id === "base-1").host, "caster.example.net");

  // Updating keeps the creation time.
  const before = list.json.profiles.find((p: any) => p.id === "base-1").createdAt;
  await post("/api/mavlink/rtk/profiles", { id: "base-1", name: "Base 2", host: "caster.example.net", mountpoint: "MNT1", password: secret });
  const after = (await get("/api/mavlink/rtk/profiles")).json.profiles.find((p: any) => p.id === "base-1");
  assert.equal(after.name, "Base 2");
  assert.equal(after.createdAt, before);
});

test("RTK profiles: import skips incomplete entries; delete removes one", async () => {
  assert.equal((await post("/api/mavlink/rtk/profiles/import", { profiles: [] })).status, 400);
  const r = await post("/api/mavlink/rtk/profiles/import", {
    profiles: [
      { id: "imp-1", name: "A", host: "a.example.net", mountpoint: "M" },
      { id: "imp-2", name: "", host: "b.example.net", mountpoint: "M" },
      { name: "C", host: "c.example.net", mountpoint: "M" },
    ],
  });
  assert.equal(r.json.imported, 2);
  assert.equal(r.json.skipped, 1);
  const del = await h.call("DELETE", "/api/mavlink/rtk/profiles/imp-1", { role: "operator" });
  assert.equal(del.json.removed, 1);
  assert.equal((await get("/api/mavlink/rtk/profiles")).json.profiles.some((p: any) => p.id === "imp-1"), false);
});

test("RTK start: refused without the fields, a configured client, or safe arguments", async () => {
  const n = calls.length;
  assert.equal((await post("/api/mavlink/rtk/start", { host: "h", mountpoint: "m" })).status, 400);
  delete process.env.MOUSE_NTRIP_CLIENT_CMD;
  const unconfigured = await post("/api/mavlink/rtk/start", { host: "h", mountpoint: "m", connectionString: "ttyACM0" });
  assert.equal(unconfigured.status, 409);
  assert.match(unconfigured.json.error, /not configured/);
  process.env.MOUSE_NTRIP_CLIENT_CMD = "ntrip-client -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn}";
  try {
    for (const body of [
      { host: "h;reboot", mountpoint: "m", connectionString: "ttyACM0" },
      { host: "h", mountpoint: "m/../x", connectionString: "ttyACM0" },
      { host: "h", mountpoint: "m", connectionString: "ttyACM0 -x" },
      { host: "h", mountpoint: "m", connectionString: "ttyACM0", password: "a b" },
    ]) {
      const r = await post("/api/mavlink/rtk/start", body);
      assert.equal(r.status, 409, JSON.stringify(body));
      assert.match(r.json.error, /Invalid/);
    }
  } finally {
    delete process.env.MOUSE_NTRIP_CLIENT_CMD;
  }
  assert.equal(calls.length, n);
});

test("RTK start, reconnect from a profile, stop: the password stays out of state and responses", async () => {
  const secret = `pw-${randomBytes(8).toString("hex")}`;
  process.env.MOUSE_NTRIP_CLIENT_CMD = "ntrip-client -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn}";
  try {
    onBridge(() => ({ hang: true }));
    const n = calls.length;
    const r = await post("/api/mavlink/rtk/start", { host: "caster.example.net", port: 2101, mountpoint: "MNT1", username: "u1", password: secret, connectionString: "ttyACM0:115200" });
    assert.equal(r.status, 200);
    assert.equal(r.json.state.running, true);
    const [c] = spawnsOf("ntrip-client", n);
    assert.ok(c.args.includes(`ntrip://u1:${secret}@caster.example.net:2101/MNT1`), "the client itself gets the credential");
    assert.equal((await post("/api/mavlink/rtk/start", { host: "h", mountpoint: "m", connectionString: "c" })).status, 409);
    const status = await get("/api/mavlink/rtk/status");
    assert.equal(status.json.state.running, true);

    assert.equal((await post("/api/mavlink/rtk/reconnect", { connectionString: "ttyACM0" })).status, 400);
    assert.equal((await post("/api/mavlink/rtk/reconnect", { connectionString: "ttyACM0", profileId: "missing" })).status, 404);
    await post("/api/mavlink/rtk/profiles", { id: "rc-1", name: "RC", host: "caster2.example.net", port: 2102, mountpoint: "MNT2", username: "u2", password: secret });
    const m = calls.length;
    const rc = await post("/api/mavlink/rtk/reconnect", { connectionString: "ttyACM0", profileId: "rc-1" });
    assert.equal(rc.status, 200);
    assert.equal(rc.json.state.host, "caster2.example.net");
    assert.equal(spawnsOf("ntrip-client", m).length, 1);

    const stop = await post("/api/mavlink/rtk/stop", {});
    assert.equal(stop.json.state.running, false);
    for (const resp of [r, status, rc, stop]) assert.equal(resp.text.includes(secret), false);
  } finally {
    delete process.env.MOUSE_NTRIP_CLIENT_CMD;
  }
});

// ---------- GPS inject ----------

test("GPS inject: validation, profile lookup, start, second start refused, stop", async () => {
  const secret = `pw-${randomBytes(8).toString("hex")}`;
  const n = calls.length;
  assert.equal((await post("/api/mavlink/gps-inject/start", { host: "h", mountpoint: "m" })).status, 400);
  assert.equal((await post("/api/mavlink/gps-inject/start", { connectionString: "c", profileId: "missing" })).status, 404);
  assert.equal((await post("/api/mavlink/gps-inject/start", { connectionString: "c" })).status, 400);
  delete process.env.MOUSE_GPS_INJECT_CMD;
  assert.equal((await post("/api/mavlink/gps-inject/start", { connectionString: "c", host: "h", mountpoint: "m", username: "u" })).status, 503);
  const bad = await post("/api/mavlink/gps-inject/start", { connectionString: "c", host: "h|x", mountpoint: "m" });
  assert.ok(bad.status >= 400);
  assert.equal(calls.length, n);

  process.env.MOUSE_GPS_INJECT_CMD = "gps-inject -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn}";
  try {
    await post("/api/mavlink/rtk/profiles", { id: "gi-1", name: "GI", host: "caster3.example.net", port: 2103, mountpoint: "MNT3", username: "u3", password: secret });
    onBridge(() => ({ hang: true }));
    const r = await post("/api/mavlink/gps-inject/start", { connectionString: "ttyACM1", profileId: "gi-1" });
    assert.equal(r.status, 200);
    assert.equal(r.json.state.running, true);
    assert.equal(r.json.state.profileId, "gi-1");
    assert.equal(spawnsOf("gps-inject", n).length, 1);
    assert.equal((await post("/api/mavlink/gps-inject/start", { connectionString: "ttyACM1", profileId: "gi-1" })).status, 409);
    const status = await get("/api/mavlink/gps-inject/status");
    const stop = await post("/api/mavlink/gps-inject/stop", {});
    assert.equal(stop.json.state.running, false);
    for (const resp of [r, status, stop]) assert.equal(resp.text.includes(secret), false);
  } finally {
    delete process.env.MOUSE_GPS_INJECT_CMD;
  }
});

test("NTRIP-ANON: an anonymous caster (no username or password) can be used; a password without a username cannot", async () => {
  process.env.MOUSE_NTRIP_CLIENT_CMD = "ntrip-client -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn}";
  try {
    onBridge(() => ({ hang: true }));
    const half = await post("/api/mavlink/rtk/start", { host: "caster.example.net", mountpoint: "MNT1", password: "x", connectionString: "ttyACM0" });
    assert.equal(half.status, 409);
    assert.match(half.json.error, /password needs a username/);
    const n = calls.length;
    const r = await post("/api/mavlink/rtk/start", { host: "caster.example.net", port: 2101, mountpoint: "MNT1", connectionString: "ttyACM0" });
    assert.equal(r.status, 200, r.text);
    const [c] = spawnsOf("ntrip-client", n);
    assert.ok(c.args.includes("ntrip://:@caster.example.net:2101/MNT1"), c.args.join(" "));
    await post("/api/mavlink/rtk/stop", {});
  } finally {
    delete process.env.MOUSE_NTRIP_CLIENT_CMD;
  }
});

test("NTRIP-ANON: GPS inject reports a disallowed value as 400, not 500", async () => {
  process.env.MOUSE_GPS_INJECT_CMD = "str2str -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn}";
  try {
    const n = calls.length;
    for (const body of [
      { connectionString: "c", host: "h|x", mountpoint: "m" },
      { connectionString: "c", host: "h", mountpoint: "m", username: "a b" },
      { connectionString: "c", host: "h", mountpoint: "m", password: "only-a-password" },
    ]) {
      const r = await post("/api/mavlink/gps-inject/start", body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(calls.length, n, "nothing started");
  } finally {
    delete process.env.MOUSE_GPS_INJECT_CMD;
  }
});
