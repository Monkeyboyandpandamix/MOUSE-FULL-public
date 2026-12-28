/**
 * Firmware catalog / flash / bootloader recovery and onboard servo control,
 * over HTTP through createApp() with a fake bridge (support/routeHarness.ts).
 *
 * Safety: flashing and recovery need system_settings, refuse a second run
 * while one is going, keep the uploaded file inside DATA_DIR/firmware whatever
 * name the client sends, and report the bridge's refusal (e.g. "armed") as a
 * failure. The catalog accepts only allowlisted HTTPS URLs, and install checks
 * the URL again (a hand-edited catalog cannot make the server fetch from an
 * internal address). Servo control refuses off-board and bad angles.
 *
 * Nothing here reaches the network or a vehicle.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { useRouteHarness, onBridge, calls, argOf, CONN, type SpawnCall } from "./support/routeHarness";

const h = useRouteHarness();

async function waitForFirmware(pred: (s: any) => boolean, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const s = (await h.call("GET", "/api/firmware/status", { role: "admin" })).json.state;
    if (pred(s)) return s;
    if (Date.now() > end) throw new Error(`firmware state never matched: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const firmwareCalls = (from: number) => calls.slice(from).filter((c) => c.script === "mavlink_firmware.py");
const b64 = Buffer.from("not really firmware").toString("base64");

test("firmware routes need a session and system_settings", async () => {
  assert.equal((await h.call("GET", "/api/firmware/status")).status, 401);
  for (const [m, p] of [["GET", "/api/firmware/catalog"], ["POST", "/api/firmware/flash"], ["POST", "/api/firmware/recover-bootloader"], ["DELETE", "/api/firmware/catalog/x"]]) {
    const r = await h.call(m, p, { role: "viewer", body: m === "POST" ? {} : undefined });
    assert.equal(r.status, 403, `${m} ${p}`);
  }
});

test("catalog: only allowlisted https URLs are stored; entries can be replaced and removed", async () => {
  const missing = await h.call("POST", "/api/firmware/catalog", { role: "admin", body: { name: "x", version: "1" } });
  assert.equal(missing.status, 400);
  for (const fileUrl of [
    "http://firmware.ardupilot.org/Copter/a.apj",
    "https://evil.example.com/a.apj",
    "https://127.0.0.1/a.apj",
    "https://user:pw@firmware.ardupilot.org/a.apj",
    "not a url",
  ]) {
    const r = await h.call("POST", "/api/firmware/catalog", { role: "admin", body: { id: "bad", name: "x", version: "1", fileUrl } });
    assert.equal(r.status, 400, fileUrl);
    assert.match(r.json.error, /fileUrl rejected/);
  }
  assert.equal((await h.call("GET", "/api/firmware/catalog", { role: "admin" })).json.entries.some((e: any) => e.id === "bad"), false);

  const url = "https://firmware.ardupilot.org/Copter/stable/CubeOrange/arducopter.apj";
  const add = await h.call("POST", "/api/firmware/catalog", { role: "operator", body: { id: "cube", name: "Copter Cube", version: "4.5.1", fileUrl: url } });
  assert.equal(add.status, 200);
  assert.equal(add.json.entry.vehicle, "copter");
  const replace = await h.call("POST", "/api/firmware/catalog", { role: "admin", body: { id: "cube", name: "Copter Cube", version: "4.5.2", fileUrl: url, notes: "n" } });
  assert.equal(replace.json.entry.version, "4.5.2");
  const list = (await h.call("GET", "/api/firmware/catalog", { role: "admin" })).json.entries.filter((e: any) => e.id === "cube");
  assert.equal(list.length, 1, "same id replaces, not appends");
  assert.equal(list[0].version, "4.5.2");

  const del = await h.call("DELETE", "/api/firmware/catalog/cube", { role: "admin" });
  assert.deepEqual(del.json, { success: true, removed: 1 });
  assert.equal((await h.call("DELETE", "/api/firmware/catalog/cube", { role: "admin" })).json.removed, 0);
});

test("catalog install: validates input, 404s an unknown entry, and re-checks a tampered URL without fetching it", async () => {
  assert.equal((await h.call("POST", "/api/firmware/catalog/install", { role: "admin", body: { id: "x" } })).status, 400);
  assert.equal((await h.call("POST", "/api/firmware/catalog/install", { role: "admin", body: { id: "nope", connectionString: CONN } })).status, 404);
  // Someone edits the catalog file by hand to point at an internal address.
  const file = path.join(h.dataDir, "firmware_catalog.json");
  const current = existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : [];
  writeFileSync(file, JSON.stringify([...current, { id: "tampered", name: "t", version: "1", fileUrl: "http://169.254.169.254/latest/meta-data" }]));
  const r = await h.call("POST", "/api/firmware/catalog/install", { role: "admin", body: { id: "tampered", connectionString: CONN } });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /Firmware download refused/);
});

test("flash: refuses bad input before writing or spawning anything", async () => {
  const n = calls.length;
  for (const body of [
    { filename: "a.apj", fileContentBase64: b64 },
    { connectionString: CONN, fileContentBase64: b64 },
    { connectionString: CONN, filename: "a.apj" },
    { connectionString: CONN, filename: "a.exe", fileContentBase64: b64 },
    { connectionString: CONN, filename: "a.apj.sh", fileContentBase64: b64 },
  ]) {
    const r = await h.call("POST", "/api/firmware/flash", { role: "admin", body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(firmwareCalls(n).length, 0);
  assert.equal(existsSync(path.join(h.dataDir, "firmware")), false);
});

test("flash: the file stays in DATA_DIR/firmware, a second run is refused while busy, and success is recorded", async () => {
  let seen: SpawnCall | undefined;
  let contentWhenRun = "";
  onBridge((c) => {
    if (c.script !== "mavlink_firmware.py") return undefined;
    seen = c;
    contentWhenRun = readFileSync(String(argOf(c, "--file")), "utf-8");
    // Long enough that the busy checks below run while it is still "flashing",
    // even on a heavily loaded machine.
    return { stdout: { success: true, message: "Flashed OK" }, delayMs: 2000 };
  });
  const n = calls.length;
  const r = await h.call("POST", "/api/firmware/flash", {
    role: "admin",
    body: { connectionString: CONN, filename: "../../../etc/evil name.apj", fileContentBase64: b64 },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { success: true, started: true });
  // No made-up percentage while the uploader runs (S14).
  const running = (await h.call("GET", "/api/firmware/status", { role: "admin" })).json.state;
  assert.equal(running.busy, true);
  assert.equal(running.progress, 0);
  assert.match(running.message, /reports no progress/);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal((await h.call("GET", "/api/firmware/status", { role: "admin" })).json.state.progress, 0, "progress does not count up on a timer");
  const busy = await h.call("POST", "/api/firmware/flash", { role: "admin", body: { connectionString: CONN, filename: "b.apj", fileContentBase64: b64 } });
  assert.equal(busy.status, 409);
  const busyRecover = await h.call("POST", "/api/firmware/recover-bootloader", { role: "admin", body: { connectionString: CONN } });
  assert.equal(busyRecover.status, 409);
  assert.equal(firmwareCalls(n).length, 1, "only the first request reached the bridge");

  const s = await waitForFirmware((st) => !st.busy);
  assert.equal(s.status, "completed");
  assert.equal(s.progress, 100);
  assert.equal(s.message, "Flashed OK");

  assert.ok(seen);
  assert.equal(seen!.args[1], "flash");
  assert.equal(argOf(seen!, "--connection"), CONN);
  const file = String(argOf(seen!, "--file"));
  assert.equal(path.dirname(file), path.join(h.dataDir, "firmware"));
  assert.ok(!path.basename(file).includes("/") && !path.basename(file).includes(" "));
  assert.match(path.basename(file), /^\d+-evil_name\.apj$/);
  assert.equal(contentWhenRun, "not really firmware");
  // The copy is removed once the flash is over, so copies do not pile up.
  for (let i = 0; i < 50 && existsSync(file); i++) await new Promise((res) => setTimeout(res, 20));
  assert.equal(existsSync(file), false);
});

test("flash: the bridge's refusal (armed vehicle) and a crash are recorded as failures", async () => {
  onBridge((c) => (c.script === "mavlink_firmware.py" ? { stdout: { success: false, error: "Vehicle is armed: disarm it before flashing firmware" }, code: 1 } : undefined));
  assert.equal((await h.call("POST", "/api/firmware/flash", { role: "admin", body: { connectionString: CONN, filename: "a.px4", fileContentBase64: b64 } })).status, 200);
  let s = await waitForFirmware((st) => !st.busy);
  assert.equal(s.status, "failed");
  assert.equal(s.progress, 0);
  assert.match(s.message, /armed/);

  onBridge((c) => (c.script === "mavlink_firmware.py" ? { stdout: "Traceback (most recent call last)", stderr: "boom", code: 1 } : undefined));
  assert.equal((await h.call("POST", "/api/firmware/flash", { role: "admin", body: { connectionString: CONN, filename: "a.apj", fileContentBase64: b64 } })).status, 200);
  s = await waitForFirmware((st) => !st.busy);
  assert.equal(s.status, "failed");
  assert.equal(s.message, "boom");
});

test("bootloader recovery: input check, success and failure are recorded", async () => {
  assert.equal((await h.call("POST", "/api/firmware/recover-bootloader", { role: "admin", body: {} })).status, 400);

  let seen: SpawnCall | undefined;
  onBridge((c) => {
    if (c.script !== "mavlink_firmware.py") return undefined;
    seen = c;
    return { stdout: { success: true } };
  });
  assert.equal((await h.call("POST", "/api/firmware/recover-bootloader", { role: "admin", body: { connectionString: CONN } })).status, 200);
  let s = await waitForFirmware((st) => !st.busy);
  assert.equal(s.status, "completed");
  assert.equal(s.message, "Bootloader recovery completed");
  assert.equal(seen!.args[1], "recover");
  assert.equal(argOf(seen!, "--connection"), CONN);

  onBridge((c) => (c.script === "mavlink_firmware.py" ? { stdout: { success: false, error: "Vehicle is armed: disarm it before bootloader recovery" }, code: 1 } : undefined));
  assert.equal((await h.call("POST", "/api/firmware/recover-bootloader", { role: "admin", body: { connectionString: CONN } })).status, 200);
  s = await waitForFirmware((st) => !st.busy);
  assert.equal(s.status, "failed");
  assert.match(s.message, /armed/);

  onBridge((c) => (c.script === "mavlink_firmware.py" ? { stdout: "garbage", stderr: "no port", code: 2 } : undefined));
  assert.equal((await h.call("POST", "/api/firmware/recover-bootloader", { role: "admin", body: { connectionString: CONN } })).status, 200);
  s = await waitForFirmware((st) => !st.busy);
  assert.equal(s.status, "failed");
  assert.equal(s.message, "no port");
});

// ---- Servo (onboard GPIO) ----

async function onboard<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.DEVICE_ROLE;
  process.env.DEVICE_ROLE = "ONBOARD";
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.DEVICE_ROLE;
    else process.env.DEVICE_ROLE = saved;
  }
}

const servoCalls = (from: number) => calls.slice(from).filter((c) => c.script === "servo_control.py");

test("servo: viewers are refused, bad actions/angles are 400, and off-board nothing runs", async () => {
  assert.equal((await h.call("POST", "/api/servo/control", { role: "viewer", body: { action: "open" } })).status, 403);
  const n = calls.length;
  assert.equal((await h.call("POST", "/api/servo/control", { role: "operator", body: { action: "explode" } })).status, 400);
  assert.equal((await h.call("POST", "/api/servo/control", { role: "operator", body: {} })).status, 400);
  if (!existsSync("/sys/firmware/devicetree/base/model") && process.env.DEVICE_ROLE !== "ONBOARD") {
    const off = await h.call("POST", "/api/servo/control", { role: "operator", body: { action: "open" } });
    assert.equal(off.status, 503);
    const st = await h.call("GET", "/api/servo/status", { role: "operator" });
    assert.equal(st.json.available, false);
  }
  assert.equal(servoCalls(n).length, 0);
});

test("servo on the onboard computer: argv, script failure, non-JSON output and a missing interpreter", async () => {
  await onboard(async () => {
    const st = await h.call("GET", "/api/servo/status", { role: "operator" });
    assert.equal(st.json.available, true);
    assert.equal(st.json.platform, "raspberry_pi");

    // A bad angle is refused before the script, on board too.
    let n = calls.length;
    assert.equal((await h.call("POST", "/api/servo/control", { role: "operator", body: { action: "angle", angle: "90; rm -rf /" } })).status, 400);
    assert.equal(servoCalls(n).length, 0);

    onBridge((c) => (c.script === "servo_control.py" ? { stdout: { success: true, angle: 90 } } : undefined));
    n = calls.length;
    const ok = await h.call("POST", "/api/servo/control", { role: "operator", body: { action: "angle", angle: 90 } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { success: true, angle: 90 });
    const [c] = servoCalls(n);
    assert.deepEqual(c.args.slice(1), ["angle", "--json", "--value", "90"]);

    onBridge((c) => (c.script === "servo_control.py" ? { stdout: "gripper opened\n" } : undefined));
    const text = await h.call("POST", "/api/servo/control", { role: "operator", body: { action: "open" } });
    assert.deepEqual(text.json, { success: true, message: "gripper opened" });

    onBridge((c) => (c.script === "servo_control.py" ? { stderr: "GPIO busy", code: 1 } : undefined));
    const fail = await h.call("POST", "/api/servo/control", { role: "operator", body: { action: "close" } });
    assert.equal(fail.status, 500);
    assert.equal(fail.json.details, "GPIO busy");
    assert.equal(fail.json.code, 1);

    onBridge((c) => (c.script === "servo_control.py" ? { spawnError: "ENOENT" } : undefined));
    const noPy = await h.call("POST", "/api/servo/control", { role: "operator", body: { action: "close" } });
    assert.equal(noPy.status, 500);
    assert.equal(noPy.json.error, "Servo control bridge failed to start");
  });
});
