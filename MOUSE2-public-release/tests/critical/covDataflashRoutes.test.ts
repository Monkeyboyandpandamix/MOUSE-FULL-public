/**
 * DataFlash log routes (server/routes/mavlinkMission.ts): list and download
 * through the vehicle adapter (a FakeVehicleAdapter), the downloaded-file
 * route, and analyze / replay through the dataflash bridge (the harness's
 * fake spawner). Covers the path guard on analyze and replay (RI-SEC2: only
 * .bin/.log/.tlog files inside the allowed roots, no hidden paths, no
 * traversal) and that file names cannot leave the dataflash folder.
 *
 * MOUSE_FILE_ROOTS is set to the test's own folder, so the home directory is
 * not an allowed root here. Passwords are random per run.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useRouteHarness, onBridge, calls, CONN } from "./support/routeHarness";

const outside = mkdtempSync(path.join(tmpdir(), "mouse-df-outside-"));
const h = useRouteHarness({ MOUSE_FILE_ROOTS: path.join(tmpdir(), "mouse-df-no-such-root") });
const q = encodeURIComponent(CONN);

let hal: typeof import("../../server/hal");
let fake: import("../../server/hal").FakeVehicleAdapter;

before(async () => {
  hal = await import("../../server/hal");
  fake = new hal.FakeVehicleAdapter({ connection: CONN, validator: async () => ({ ok: true, data: { valid: true } }) as any });
});

beforeEach(() => {
  hal.setVehicleAdapter(fake);
  fake.reachable = true;
});

test("log list and download need access_flight_recorder: a viewer is refused", async () => {
  assert.equal((await h.call("GET", `/api/mavlink/dataflash/list?connectionString=${q}`, { role: "viewer" })).status, 403);
  assert.equal((await h.call("POST", "/api/mavlink/dataflash/download", { role: "viewer", body: { connectionString: CONN, logId: 1 } })).status, 403);
  assert.equal((await h.call("POST", "/api/mavlink/dataflash/analyze", { role: "viewer", body: { filePath: "x.bin" } })).status, 403);
});

test("log list: connection required; the vehicle's answer or its failure is passed on", async () => {
  assert.equal((await h.call("GET", "/api/mavlink/dataflash/list", { role: "operator" })).status, 400);
  const ok = await h.call("GET", `/api/mavlink/dataflash/list?connectionString=${q}`, { role: "operator" });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.logs, []);
  fake.reachable = false;
  const down = await h.call("GET", `/api/mavlink/dataflash/list?connectionString=${q}`, { role: "operator" });
  assert.equal(down.status, 500);
  assert.match(down.json.error, /No heartbeat/);
});

test("log download: connection and numeric log id required; a missing log is an error", async () => {
  assert.equal((await h.call("POST", "/api/mavlink/dataflash/download", { role: "operator", body: { logId: 1 } })).status, 400);
  const noId = await h.call("POST", "/api/mavlink/dataflash/download", { role: "operator", body: { connectionString: CONN, logId: "abc" } });
  assert.equal(noId.status, 400);
  assert.match(noId.json.error, /logId/);
  const missing = await h.call("POST", "/api/mavlink/dataflash/download", { role: "operator", body: { connectionString: CONN, logId: 7 } });
  assert.equal(missing.status, 500);
  assert.match(missing.json.error, /Log 7 not found/);
});

test("a downloaded log is served by name only from the dataflash folder", async () => {
  const dir = path.join(h.dataDir, "dataflash");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "log-3.bin"), Buffer.from([1, 2, 3, 4]));
  writeFileSync(path.join(h.dataDir, "secret.bin"), "not a log");
  const r = await fetch(`${h.base}/api/mavlink/dataflash/file/log-3.bin`, { headers: { "x-session-token": h.tokens.operator } });
  assert.equal(r.status, 200);
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [1, 2, 3, 4]);
  const missing = await h.call("GET", "/api/mavlink/dataflash/file/nope.bin", { role: "operator" });
  assert.equal(missing.status, 404);
  const climb = await h.call("GET", `/api/mavlink/dataflash/file/${encodeURIComponent("../secret.bin")}`, { role: "operator" });
  assert.equal(climb.status, 404, "only the base name is used");
});

test("analyze and replay refuse paths outside the allowed roots, hidden paths and other file types before running the bridge", async () => {
  const dir = path.join(h.dataDir, "logs");
  mkdirSync(path.join(dir, ".hidden"), { recursive: true });
  writeFileSync(path.join(dir, "notes.txt"), "x");
  writeFileSync(path.join(dir, ".hidden", "a.bin"), "x");
  writeFileSync(path.join(outside, "elsewhere.bin"), "x");
  const from = calls.length;
  for (const route of ["analyze", "replay"]) {
    for (const [filePath, why] of [
      ["", /required/],
      [path.join(dir, "missing.bin"), /does not exist/],
      [path.join(outside, "elsewhere.bin"), /outside the allowed/],
      [path.join(dir, ".hidden", "a.bin"), /hidden/],
      [path.join(dir, "notes.txt"), /file type/],
      [`${dir}/../../${path.basename(outside)}/elsewhere.bin`, /outside the allowed|does not exist/],
    ] as const) {
      const r = await h.call("POST", `/api/mavlink/dataflash/${route}`, { role: "operator", body: { filePath } });
      assert.equal(r.status, 400, `${route} ${filePath}: ${r.text}`);
      assert.match(r.json.error, why);
    }
  }
  assert.equal(calls.slice(from).filter((c) => c.script === "mavlink_dataflash.py").length, 0, "the bridge never ran");
});

test("analyze passes the checked file to the bridge and returns its result or its error", async () => {
  const file = path.join(h.dataDir, "logs", "flight.bin");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  onBridge((c) => (c.script === "mavlink_dataflash.py" ? { stdout: { success: true, analysis: { file: "flight.bin", messages: 12 } } } : undefined));
  const from = calls.length;
  const ok = await h.call("POST", "/api/mavlink/dataflash/analyze", { role: "operator", body: { filePath: file } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.analysis.messages, 12);
  const spawned = calls.slice(from).find((c) => c.script === "mavlink_dataflash.py")!;
  assert.deepEqual(spawned.args.slice(1), ["analyze", "--file", realpathSync(file)]);

  onBridge(() => ({ stdout: { success: false, error: "corrupt log" } }));
  const bad = await h.call("POST", "/api/mavlink/dataflash/analyze", { role: "operator", body: { filePath: file } });
  assert.equal(bad.status, 500);
  assert.equal(bad.json.error, "corrupt log");
  onBridge(() => ({ stdout: "not json", stderr: "Traceback" }));
  const garbage = await h.call("POST", "/api/mavlink/dataflash/analyze", { role: "operator", body: { filePath: file } });
  assert.equal(garbage.status, 500);
  assert.equal(garbage.json.error, "Traceback");
});

test("replay turns the GPS track into keyframes and a GeoJSON line, dropping points without a position", async () => {
  const file = path.join(h.dataDir, "logs", "replay.tlog");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  onBridge(() => ({
    stdout: {
      success: true,
      analysis: {
        file: "replay.tlog",
        durationSecApprox: 42,
        gpsTrack: [
          { lat: 29.7, lng: -95.4, alt: 10, t: 0 },
          { lat: "bad", lng: -95.4 },
          { lat: 29.71, lng: -95.39, alt: "n/a", t: 5 },
        ],
      },
    },
  }));
  const r = await h.call("POST", "/api/mavlink/dataflash/replay", { role: "operator", body: { filePath: file } });
  assert.equal(r.status, 200, r.text);
  const { keyframes, geojson, summary } = r.json.replay;
  assert.equal(keyframes.length, 2);
  assert.equal(keyframes[1].alt, null);
  assert.deepEqual(geojson.features[0].geometry.coordinates, [[-95.4, 29.7, 10], [-95.39, 29.71, 0]]);
  assert.deepEqual(summary, { file: "replay.tlog", pointCount: 2, durationSecApprox: 42 });

  onBridge(() => ({ stdout: { success: false, error: "no GPS" } }));
  const fail = await h.call("POST", "/api/mavlink/dataflash/replay", { role: "operator", body: { filePath: file } });
  assert.equal(fail.status, 500);
  assert.equal(fail.json.error, "no GPS");
  onBridge(() => ({ stdout: "garbage", stderr: "" }));
  const garbage = await h.call("POST", "/api/mavlink/dataflash/replay", { role: "operator", body: { filePath: file } });
  assert.equal(garbage.status, 500);
  assert.equal(garbage.json.error, "Invalid replay response");
});
