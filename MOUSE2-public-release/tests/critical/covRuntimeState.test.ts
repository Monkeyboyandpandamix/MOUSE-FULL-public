/**
 * Runtime state restored at start-up (server/routes/shared.ts loadRuntimeState
 * and persistRuntimeState): a mission that was flying when the server stopped
 * comes back as failed, never as still running, and NTRIP credentials in a
 * saved command line are redacted on load and on the next save.
 *
 * The state file is written into the harness's fresh DATA_DIR before the app
 * starts (the harness creates the directory synchronously; its before() hook
 * starts the app).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { useRouteHarness, CONN } from "./support/routeHarness";

const h = useRouteHarness();
const SECRET = `pw${randomBytes(8).toString("hex")}`;
const old = "2026-01-01T00:00:00.000Z";

writeFileSync(
  path.join(h.dataDir, "runtime_state.json"),
  JSON.stringify({
    version: 1,
    savedAt: old,
    missionRuns: [
      { id: "run-flying", missionId: "m1", status: "running", createdAt: old, updatedAt: old, connectionString: CONN, commandIds: [1, 2], waypointCount: "5", currentWaypointIndex: 2 },
      { id: "run-uploading", missionId: "m1", status: "uploading", error: "earlier error", connectionString: CONN },
      { id: "run-done", missionId: "m2", status: "completed", createdAt: old, updatedAt: old, completedAt: old, waypointCount: "x" },
      { id: "  " },
      null,
      "garbage",
    ],
    automationRuns: [
      { id: "auto-1", scriptId: "s1", scriptName: "Patrol", status: "completed", createdAt: old, updatedAt: old, requestedBy: { userId: "u1", role: "operator", name: "Op" } },
      { id: "auto-2" },
      { scriptId: "no-id" },
    ],
    rtkNtripState: { running: false, command: `str2str -in ntrip://rover:${SECRET}@caster.example:2101/MNT`, host: "caster.example", port: 2101, mountpoint: "MNT", message: "Stopped" },
    gpsInjectState: { running: false, command: `inject ntrip://rover:${SECRET}@caster.example:2101/MNT`, profileId: "p1", message: "Stopped" },
    firmwareState: { busy: false, progress: 100, status: "completed", message: "Flashed earlier", lastRunAt: old },
    calibrationState: { compass: { status: "completed", lastRunAt: old, ack: 0 } },
    audioState: { volume: 42, live: { active: false }, droneMic: { volume: 33 }, lastBuzzerTone: "chirp" },
    mappingState: { active: true, framesCaptured: 12, coveragePercent: 7, confidence: 0.5, trackX: 1, trackY: 2, distanceEstimate: 3.14, coverageBins: ["0:0", "0:1"], trajectory: [{ x: 1, y: 2, t: 3, conf: 0.9 }], lastFrameAt: old, lastModelPath: null, lastModelGeneratedAt: null },
  }),
);

test("a mission that was running when the server stopped is restored as failed", async () => {
  const flying = await h.call("GET", "/api/missions/runs/run-flying", { role: "operator" });
  assert.equal(flying.status, 200, flying.text);
  const run = flying.json.run ?? flying.json;
  assert.equal(run.status, "failed");
  assert.match(run.error, /interrupted by server restart/);
  assert.notEqual(run.updatedAt, old);
  assert.deepEqual(run.commandIds, ["1", "2"]);
  assert.equal(run.waypointCount, 5);

  const uploading = (await h.call("GET", "/api/missions/runs/run-uploading", { role: "operator" })).json;
  const u = uploading.run ?? uploading;
  assert.equal(u.status, "failed");
  assert.equal(u.error, "earlier error", "an earlier error is kept");

  const done = (await h.call("GET", "/api/missions/runs/run-done", { role: "operator" })).json;
  const d = done.run ?? done;
  assert.equal(d.status, "completed");
  assert.equal(d.waypointCount, null);
});

test("automation runs are restored with defaults for missing fields", async () => {
  const r = await h.call("GET", "/api/automation/runs", { role: "operator" });
  assert.equal(r.status, 200);
  const ids = r.json.runs.map((x: any) => x.id);
  assert.ok(ids.includes("auto-1"));
  assert.ok(ids.includes("auto-2"));
  assert.ok(!ids.includes(""));
  const a2 = r.json.runs.find((x: any) => x.id === "auto-2");
  assert.equal(a2.status, "failed");
  assert.equal(a2.trigger, "manual");
  assert.deepEqual(a2.requestedBy, { userId: "", role: "viewer", name: "User" });
  const filtered = await h.call("GET", "/api/automation/runs?scriptId=s1", { role: "operator" });
  assert.deepEqual(filtered.json.runs.map((x: any) => x.id), ["auto-1"]);
});

test("restored service, audio and mapping state is visible, NTRIP passwords are not", async () => {
  const sys = await h.call("GET", "/api/debug/system", { role: "operator" });
  assert.equal(sys.status, 200);
  assert.equal(sys.text.includes(SECRET), false, "NTRIP password redacted on load");
  assert.match(sys.json.runtime.services.rtkNtrip.command, /caster\.example/);
  assert.equal(sys.json.runtime.services.firmware.message, "Flashed earlier");
  assert.equal(sys.json.runtime.services.calibration.compass.status, "completed");
  assert.equal(sys.json.runtime.services.calibration.accel.status, "idle", "unsaved entries keep their defaults");

  const audio = await h.call("GET", "/api/audio/status", { role: "operator" });
  assert.equal(audio.json.state.volume, 42);
  assert.equal(audio.json.state.droneMic.volume, 33);
  assert.equal(audio.json.state.droneMic.enabled, false, "nested defaults survive a partial save");
  assert.equal(audio.json.state.live.source, "operator-mic");

  const map = await h.call("GET", "/api/mapping/3d/status", { role: "viewer" });
  assert.equal(map.json.status.framesCaptured, 12);
  assert.equal(map.json.status.distanceEstimate, 3.1);
  assert.equal(map.json.status.trajectoryPreview.length, 1);
});

test("the next save writes the redacted state back and keeps the failed mission", async () => {
  const r = await h.call("POST", "/api/audio/buzzer", { role: "operator", body: { tone: "beep" } });
  assert.equal(r.status, 200);
  const file = path.join(h.dataDir, "runtime_state.json");
  let saved: any = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((res) => setTimeout(res, 100));
    saved = JSON.parse(readFileSync(file, "utf-8"));
    if (saved.audioState?.lastBuzzerTone === "beep") break;
  }
  assert.equal(saved.audioState.lastBuzzerTone, "beep");
  assert.equal(JSON.stringify(saved).includes(SECRET), false);
  assert.equal(saved.missionRuns.find((x: any) => x.id === "run-flying").status, "failed");
  assert.deepEqual(saved.mappingState.coverageBins, ["0:0", "0:1"]);
  assert.ok(saved.automationRuns.some((x: any) => x.id === "auto-1"));
});
