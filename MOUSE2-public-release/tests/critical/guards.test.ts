import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { safeSpawn, bridgeTimeoutFor, __setSpawnerForTests } from "../../server/bridge";
import { assertAllowedUrlShape, guardedFetch, isPrivateAddress } from "../../server/netGuard";
import { resolveAllowedPath } from "../../server/pathGuard";

// ---------- RI-R1: spawn wrapper ----------

test("RI-R1: spawning a missing interpreter does not crash and still emits close", async () => {
  const child = safeSpawn("/nonexistent/python3-for-test", ["x.py"]);
  child.stdin.write("{}"); // must not throw EPIPE either
  child.stdin.end();
  const code = await new Promise((r) => child.on("close", r));
  assert.notEqual(code, 0);
});

test("bridge timeouts apply only to known one-shot scripts", () => {
  assert.equal(bridgeTimeoutFor(["/srv/scripts/mavlink_mission.py", "upload"]), 120_000);
  assert.equal(bridgeTimeoutFor(["/srv/scripts/mavlink_vehicle_control.py"]), 60_000);
  assert.equal(bridgeTimeoutFor(["/srv/scripts/mavlink_firmware.py"]), null, "flashing must not be killed");
  assert.equal(bridgeTimeoutFor(["/srv/scripts/bme688_monitor.py"]), null);
  // PROD-PROC: log analysis and geotagging end; a log download streams and is not timed.
  assert.equal(bridgeTimeoutFor(["/srv/scripts/mavlink_dataflash.py", "analyze", "--file", "x.bin"]), 600_000);
  assert.equal(bridgeTimeoutFor(["/srv/scripts/mavlink_dataflash.py", "download"]), null);
  assert.equal(bridgeTimeoutFor(["/srv/scripts/mavlink_geotag.py", "--images-dir", "d"]), 900_000);
  assert.equal(bridgeTimeoutFor([]), null);
});

test("a hung bridge is SIGKILLed at its deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake: any = new EventEmitter();
  fake.exitCode = null;
  fake.signalCode = null;
  fake.stdin = new EventEmitter();
  const kills: string[] = [];
  fake.kill = (sig: string) => kills.push(sig);
  __setSpawnerForTests((() => fake) as any);
  try {
    safeSpawn("python3", ["/x/mavlink_rally.py", "upload"]);
    t.mock.timers.tick(59_999);
    assert.deepEqual(kills, []);
    t.mock.timers.tick(1);
    assert.deepEqual(kills, ["SIGKILL"]);
  } finally {
    __setSpawnerForTests(null);
  }
});

test("a bridge that closes in time is not killed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake: any = new EventEmitter();
  fake.exitCode = null;
  fake.signalCode = null;
  const kills: string[] = [];
  fake.kill = (sig: string) => kills.push(sig);
  __setSpawnerForTests((() => fake) as any);
  try {
    safeSpawn("python3", ["/x/mavlink_rally.py"]);
    fake.emit("close", 0);
    t.mock.timers.tick(120_000);
    assert.deepEqual(kills, []);
  } finally {
    __setSpawnerForTests(null);
  }
});

// ---------- RI-SEC1: SSRF ----------

const HOSTS = ["firmware.ardupilot.org", "github.com"];

test("URL shape: https + allowlisted host only", () => {
  assert.ok(assertAllowedUrlShape("https://firmware.ardupilot.org/Copter/stable/CubeOrangePlus/arducopter.apj", HOSTS));
  assert.ok(assertAllowedUrlShape("https://sub.github.com/x", HOSTS));
  for (const bad of [
    "http://firmware.ardupilot.org/x",
    "https://evil.example/x",
    "https://firmware.ardupilot.org.evil.example/x",
    "https://169.254.169.254/latest/meta-data",
    "https://user:pw@github.com/x",
    "file:///etc/passwd",
    "not a url",
  ]) {
    assert.throws(() => assertAllowedUrlShape(bad, HOSTS), undefined, bad);
  }
});

test("private / reserved addresses are recognised", () => {
  for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "not-ip"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "140.82.112.3", "2606:4700::1111"]) assert.equal(isPrivateAddress(ip), false, ip);
});

function resp(status: number, body = "", headers: Record<string, string> = {}) {
  return new Response(status >= 300 && status < 400 ? null : body, { status, headers });
}

test("guardedFetch: DNS rebinding to a private IP is refused", async () => {
  await assert.rejects(
    guardedFetch("https://github.com/x", { allowedHosts: HOSTS, maxBytes: 100, resolver: async () => ["10.1.2.3"], fetchImpl: async () => resp(200, "x") }),
    /non-public/,
  );
});

test("guardedFetch: redirect to a non-allowlisted host is refused", async () => {
  await assert.rejects(
    guardedFetch("https://github.com/x", {
      allowedHosts: HOSTS,
      maxBytes: 100,
      resolver: async () => ["140.82.112.3"],
      fetchImpl: async () => resp(302, "", { location: "https://internal.corp/secret" }),
    }),
    /not in the allowed list/,
  );
});

test("guardedFetch: size cap and success path", async () => {
  const opts = { allowedHosts: HOSTS, resolver: async () => ["140.82.112.3"] };
  await assert.rejects(guardedFetch("https://github.com/x", { ...opts, maxBytes: 3, fetchImpl: async () => resp(200, "toolong") }), /exceeds/);
  const buf = await guardedFetch("https://github.com/x", { ...opts, maxBytes: 100, fetchImpl: async () => resp(200, "apj") });
  assert.equal(buf.toString(), "apj");
});

// ---------- RI-SEC2: path traversal ----------

test("resolveAllowedPath confines to roots, resolves symlinks, refuses hidden paths", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mouse-root-")));
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "mouse-out-")));
  mkdirSync(path.join(root, "logs"));
  mkdirSync(path.join(root, ".ssh"));
  writeFileSync(path.join(root, "logs", "00000001.BIN"), "x");
  writeFileSync(path.join(root, ".ssh", "id.bin"), "x");
  writeFileSync(path.join(outside, "secret.bin"), "x");
  symlinkSync(path.join(outside, "secret.bin"), path.join(root, "logs", "link.bin"));
  const opts = { roots: [root], extensions: [".bin"] };

  assert.equal(resolveAllowedPath(path.join(root, "logs", "00000001.BIN"), opts), path.join(root, "logs", "00000001.BIN"));
  assert.throws(() => resolveAllowedPath(path.join(root, "logs", "..", "..", path.basename(outside), "secret.bin"), opts), /outside/);
  assert.throws(() => resolveAllowedPath(path.join(root, "logs", "link.bin"), opts), /outside/, "symlink escape");
  assert.throws(() => resolveAllowedPath(path.join(root, ".ssh", "id.bin"), opts), /hidden/);
  assert.throws(() => resolveAllowedPath("/etc/passwd", opts));
  assert.throws(() => resolveAllowedPath(path.join(root, "logs"), opts), /file type/);
  assert.equal(resolveAllowedPath(path.join(root, "logs"), { roots: [root] }), path.join(root, "logs"));
  assert.throws(() => resolveAllowedPath("", opts), /required/);
  assert.throws(() => resolveAllowedPath("a\0b", opts), /invalid/);
});
