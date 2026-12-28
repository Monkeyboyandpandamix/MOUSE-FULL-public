/**
 * Plugin routes over HTTP through createApp() with a fake spawner
 * (support/routeHarness.ts): listing, enable/disable, running a manifest tool,
 * and the SDK helpers (template, validate, package).
 *
 * Safety: plugins need system_settings; ids are a strict pattern (no path
 * traversal); a disabled plugin cannot run; a tool runs only an allowlisted
 * interpreter on a script inside its own plugin directory, with no shell, no
 * interpreter options and no runtime args unless the manifest allows them. A
 * manifest that breaks those rules is a 400, not a 500, and nothing is spawned.
 *
 * The server reads plugins from <cwd>/plugins, so this file runs from a temp
 * directory whose server/, scripts/, shared/ and client/ link to the real ones
 * and whose plugins/ is private to the test: the repository is never written.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useRouteHarness, onBridge, calls, type SpawnCall } from "./support/routeHarness";

const repo = process.cwd();
const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "mouse-plugins-cwd-")));
for (const name of ["server", "scripts", "shared", "client", "tsconfig.json", "package.json"]) {
  symlinkSync(path.join(repo, name), path.join(cwd, name));
}
const PLUGINS = path.join(cwd, "plugins");
mkdirSync(PLUGINS);
process.chdir(cwd);
after(() => {
  process.chdir(repo);
  rmSync(cwd, { recursive: true, force: true });
});

function plugin(id: string, manifest: unknown, scripts: string[] = []) {
  const dir = path.join(PLUGINS, id);
  mkdirSync(path.join(dir, "tools"), { recursive: true });
  writeFileSync(path.join(dir, "plugin.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const s of scripts) writeFileSync(path.join(dir, s), "#!/bin/sh\necho hi\n");
  return dir;
}

plugin("diag", {
  name: "Diag",
  version: "1.2.3",
  tools: [
    { id: "health", exec: "bash", args: ["tools/health.sh"] },
    { id: "echo", exec: "bash", args: ["tools/health.sh"], allowUserArgs: true },
    { id: "legacy", command: "rm -rf /" },
    { id: "curl", exec: "curl", args: ["https://example.com"] },
    { id: "inline", exec: "bash", args: ["-c", "id"] },
    { id: "outside", exec: "bash", args: ["../../../etc/passwd"] },
    { id: "absent", exec: "bash", args: ["tools/missing.sh"] },
    { id: "binary", exec: "./tools/../../other/run" },
    { id: "noexec" },
  ],
}, ["tools/health.sh"]);
plugin("broken", "{ not json");
mkdirSync(path.join(PLUGINS, "no-manifest"));
writeFileSync(path.join(PLUGINS, "stray-file.txt"), "x");

const h = useRouteHarness();
const pluginCalls = (from: number) => calls.slice(from).filter((c) => c.command !== "/usr/bin/python3" && !c.script.endsWith(".py"));

test("plugins need system_settings", async () => {
  assert.equal((await h.call("GET", "/api/plugins")).status, 401);
  for (const [m, p] of [["GET", "/api/plugins"], ["POST", "/api/plugins/diag/enable"], ["POST", "/api/plugins/diag/run-tool"], ["POST", "/api/plugins/sdk/create-template"]]) {
    assert.equal((await h.call(m, p, { role: "viewer", body: m === "POST" ? {} : undefined })).status, 403, `${m} ${p}`);
  }
});

test("listing shows valid plugins, marks a broken manifest disabled, and skips non-plugins", async () => {
  const r = await h.call("GET", "/api/plugins", { role: "operator" });
  assert.equal(r.status, 200);
  const byId = Object.fromEntries(r.json.plugins.map((p: any) => [p.id, p]));
  assert.deepEqual(Object.keys(byId).sort(), ["broken", "diag"]);
  assert.equal(byId.diag.version, "1.2.3");
  assert.equal(byId.diag.enabled, true);
  assert.equal(byId.diag.tools.length, 9);
  assert.equal(byId.broken.enabled, false);
  assert.equal(byId.broken.description, "Invalid plugin manifest");
});

test("enable/disable is stored per plugin, and a disabled plugin cannot run a tool", async () => {
  assert.equal((await h.call("POST", "/api/plugins/..%2F..%2Fetc/enable", { role: "admin", body: {} })).status, 400);
  const off = await h.call("POST", "/api/plugins/diag/enable", { role: "admin", body: { enabled: false } });
  assert.deepEqual(off.json, { success: true, id: "diag", enabled: false });
  assert.equal(JSON.parse(readFileSync(path.join(h.dataDir, "plugin_state.json"), "utf-8")).diag.enabled, false);
  const listed = (await h.call("GET", "/api/plugins", { role: "admin" })).json.plugins.find((p: any) => p.id === "diag");
  assert.equal(listed.enabled, false);

  const n = calls.length;
  const run = await h.call("POST", "/api/plugins/diag/run-tool", { role: "admin", body: { toolId: "health" } });
  assert.equal(run.status, 403);
  assert.equal(pluginCalls(n).length, 0);

  assert.equal((await h.call("POST", "/api/plugins/diag/enable", { role: "admin", body: {} })).json.enabled, true);
});

test("run-tool: an allowlisted interpreter runs a script inside the plugin, without a shell", async () => {
  let seen: SpawnCall | undefined;
  onBridge((c) => {
    if (c.command !== "bash") return undefined;
    seen = c;
    return { stdout: "healthy\n", stderr: "warn\n" };
  });
  const r = await h.call("POST", "/api/plugins/diag/run-tool", { role: "operator", body: { toolId: "health" } });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.equal(r.json.stdout, "healthy\n");
  assert.equal(r.json.stderr, "warn\n");
  assert.deepEqual(seen!.args, [path.join(path.resolve(PLUGINS), "diag", "tools", "health.sh")]);

  const withArgs = await h.call("POST", "/api/plugins/diag/run-tool", { role: "operator", body: { toolId: "echo", args: ["--flag", "x; rm -rf /"] } });
  assert.equal(withArgs.status, 200);
  assert.deepEqual(seen!.args.slice(1), ["--flag", "x; rm -rf /"], "user args reach the script as plain argv");

  onBridge((c) => (c.command === "bash" ? { stderr: "bad", code: 3 } : undefined));
  const failed = await h.call("POST", "/api/plugins/diag/run-tool", { role: "operator", body: { toolId: "health" } });
  assert.equal(failed.json.success, false);
  assert.equal(failed.json.code, 3);
});

test("run-tool: a tool that never exits is stopped at the deadline; output is capped (PROD-PROC)", async () => {
  const saved = process.env.MOUSE_PLUGIN_TOOL_TIMEOUT_MS;
  process.env.MOUSE_PLUGIN_TOOL_TIMEOUT_MS = "1000";
  try {
    onBridge((c) => (c.command === "bash" ? { stdout: "x".repeat(50_000), hang: true } : undefined));
    const started = Date.now();
    const r = await h.call("POST", "/api/plugins/diag/run-tool", { role: "operator", body: { toolId: "health" } });
    assert.ok(Date.now() - started < 10_000, "the request ends");
    assert.equal(r.status, 200);
    assert.equal(r.json.success, false);
    assert.match(r.json.error, /did not finish within 1 s and was stopped/);
    assert.equal(r.json.stdout.length, 12_000);
  } finally {
    if (saved === undefined) delete process.env.MOUSE_PLUGIN_TOOL_TIMEOUT_MS;
    else process.env.MOUSE_PLUGIN_TOOL_TIMEOUT_MS = saved;
  }
});

test("run-tool: unknown plugin or tool is 404", async () => {
  assert.equal((await h.call("POST", "/api/plugins/ghost/run-tool", { role: "admin", body: { toolId: "x" } })).status, 404);
  assert.equal((await h.call("POST", "/api/plugins/diag/run-tool", { role: "admin", body: { toolId: "nope" } })).status, 404);
  assert.equal((await h.call("POST", "/api/plugins/diag/run-tool", { role: "admin", body: { toolId: "noexec" } })).status, 404);
});

test("run-tool: every unsafe manifest or request is a 400 and nothing is spawned", async () => {
  const n = calls.length;
  const cases: Array<[string, unknown, RegExp]> = [
    ["legacy", undefined, /Legacy shell command/],
    ["curl", undefined, /not allowlisted/],
    ["inline", undefined, /Interpreter options are not allowed/],
    ["outside", undefined, /escapes plugin directory/i],
    ["absent", undefined, /Script not found/],
    ["binary", undefined, /escapes plugin directory/i],
    ["health", ["x"], /does not allow runtime args/],
    ["echo", "not-an-array", /args must be an array/],
    ["echo", [""], /empty values/],
  ];
  for (const [toolId, args, msg] of cases) {
    const r = await h.call("POST", "/api/plugins/diag/run-tool", { role: "admin", body: { toolId, args } });
    assert.equal(r.status, 400, `${toolId}: ${r.text}`);
    assert.match(r.json.error, msg, toolId);
  }
  assert.equal(pluginCalls(n).length, 0);
});

test("SDK: create-template scaffolds a plugin once, validate reports problems, package archives it", async () => {
  assert.equal((await h.call("POST", "/api/plugins/sdk/create-template", { role: "admin", body: { id: "../escape" } })).status, 400);
  const made = await h.call("POST", "/api/plugins/sdk/create-template", { role: "admin", body: { id: "Starter", name: "Starter Kit" } });
  assert.equal(made.status, 200);
  assert.equal(made.json.id, "starter");
  const manifest = JSON.parse(readFileSync(path.join(PLUGINS, "starter", "plugin.json"), "utf-8"));
  assert.equal(manifest.name, "Starter Kit");
  assert.equal(manifest.tools[0].allowUserArgs, false);
  assert.ok(existsSync(path.join(PLUGINS, "starter", "tools", "hello.sh")));
  assert.equal((await h.call("POST", "/api/plugins/sdk/create-template", { role: "admin", body: { id: "starter" } })).status, 409);

  const ok = await h.call("POST", "/api/plugins/sdk/validate", { role: "admin", body: { id: "starter" } });
  assert.deepEqual([ok.json.success, ok.json.errors, ok.json.toolCount], [true, [], 1]);
  plugin("bad-manifest", { tools: [{ name: "no id" }] });
  const bad = await h.call("POST", "/api/plugins/sdk/validate", { role: "admin", body: { id: "bad-manifest" } });
  assert.equal(bad.json.success, false);
  assert.deepEqual(bad.json.errors.sort(), ["name is required", "tool <unknown> missing exec", "tool id missing", "version is required"].sort());
  plugin("empty", { name: "e", version: "1" });
  assert.deepEqual((await h.call("POST", "/api/plugins/sdk/validate", { role: "admin", body: { id: "empty" } })).json.warnings, ["no tools defined"]);
  assert.equal((await h.call("POST", "/api/plugins/sdk/validate", { role: "admin", body: { id: "ghost" } })).status, 404);
  assert.equal((await h.call("POST", "/api/plugins/sdk/validate", { role: "admin", body: { id: "a/b" } })).status, 400);

  // Package: tar runs without a shell, from the plugins directory, into DATA_DIR/plugins.
  let tar: SpawnCall | undefined;
  onBridge((c) => {
    if (c.command !== "tar") return undefined;
    tar = c;
    writeFileSync(c.args[1], "archive");
    return { code: 0 };
  });
  const pkg = await h.call("POST", "/api/plugins/sdk/package", { role: "admin", body: { id: "starter" } });
  assert.equal(pkg.status, 200);
  assert.equal(path.dirname(pkg.json.archivePath), path.join(h.dataDir, "plugins"));
  assert.deepEqual(tar!.args.slice(2), ["-C", path.resolve(PLUGINS), "starter"]);
  onBridge((c) => (c.command === "tar" ? { stderr: "tar: failed", code: 2 } : undefined));
  const failed = await h.call("POST", "/api/plugins/sdk/package", { role: "admin", body: { id: "starter" } });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.error, "tar: failed");
  assert.equal((await h.call("POST", "/api/plugins/sdk/package", { role: "admin", body: { id: "ghost" } })).status, 404);
  assert.equal((await h.call("POST", "/api/plugins/sdk/package", { role: "admin", body: { id: "" } })).status, 400);
});
