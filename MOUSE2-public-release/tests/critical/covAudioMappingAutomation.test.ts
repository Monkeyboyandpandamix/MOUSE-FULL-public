/**
 * Audio, 3D mapping and automation routes with the SQLite store (USE_DB=1),
 * over HTTP through createApp() with a fake spawner (support/routeHarness.ts),
 * plus the DB services behind them (AudioSessionService, Mapping3DService,
 * AutomationService).
 *
 * Safety: audio writes need broadcast_audio and live chunks are size/type
 * checked and only forwarded while a live session is on; TTS runs through the
 * (fake) spawner with the text as an argument, never a shell; automation runs
 * map a script to one vehicle command, need that command's permission, and
 * record the outcome; a legacy GPS-loss recipe is replaced and disabled.
 *
 * Server modules are imported inside the tests (after the harness has set
 * DATA_DIR), never at the top of this file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { useRouteHarness, onBridge, calls, bridgeCalls, argOf, CONN, type SpawnCall } from "./support/routeHarness";
import { ROLE_PERMISSIONS, type PermissionId } from "../../shared/permissions";

const h = useRouteHarness({ USE_DB: "1" });

let port = 6100;
const freshConn = () => `tcp:127.0.0.1:${port++}`;

// ---- Audio ----

test("audio needs a session and broadcast_audio, for reads and writes", async () => {
  assert.equal((await h.call("GET", "/api/audio/status")).status, 401);
  const st = await h.call("GET", "/api/audio/status", { role: "operator" });
  assert.equal(st.status, 200);
  assert.equal(st.json.platform, os.platform());
  for (const p of ["/api/audio/status", "/api/audio/session", "/api/audio/output/devices", "/api/audio/live/status", "/api/audio/drone-mic"]) {
    assert.equal((await h.call("GET", p, { role: "viewer" })).status, 403, p);
  }
  for (const p of ["/api/audio/session/join", "/api/audio/output/select", "/api/audio/buzzer", "/api/audio/tts", "/api/audio/live/start", "/api/audio/stream", "/api/audio/drone-mic"]) {
    assert.equal((await h.call("POST", p, { role: "viewer", body: {} })).status, 403, p);
  }
});

test("audio bridge sessions: input checked, each user sees their own, admin sees all, leave removes it", async () => {
  assert.equal((await h.call("POST", "/api/audio/session/join", { role: "operator", body: {} })).status, 400);
  assert.equal((await h.call("POST", "/api/audio/session/join", { role: "operator", body: { droneId: "d1", mode: "shout" } })).status, 400);
  const op = await h.call("POST", "/api/audio/session/join", { role: "operator", body: { droneId: "d1", mode: "listen" } });
  assert.equal(op.status, 200);
  assert.equal(op.json.session.mode, "listen");
  assert.equal(op.json.session.active, true);
  const again = await h.call("POST", "/api/audio/session/join", { role: "operator", body: { droneId: "d1" } });
  assert.equal(again.json.session.connectedAt, op.json.session.connectedAt, "rejoining keeps the first connect time");
  assert.equal(again.json.session.mode, "duplex");
  await h.call("POST", "/api/audio/session/join", { role: "admin", body: { droneId: "d2", mode: "talk" } });

  const mine = (await h.call("GET", "/api/audio/session", { role: "operator" })).json.sessions;
  assert.deepEqual(mine.map((s: any) => s.droneId), ["d1"]);
  const all = (await h.call("GET", "/api/audio/session", { role: "admin" })).json.sessions;
  assert.deepEqual(all.map((s: any) => s.droneId).sort(), ["d1", "d2"]);

  assert.equal((await h.call("POST", "/api/audio/session/leave", { role: "operator", body: {} })).status, 400);
  assert.equal((await h.call("POST", "/api/audio/session/leave", { role: "operator", body: { droneId: "d1" } })).status, 200);
  assert.equal((await h.call("POST", "/api/audio/session/leave", { role: "operator", body: { droneId: "never-joined" } })).status, 200);
  assert.deepEqual((await h.call("GET", "/api/audio/session", { role: "operator" })).json.sessions, []);
  assert.equal((await h.call("GET", "/api/audio/session", { role: "admin" })).json.sessions.length, 1);
});

test("audio output: device list comes from the platform tool (fake), select validates and clamps volume", async () => {
  onBridge((c) => {
    if (c.command === "system_profiler") return { stdout: "Audio:\n\n    Devices:\n\n        MacBook Speakers:\n\n          Default Output Device: Yes\n" };
    if (c.command === "aplay") return { stdout: "**** List of PLAYBACK Hardware Devices ****\ncard 0: PCH [HDA Intel PCH], device 0: ALC3246 Analog\n" };
    if (c.command === "powershell") return { stdout: "Realtek Audio\r\n" };
    return undefined;
  });
  const dev = await h.call("GET", "/api/audio/output/devices", { role: "operator" });
  assert.equal(dev.status, 200);
  const expected: Record<string, string> = { darwin: "MacBook Speakers", linux: "card 0: PCH [HDA Intel PCH] / device 0: ALC3246 Analog", win32: "Realtek Audio" };
  if (expected[os.platform()]) assert.ok(dev.json.devices.includes(expected[os.platform()]), JSON.stringify(dev.json.devices));

  onBridge(() => ({ code: 1 }));
  const fallback = await h.call("GET", "/api/audio/output/devices", { role: "operator" });
  assert.deepEqual(fallback.json.devices, ["System Default Audio", "USB Audio (fallback)"]);

  assert.equal((await h.call("POST", "/api/audio/output/select", { role: "operator", body: { deviceType: "hdmi" } })).status, 400);
  const sel = await h.call("POST", "/api/audio/output/select", { role: "operator", body: { deviceType: "usb", deviceId: " usb-1 ", volume: 150.4 } });
  assert.equal(sel.json.state.deviceType, "usb");
  assert.equal(sel.json.state.deviceId, "usb-1");
  assert.equal(sel.json.state.volume, 100);
  assert.equal((await h.call("POST", "/api/audio/output/select", { role: "operator", body: { deviceType: "gpio", volume: -3 } })).json.state.volume, 0);

  const buzz = await h.call("POST", "/api/audio/buzzer", { role: "operator", body: { tone: "warning" } });
  assert.equal(buzz.json.state.lastBuzzerTone, "warning");
});

test("TTS: text is required and capped; the engine gets the text as one argument, and a failed engine is reported as simulated", async () => {
  assert.equal((await h.call("POST", "/api/audio/tts", { role: "operator", body: { text: "   " } })).status, 400);
  assert.equal((await h.call("POST", "/api/audio/tts", { role: "operator", body: { text: "x".repeat(501) } })).status, 400);

  const spoken: SpawnCall[] = [];
  onBridge((c) => {
    if (["say", "espeak", "spd-say", "powershell"].includes(c.command)) {
      spoken.push(c);
      return { code: 0 };
    }
    return undefined;
  });
  const text = "Battery low; $(reboot) `id` landing now";
  const r = await h.call("POST", "/api/audio/tts", { role: "operator", body: { text, rate: 1.5, voiceType: "female", preview: true } });
  assert.equal(r.status, 200);
  assert.equal(r.json.preview, true);
  if (["darwin", "linux", "win32"].includes(os.platform())) {
    assert.equal(r.json.playedLocally, true);
    assert.equal(spoken.length, 1);
    // No shell anywhere: the text is not an executable part of the command line.
    assert.notEqual(spoken[0].command, "sh");
    assert.notEqual(spoken[0].command, "bash");
    if (os.platform() !== "win32") assert.equal(spoken[0].args.at(-2), "--", "text comes after --, so it cannot be read as an option");
  }

  onBridge(() => ({ code: 1 }));
  const sim = await h.call("POST", "/api/audio/tts", { role: "operator", body: { text: "hello" } });
  assert.equal(sim.json.playedLocally, false);
  assert.equal(sim.json.engine, "simulated");
  assert.ok(sim.json.state.lastTtsAt);
});

test("live audio: chunks are refused unless live, valid, small enough and an audio type", async () => {
  const chunk = Buffer.alloc(64, 7).toString("base64");
  await h.call("POST", "/api/audio/live/stop", { role: "operator", body: {} });
  const notLive = await h.call("POST", "/api/audio/stream", { role: "operator", body: { chunk } });
  assert.equal(notLive.status, 409);

  const start = await h.call("POST", "/api/audio/live/start", { role: "operator", body: { source: "mic-2", deviceType: "buzzer" } });
  assert.equal(start.json.live.active, true);
  assert.equal(start.json.live.source, "mic-2");
  assert.equal((await h.call("GET", "/api/audio/status", { role: "operator" })).json.state.deviceType, "buzzer");
  assert.equal((await h.call("GET", "/api/audio/live/status", { role: "operator" })).json.live.active, true);

  assert.equal((await h.call("POST", "/api/audio/stream", { role: "operator", body: { chunk: "short" } })).status, 400);
  assert.equal((await h.call("POST", "/api/audio/stream", { role: "operator", body: { chunk, mimeType: "text/html" } })).status, 415);
  assert.equal((await h.call("POST", "/api/audio/stream", { role: "operator", body: { chunk: "A".repeat(400_000) } })).status, 413);
  const ok = await h.call("POST", "/api/audio/stream", { role: "operator", body: { chunk, mimeType: "audio/ogg; codecs=opus", droneId: "d1" } });
  assert.deepEqual(ok.json, { success: true, forwarded: Math.floor((chunk.length * 3) / 4) });

  const stop = await h.call("POST", "/api/audio/live/stop", { role: "operator", body: {} });
  assert.deepEqual([stop.json.live.active, stop.json.live.source, stop.json.live.startedAt], [false, "mic-2", null]);
  assert.equal((await h.call("POST", "/api/audio/stream", { role: "operator", body: { chunk } })).status, 409);
});

test("drone mic: disabling it also stops listening; volume is clamped; unspecified fields keep their value", async () => {
  const on = await h.call("POST", "/api/audio/drone-mic", { role: "operator", body: { enabled: true, listening: true, volume: 250 } });
  assert.deepEqual([on.json.droneMic.enabled, on.json.droneMic.listening, on.json.droneMic.volume], [true, true, 100]);
  const off = await h.call("POST", "/api/audio/drone-mic", { role: "operator", body: { enabled: false } });
  assert.deepEqual([off.json.droneMic.enabled, off.json.droneMic.listening, off.json.droneMic.volume], [false, false, 100]);
  assert.equal((await h.call("GET", "/api/audio/drone-mic", { role: "operator" })).json.droneMic.enabled, false);
});

test("AudioSessionService stores one row and merges partial updates", async () => {
  const { audioSessionService } = await import("../../server/services/index.js");
  const first = audioSessionService.saveState({ deviceType: "usb", volume: 33 });
  assert.equal(first.deviceType, "usb");
  assert.equal(first.live.active, false);
  const second = audioSessionService.saveState({ live: { active: true, source: "mic", startedAt: "2026-01-01T00:00:00Z" }, lastBuzzerTone: "beep" });
  assert.equal(second.deviceType, "usb", "earlier fields are kept");
  assert.equal(second.volume, 33);
  const read = audioSessionService.getState()!;
  assert.deepEqual(read.live, { active: true, source: "mic", startedAt: "2026-01-01T00:00:00Z" });
  assert.equal(read.lastBuzzerTone, "beep");
  const { getDb } = await import("../../server/db/client.js");
  assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM audio_sessions").get() as any).n, 1);
});

// ---- 3D mapping (DB-backed models) ----

test("3D mapping with the DB: frames build a session, reconstruct writes JSON+PLY under DATA_DIR and the DB serves them", async () => {
  // Reads need view_map; writes (reset, frames, reconstruct) need system_settings.
  assert.equal((await h.call("POST", "/api/mapping/3d/reset", { role: "viewer" })).status, 403);
  assert.equal((await h.call("POST", "/api/mapping/3d/reset", { role: "operator" })).status, 200);
  const early = await h.call("POST", "/api/mapping/3d/reconstruct", { role: "operator" });
  assert.equal(early.status, 400);
  assert.equal((await h.call("GET", "/api/mapping/3d/model/latest", { role: "viewer" })).status, 404);

  for (let i = 0; i < 12; i++) {
    const r = await h.call("POST", "/api/mapping/3d/frame", {
      role: "operator",
      body: { frameWidth: 640, frameHeight: 480, odometry: { dx: 1, dy: 0.5, confidence: 0.9 }, detections: [{ x: (i * 50) % 640, y: (i * 40) % 480, width: 20, height: 20 }] },
    });
    assert.equal(r.status, 200);
  }
  const { mapping3DService } = await import("../../server/services/index.js");
  const saved = mapping3DService.getSession();
  assert.ok(saved, "every 5th frame is stored");
  assert.equal(saved!.framesCaptured, 10);
  assert.equal(saved!.trajectory.length, 10);

  const rec = await h.call("POST", "/api/mapping/3d/reconstruct", { role: "operator" });
  assert.equal(rec.status, 200);
  assert.equal(rec.json.frameCount, 12);
  for (const p of [rec.json.modelPath, rec.json.plyPath]) {
    assert.equal(path.dirname(p), path.join(h.dataDir, "3d-maps"));
    assert.ok(existsSync(p));
  }
  const ply = readFileSync(rec.json.plyPath, "utf-8").split("\n");
  assert.equal(ply[0], "ply");
  assert.equal(ply[2], "element vertex 12");

  const latest = await h.call("GET", "/api/mapping/3d/model/latest", { role: "viewer" });
  assert.equal(latest.status, 200);
  assert.equal(latest.json.frameCount, 12);
  assert.equal(latest.json.metadata.externalServices, false);

  const models = await h.call("GET", "/api/mapping/3d/models?limit=500", { role: "viewer" });
  assert.equal(models.json.models.length, 1);
  const id = models.json.models[0].id;
  const plyRes = await h.call("GET", `/api/mapping/3d/model/${id}/ply`, { role: "viewer" });
  assert.equal(plyRes.status, 200);
  assert.ok(plyRes.text.startsWith("ply\n"));
  assert.equal((await h.call("GET", "/api/mapping/3d/model/nope/ply", { role: "viewer" })).status, 404);
  assert.equal((await h.call("GET", "/api/mapping/3d/model/..%2F..%2Fauth_users/ply", { role: "viewer" })).status, 404, "ids are DB keys, not paths");

  // Reset clears the stored session too.
  await h.call("POST", "/api/mapping/3d/reset", { role: "operator" });
  assert.equal(mapping3DService.getSession()!.framesCaptured, 0);
  assert.equal((await h.call("GET", "/api/mapping/3d/status", { role: "viewer" })).json.status.framesCaptured, 0);
});

test("Mapping3DService tolerates corrupt stored JSON and missing model files", async () => {
  const { mapping3DService } = await import("../../server/services/index.js");
  const { getDb } = await import("../../server/db/client.js");
  getDb().prepare("UPDATE mapping_3d_sessions SET trajectory = ?, coverageBins = ? WHERE id = 'default'").run("{bad", "[bad");
  const s = mapping3DService.getSession()!;
  assert.deepEqual([s.trajectory, s.coverageBins], [[], []]);
  getDb()
    .prepare("INSERT INTO mapping_3d_models (id, jsonPath, plyPath, framesCaptured, coveragePercent, confidence, estimatedDistance, generatedAt, createdAt) VALUES (?, ?, ?, 0, 0, 0, 0, ?, ?)")
    .run("gone", path.join(h.dataDir, "3d-maps", "gone.json"), path.join(h.dataDir, "3d-maps", "gone.ply"), "2000-01-01", "2000-01-01");
  assert.equal(mapping3DService.getModelJson("gone"), null);
  assert.equal(mapping3DService.getModelPly("gone"), null);
  assert.equal(mapping3DService.getModelJson("absent"), null);
});

// ---- Automation (DB runs) ----

async function withoutOperatorPermission(perm: PermissionId, fn: () => Promise<void>) {
  const saved = [...ROLE_PERMISSIONS.operator];
  ROLE_PERMISSIONS.operator.splice(0, ROLE_PERMISSIONS.operator.length, ...saved.filter((p) => p !== perm));
  try {
    await fn();
  } finally {
    ROLE_PERMISSIONS.operator.splice(0, ROLE_PERMISSIONS.operator.length, ...saved);
  }
}

const ACCEPTED = { stdout: { success: true, ack: 0, ackName: "ACCEPTED" } };

test("automation: a user's first read seeds the three default recipes; the GPS-loss one sets the EKF source", async () => {
  const r = await h.call("GET", "/api/automation/scripts", { role: "operator" });
  const names = r.json.scripts.map((s: any) => s.name).sort();
  assert.deepEqual(names, ["Auto-RTL on Low Battery", "GPS Denied Navigation", "Photo at Waypoint"]);
  const gps = r.json.scripts.find((s: any) => s.name === "GPS Denied Navigation");
  assert.match(gps.code, /ekfSourceSet\(2\)/);
  // A second read does not seed again.
  assert.equal((await h.call("GET", "/api/automation/scripts", { role: "operator" })).json.scripts.length, 3);
});

test("automation: a stored legacy GPS-loss recipe is rewritten and disabled on read", async () => {
  const { getDb } = await import("../../server/db/client.js");
  const { GPS_DENIED_RECIPE_CODE } = await import("../../server/services/AutomationService.js");
  const scripts = (await h.call("GET", "/api/automation/scripts", { role: "admin" })).json.scripts;
  const target = scripts.find((s: any) => s.name === "GPS Denied Navigation");
  getDb().prepare("UPDATE automation_recipes SET code = ?, enabled = 1 WHERE id = ?").run("await drone.setMode('LOITER'); enable_visual_nav();", target.id);
  const after = (await h.call("GET", "/api/automation/scripts", { role: "admin" })).json.scripts.find((s: any) => s.id === target.id);
  assert.equal(after.code, GPS_DENIED_RECIPE_CODE);
  assert.equal(after.enabled, false, "nobody gets a new automatic action without opting in");
});

test("automation execute (DB): maps a script to one command, records the run, and updates the recipe's last run", async () => {
  const code = "await drone.ekfSourceSet(2);";
  const created = await h.call("POST", "/api/automation/scripts", { role: "operator", body: { name: "Lost GPS", trigger: "MANUAL", code, enabled: true } });
  const id = created.json.script.id;
  assert.equal(created.json.script.trigger, "manual");

  assert.equal((await h.call("POST", "/api/automation/scripts/execute", { role: "operator", body: { scriptName: "x" } })).status, 400);
  assert.equal((await h.call("POST", "/api/automation/scripts/execute", { role: "operator", body: { scriptId: id } })).status, 400);

  const seen: SpawnCall[] = [];
  onBridge((c) => {
    if (!/^mavlink_.*\.py$/.test(c.script)) return undefined;
    seen.push(c);
    return ACCEPTED;
  });
  const conn = freshConn();
  const ok = await h.call("POST", "/api/automation/scripts/execute", { role: "operator", body: { scriptId: id, scriptName: "Lost GPS", code, connectionString: conn } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.success, true, ok.text);
  assert.equal(ok.json.run.status, "completed");
  assert.equal(ok.json.run.result.commandType, "ekf_source_set");
  assert.equal(ok.json.command.status, "acked");
  assert.equal(seen.length, 1, "one command on the link");
  assert.equal(argOf(seen[0], "--connection"), conn);

  const recipe = (await h.call("GET", "/api/automation/scripts", { role: "operator" })).json.scripts.find((s: any) => s.id === id);
  assert.ok(recipe.lastRun, "recipe records its last successful run");

  onBridge((c) => (/^mavlink_.*\.py$/.test(c.script) ? { stdout: { success: false, error: "MAV_RESULT_FAILED" }, code: 1 } : undefined));
  const refused = await h.call("POST", "/api/automation/scripts/execute", { role: "operator", body: { scriptId: id, scriptName: "Lost GPS", code, connectionString: conn } });
  assert.equal(refused.json.success, false);
  assert.equal(refused.json.run.status, "failed");
  assert.ok(refused.json.run.error);

  const runs = await h.call("GET", `/api/automation/runs?scriptId=${id}&limit=10`, { role: "operator" });
  assert.deepEqual(runs.json.runs.map((r: any) => r.status), ["failed", "completed"], "newest first, from the DB");
  const { automationService } = await import("../../server/services/index.js");
  assert.equal(automationService.getRun(ok.json.run.id)?.status, "completed");
});

// COV7-AUTO-RTL (fixed, owner go-ahead 2026-12-10): the recipe runner's "rtl" /
// "land" (battery_low, gps_lost, disconnect, landing triggers, returnToBase(),
// land()) used to reach executeUnifiedCommand untranslated and send nothing.
test("automation RTL/LAND recipes reach the vehicle as a mode change", async () => {
  onBridge(() => ACCEPTED);
  for (const [trigger, mode] of [["battery_low", "RTL"], ["gps_lost", "RTL"], ["disconnect", "RTL"], ["landing", "LAND"]]) {
    const n = calls.length;
    const r = await h.call("POST", "/api/automation/scripts/execute", { role: "admin", body: { scriptId: "s", scriptName: "t", trigger, connectionString: freshConn() } });
    assert.equal(r.json.run.status, "completed", `${trigger}: ${r.json.run.error}`);
    const sent = bridgeCalls(n).filter((c) => c.script === "mavlink_vehicle_control.py");
    assert.equal(sent.length, 1, trigger);
    assert.deepEqual([argOf(sent[0], "--action"), argOf(sent[0], "--mode")], ["set_mode", mode], trigger);
  }
});

test("automation: words inside comments are not commands", async () => {
  onBridge(() => ACCEPTED);
  const cases: Array<[string, string, string]> = [
    ["battery_low", "// do not arm here\n/* never land */", "rtl"],
    ["manual", "// arm\ndrone.land()", "land"],
  ];
  for (const [trigger, code, type] of cases) {
    const r = await h.call("POST", "/api/automation/scripts/execute", { role: "admin", body: { scriptId: "s", scriptName: "t", trigger, code, connectionString: freshConn() } });
    assert.equal(r.json.run.result?.commandType, type, code);
  }
});

test("automation execute: trigger mapping and order (EKF before RTL words, takeoff before land), and the command's permission is required", async () => {
  onBridge(() => ACCEPTED);
  const cases: Array<[string, string, string]> = [
    ["manual", "// GPS lost: land if this fails\nawait drone.ekfSourceSet(3);", "ekf_source_set"],
    ["manual", "takeoff(12); land();", "takeoff"],
    ["manual", "drone.disarm()", "disarm"],
    ["battery_low", "", "rtl"],
    ["gps_lost", "", "rtl"],
    ["disconnect", "", "rtl"],
    ["landing", "", "land"],
  ];
  for (const [trigger, code, type] of cases) {
    const r = await h.call("POST", "/api/automation/scripts/execute", { role: "admin", body: { scriptId: "s", scriptName: "t", trigger, code, connectionString: freshConn() } });
    assert.equal(r.json.run.result?.commandType, type, `${trigger} / ${code}`);
  }
  const takeoffTrigger = await h.call("POST", "/api/automation/scripts/execute", { role: "admin", body: { scriptId: "s", scriptName: "t", trigger: "takeoff", connectionString: freshConn() } });
  assert.equal(takeoffTrigger.json.run.result.commandType, "takeoff");

  // Without arm_disarm the operator's "arm" script is refused before any bridge runs.
  await withoutOperatorPermission("arm_disarm", async () => {
    const n = calls.length;
    const r = await h.call("POST", "/api/automation/scripts/execute", { role: "operator", body: { scriptId: "s", scriptName: "t", code: "drone.arm()", connectionString: freshConn() } });
    assert.equal(r.status, 403);
    assert.equal(r.json.run.status, "failed");
    assert.match(r.json.run.error, /arm_disarm/);
    assert.equal(bridgeCalls(n).length, 0);
  });
});

test("AutomationService: unknown run/recipe ids are undefined, and the run list is newest first", async () => {
  const { automationService } = await import("../../server/services/index.js");
  assert.equal(automationService.getRun("nope"), undefined);
  assert.equal(automationService.updateRun("nope", { status: "failed" }), undefined);
  const a = automationService.createRun({ scriptId: "svc", scriptName: "svc", trigger: "manual", reason: "r", status: "queued", error: null, result: null, commandId: null, requestedBy: { userId: "u", role: "admin", name: "u" } });
  const updated = automationService.updateRun(a.id, { status: "completed", result: { ok: 1 } });
  assert.equal(updated?.status, "completed");
  assert.deepEqual(automationService.getRun(a.id)?.result, { ok: 1 });
  assert.ok(automationService.getAllRuns().some((r: any) => r.id === a.id));
  void CONN;
});
