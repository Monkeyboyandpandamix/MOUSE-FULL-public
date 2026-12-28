/**
 * Wind-envelope supervisor routes (server/routes/stabilization.ts) over HTTP
 * through createApp(), with the fake process spawner: permissions, validation,
 * the actuation interlock for act=true, the command lease and stdin stop.
 * No supervisor program runs. The old MANUAL_CONTROL route must be gone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, calls, argOf, CONN } from "./support/routeHarness";

delete process.env.MOUSE_ENABLE_EXPERIMENTAL_ACTUATION;
const h = useRouteHarness();
const post = (p: string, role: "admin" | "operator" | "viewer" | undefined, body: unknown) => h.call("POST", p, { role, body });
const spawns = (from: number) => calls.slice(from).filter((c) => c.script === "stabilization_supervisor.py");

test("the MANUAL_CONTROL stick-correction route no longer exists", async () => {
  const n = calls.length;
  const r = await post("/api/stabilization/actuate", "admin", { connectionString: CONN, corrections: { roll: 5 } });
  assert.notEqual(r.status, 200);
  assert.equal(calls.slice(n).some((c) => c.args.includes("manual")), false);
});

test("supervisor routes need a session and flight_control; status is readable by an operator", async () => {
  const n = calls.length;
  for (const p of ["/api/stabilization/supervisor/start", "/api/stabilization/supervisor/stop"]) {
    assert.equal((await post(p, undefined, { connectionString: CONN })).status, 401, p);
    assert.equal((await post(p, "viewer", { connectionString: CONN })).status, 403, p);
  }
  assert.equal((await h.call("GET", "/api/stabilization/supervisor/status", { role: "operator" })).status, 200);
  assert.equal(spawns(n).length, 0);
});

test("start: invalid requests are refused before anything is spawned", async () => {
  const n = calls.length;
  for (const body of [
    { connectionString: "tcp:127.0.0.1:5760;rm -rf" },
    { connectionString: CONN, floorAltM: 1 },
    { connectionString: CONN, floorAltM: 500 },
    { connectionString: CONN, floorAltM: "low" },
    { connectionString: CONN, act: "yes" },
  ]) {
    const r = await post("/api/stabilization/supervisor/start", "operator", body);
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
  }
  assert.equal(spawns(n).length, 0);
});

test("act=true is refused for a real vehicle link unless the owner opted in", async () => {
  const n = calls.length;
  for (const conn of ["udpout:192.168.1.20:14550", "/dev/ttyACM0"]) {
    const r = await post("/api/stabilization/supervisor/start", "operator", { connectionString: conn, act: true });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.json.interlocked, true);
  }
  assert.equal(spawns(n).length, 0);
});

test("advisory on a real link is allowed (it sends nothing), without --act", async () => {
  onBridge(() => ({ hang: true }));
  const n = calls.length;
  const conn = "udpout:192.168.1.21:14550";
  const r = await post("/api/stabilization/supervisor/start", "operator", { connectionString: conn });
  assert.equal(r.status, 200, r.text);
  const [c] = spawns(n);
  assert.ok(c);
  assert.equal(c.args.includes("--act"), false);
  assert.equal(argOf(c, "--floor-alt"), "10");
  assert.equal((await post("/api/stabilization/supervisor/stop", "operator", { connectionString: conn })).json.stopped, true);
});

test("act against SITL on loopback: argv, one session per link, lease, stop via stdin", async () => {
  onBridge(() => ({ hang: true }));
  const n = calls.length;
  const r = await post("/api/stabilization/supervisor/start", "operator", { connectionString: CONN, act: true, floorAltM: 12 });
  assert.equal(r.status, 200, r.text);
  const [c] = spawns(n);
  assert.ok(c, "supervisor spawned");
  assert.equal(c.args[1], "run");
  assert.equal(argOf(c, "--connection"), CONN);
  assert.equal(argOf(c, "--floor-alt"), "12");
  assert.equal(c.args.includes("--act"), true);
  assert.equal((await post("/api/stabilization/supervisor/start", "operator", { connectionString: CONN })).status, 409);
  const other = await post("/api/stabilization/supervisor/start", "admin", { connectionString: "tcp:127.0.0.1:5760", act: true });
  assert.equal(other.status, 409);
  const st = await h.call("GET", "/api/stabilization/supervisor/status", { role: "operator" });
  assert.equal(st.json.sessions.some((s: any) => s.connectionString === CONN && s.running && s.act), true);
  const stop = await post("/api/stabilization/supervisor/stop", "admin", { connectionString: CONN });
  assert.equal(stop.json.stopped, true);
  assert.deepEqual(JSON.parse(c.stdin.trim().split("\n").pop()!), { cmd: "stop" });
});
