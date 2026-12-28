/**
 * AI follow routes (server/routes/follow.ts) over HTTP through createApp(), with
 * the fake process spawner: permissions, argument validation, the simulator-only
 * interlock, the command lease and the start/select/stop plumbing to the
 * follow program's stdin. No follow program runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, calls, argOf, CONN } from "./support/routeHarness";

delete process.env.MOUSE_ENABLE_AI_FOLLOW;
delete process.env.MOUSE_FOLLOW_COMPANION_URL;
const h = useRouteHarness();
const post = (p: string, role: "admin" | "operator" | "viewer" | undefined, body: unknown) => h.call("POST", p, { role, body });
const followSpawns = (from: number) => calls.slice(from).filter((c) => c.script === "follow");

const SIM = {
  connectionString: CONN,
  camera: { source: "synthetic", gimbal: "none", pitchDeg: -35 },
  detector: { backend: "sim" },
  simTarget: { start_n: 25, speed_mps: 2 },
  leash: { maxDistanceM: 150, maxAltitudeM: 60 },
};

test("follow routes need a session and flight_control; status needs view_telemetry", async () => {
  const n = calls.length;
  for (const p of ["/api/follow/start", "/api/follow/stop", "/api/follow/select"]) {
    assert.equal((await post(p, undefined, SIM)).status, 401, p);
    assert.equal((await post(p, "viewer", SIM)).status, 403, p);
  }
  assert.equal((await h.call("GET", "/api/follow/status")).status, 401);
  assert.equal((await h.call("GET", "/api/follow/status", { role: "viewer" })).status, 200);
  assert.equal(followSpawns(n).length, 0);
});

test("start: invalid requests are refused before anything is spawned", async () => {
  const n = calls.length;
  const bad: Array<[string, unknown]> = [
    ["unknown field", { ...SIM, extra: 1 }],
    ["gstreamer file sink", { ...SIM, detector: { backend: "auto", model: "m.onnx" }, simTarget: undefined, camera: { source: "gst:v4l2src ! filesink location=/tmp/x" } }],
    ["file URL camera", { ...SIM, detector: { backend: "auto", model: "m.onnx" }, simTarget: undefined, camera: { source: "file:///etc/passwd" } }],
    ["model path", { ...SIM, detector: { backend: "onnxruntime", model: "../../etc/passwd" }, simTarget: undefined, camera: { source: "0" } }],
    ["no model", { ...SIM, detector: { backend: "auto" }, simTarget: undefined, camera: { source: "0" } }],
    ["leash above takeoff ceiling", { ...SIM, leash: { maxAltitudeM: 300 } }],
    ["height above leash", { ...SIM, heightM: 80 }],
    ["standoff too close", { ...SIM, standoffM: 1 }],
    ["half an operator position", { ...SIM, leash: { operatorLat: 10 } }],
    ["sim without synthetic camera", { ...SIM, camera: { source: "0" } }],
    ["bad connection", { ...SIM, connectionString: "tcp:127.0.0.1:5760;rm -rf" }],
    ["lost action", { ...SIM, lostAction: "crash" }],
  ];
  for (const [name, body] of bad) {
    const r = await post("/api/follow/start", "operator", body);
    assert.equal(r.status, 400, `${name}: ${r.text}`);
  }
  assert.equal(followSpawns(n).length, 0);
});

test("start: refused for a real vehicle link unless the owner opted in (interlock)", async () => {
  const n = calls.length;
  for (const conn of ["udpout:192.168.1.20:14550", "/dev/ttyACM0"]) {
    const r = await post("/api/follow/start", "operator", { ...SIM, connectionString: conn });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.json.interlocked, true);
  }
  // companion mode: the onboard link cannot be checked from here
  const c = await post("/api/follow/start", "operator", { ...SIM, mode: "companion" });
  assert.equal(c.status, 403);
  assert.equal(followSpawns(n).length, 0);
});

test("start: an unknown drone is refused", async () => {
  const r = await post("/api/follow/start", "operator", { ...SIM, droneId: "no-such-drone" });
  assert.equal(r.status, 404);
});

test("start/select/stop against SITL on loopback: validated argv, lease, stdin commands", async () => {
  onBridge(() => ({ hang: true }));
  const n = calls.length;
  const r = await post("/api/follow/start", "operator", { ...SIM, standoffM: 15, lostAction: "loiter" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.session.mode, "ground");
  const [c] = followSpawns(n);
  assert.ok(c, "follow program spawned");
  assert.equal(c.args[1], "run");
  assert.equal(argOf(c, "--connection"), CONN);
  assert.equal(argOf(c, "--mode"), "ground");
  assert.equal(argOf(c, "--standoff"), "15");
  assert.equal(argOf(c, "--leash-distance"), "150");
  assert.equal(argOf(c, "--leash-altitude"), "60");
  assert.equal(argOf(c, "--lost-action"), "loiter");
  assert.equal(argOf(c, "--detector"), "sim");
  assert.deepEqual(JSON.parse(argOf(c, "--sim-target")!), SIM.simTarget);
  assert.equal(c.args.includes("--model"), false);

  // one session per link
  const again = await post("/api/follow/start", "operator", SIM);
  assert.equal(again.status, 409);
  // another user is held off by the command lease
  const other = await post("/api/follow/start", "admin", SIM);
  assert.equal(other.status, 409);
  assert.match(other.json.error, /lease/i);
  const otherSel = await post("/api/follow/select", "admin", { connectionString: CONN, trackId: 2 });
  assert.equal(otherSel.status, 409);

  const sel = await post("/api/follow/select", "operator", { connectionString: CONN, trackId: 3 });
  assert.equal(sel.status, 200, sel.text);
  assert.equal((await post("/api/follow/select", "operator", { connectionString: CONN, x: 2, y: 0 })).status, 400);
  assert.deepEqual(JSON.parse(c.stdin.trim().split("\n").pop()!), { cmd: "select", trackId: 3 });

  const st = await h.call("GET", "/api/follow/status", { role: "viewer" });
  assert.equal(st.json.sessions.some((s: any) => s.connectionString === CONN && s.running), true);

  // stopping is never blocked by the lease
  const stop = await post("/api/follow/stop", "admin", { connectionString: CONN });
  assert.equal(stop.status, 200);
  assert.equal(stop.json.stopped, true);
  assert.deepEqual(JSON.parse(c.stdin.trim().split("\n").pop()!), { cmd: "stop" });
});

test("stop with no session reports stopped:false; select without a session is a conflict", async () => {
  const conn = "tcp:127.0.0.1:5999";
  const r = await post("/api/follow/stop", "operator", { connectionString: conn });
  assert.equal(r.status, 200);
  assert.equal(r.json.stopped, false);
  assert.equal((await post("/api/follow/select", "operator", { connectionString: conn, trackId: 1 })).status, 409);
});

test("companion mode with the opt-in but no configured companion is a clear 503", async () => {
  process.env.MOUSE_ENABLE_AI_FOLLOW = "1";
  try {
    const r = await post("/api/follow/start", "operator", { ...SIM, mode: "companion", connectionString: "" });
    assert.equal(r.status, 503, r.text);
    assert.match(r.json.error, /MOUSE_FOLLOW_COMPANION_URL/);
  } finally {
    delete process.env.MOUSE_ENABLE_AI_FOLLOW;
  }
});
