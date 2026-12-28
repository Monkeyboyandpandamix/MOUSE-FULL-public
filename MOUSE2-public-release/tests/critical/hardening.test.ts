import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildArgv, splitTemplate } from "../../server/commandTemplate";
import { buildBacktraceMission } from "../../server/services/backtrace";
import {
  accountLockRemainingMs,
  recordLoginFailure,
  recordLoginSuccess,
  ACCOUNT_MAX_FAILURES,
  ACCOUNT_LOCK_MS,
  ACCOUNT_FAILURE_WINDOW_MS,
  __resetLoginLimitsForTests,
  clearAccountLock,
} from "../../server/rateLimit";
import { buildPluginToolSpawnSpec } from "../../server/pluginToolRunner";

// ---------- RI-SEC3: command templates without a shell ----------

test("RI-SEC3: substituted values stay inside one argv word", () => {
  const t = "str2str -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn}";
  const { file, args } = buildArgv(t, {
    user: "u",
    pass: "p w;rm -rf ~ $(id) `id` *",
    host: "caster.example",
    port: "2101",
    mount: "M",
    conn: "ttyACM0:115200",
  });
  assert.equal(file, "str2str");
  assert.deepEqual(args, ["-in", "ntrip://u:p w;rm -rf ~ $(id) `id` *@caster.example:2101/M", "-out", "serial://ttyACM0:115200"]);
});

test("RI-SEC3: templates are split with quotes but never expanded", () => {
  assert.deepEqual(splitTemplate(`python3 /opt/sik_at.py --port {port} --cmd '{cmd}'`), ["python3", "/opt/sik_at.py", "--port", "{port}", "--cmd", "{cmd}"]);
  assert.deepEqual(splitTemplate(`a "b c" d\\ e $HOME ~`), ["a", "b c", "d e", "$HOME", "~"]);
  assert.deepEqual(buildArgv("tool --cmd '{cmd}'", { cmd: "AT&W" }).args, ["--cmd", "AT&W"]);
});

test("RI-SEC3: shell operators in a template, placeholder executables and control chars are refused", () => {
  for (const bad of ["a | b", "a; b", "a && b", "a > f", "a `x`", "a $(x)", "'unterminated"]) {
    assert.throws(() => splitTemplate(bad), undefined, bad);
  }
  assert.throws(() => buildArgv("{cmd} x", { cmd: "/bin/sh" }), /executable/);
  assert.throws(() => buildArgv("tool {cmd}", { cmd: "a\nb" }), /control/);
  assert.throws(() => buildArgv("   ", {}), /empty/);
});

// ---------- RI-S8: backtrace ----------

test("RI-S8: backtrace keeps only positioned nav items, reversed, takeoff/land flattened", () => {
  const fc = [
    { action: "takeoff", lat: 1, lng: 1, altitude: 20 },
    { action: "flythrough", lat: 1.1, lng: 1.1, altitude: 30 },
    { action: "do_set_servo", lat: 0, lng: 0, altitude: 0, actionParams: { servo: 9, pwm: 1900 } },
    { action: "do_jump", lat: 0, lng: 0, altitude: 0 },
    { action: "hover", lat: 1.2, lng: 1.2, altitude: 30, actionParams: { seconds: 5 } },
    { action: "condition_yaw", lat: 0, lng: 0, altitude: 0 },
    { action: "custom_command", lat: 5, lng: 5, altitude: 5 },
    { action: "land", lat: 1.3, lng: 1.3, altitude: 0 },
    { action: "rtl", lat: 0, lng: 0, altitude: 0 },
  ];
  const out = buildBacktraceMission(fc);
  assert.deepEqual(out.map((w) => [w.action, w.lat]), [["flythrough", 1.3], ["hover", 1.2], ["flythrough", 1.1], ["flythrough", 1]]);
  assert.deepEqual(out[1].actionParams, { seconds: 5 });
  assert.equal(out[0].current, 1);
  assert.deepEqual(out.map((w) => w.order), [1, 2, 3, 4]);
  assert.deepEqual(buildBacktraceMission(undefined as any), []);
});

// ---------- RI-R3: per-account lockout ----------

test("RI-R3: account locks after repeated failures regardless of IP, and unlocks later", () => {
  __resetLoginLimitsForTests();
  const t0 = 1_000_000;
  for (let i = 0; i < ACCOUNT_MAX_FAILURES - 1; i++) recordLoginFailure("Admin", t0 + i);
  assert.equal(accountLockRemainingMs("admin", t0 + 100), 0);
  recordLoginFailure("ADMIN ", t0 + 200);
  assert.equal(accountLockRemainingMs("admin", t0 + 200), ACCOUNT_LOCK_MS);
  assert.equal(accountLockRemainingMs("admin", t0 + 200 + ACCOUNT_LOCK_MS), 0);
  assert.equal(accountLockRemainingMs("operator", t0 + 200), 0, "other accounts unaffected");
});

test("RI-R3: old failures expire and success clears the counter", () => {
  __resetLoginLimitsForTests();
  for (let i = 0; i < ACCOUNT_MAX_FAILURES - 1; i++) recordLoginFailure("op", 0);
  recordLoginFailure("op", ACCOUNT_FAILURE_WINDOW_MS + 1);
  assert.equal(accountLockRemainingMs("op", ACCOUNT_FAILURE_WINDOW_MS + 1), 0);
  for (let i = 0; i < ACCOUNT_MAX_FAILURES - 1; i++) recordLoginFailure("v", 5);
  recordLoginSuccess("v");
  recordLoginFailure("v", 6);
  assert.equal(accountLockRemainingMs("v", 6), 0);
  __resetLoginLimitsForTests();
});

// ---------- RI-SEC8: plugin interpreter args ----------

function pluginFixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mouse-plugin-"));
  const pluginsDir = path.join(temp, "plugins");
  fs.mkdirSync(path.join(pluginsDir, "p", "tools"), { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, "p", "tools", "run.py"), "print(1)\n");
  return pluginsDir;
}

test("RI-SEC8: interpreters must run a plugin-local script; user args go after it", () => {
  const pluginsDir = pluginFixture();
  const spec = buildPluginToolSpawnSpec({
    pluginsDir,
    pluginId: "p",
    tool: { exec: "python3", args: ["tools/run.py"], allowUserArgs: true },
    userArgs: ["-c", "import os"],
  });
  assert.equal(spec.args[0], path.join(pluginsDir, "p", "tools", "run.py"));
  assert.deepEqual(spec.args.slice(1), ["-c", "import os"], "user args are the script's argv, not the interpreter's");

  const mk = (tool: any, userArgs: string[] = []) => () => buildPluginToolSpawnSpec({ pluginsDir, pluginId: "p", tool, userArgs });
  assert.throws(mk({ exec: "python3", args: [], allowUserArgs: true }, ["-c", "x"]), /must name a script/);
  assert.throws(mk({ exec: "python3", args: ["-c", "import os"] }), /Interpreter options/);
  assert.throws(mk({ exec: "node", args: ["-e", "1"] }), /Interpreter options/);
  assert.throws(mk({ exec: "python3", args: ["run.py"] }), /not found/);
  assert.throws(mk({ exec: "bash", args: ["../../etc/x.sh"] }), /escapes/);
});

test("RI-R3b: an admin can clear a lockout", () => {
  __resetLoginLimitsForTests();
  for (let i = 0; i < ACCOUNT_MAX_FAILURES; i++) recordLoginFailure("pilot", 10);
  assert.ok(accountLockRemainingMs("pilot", 11) > 0);
  assert.equal(clearAccountLock("Pilot"), true);
  assert.equal(accountLockRemainingMs("pilot", 11), 0);
  assert.equal(clearAccountLock("pilot"), false);
});
