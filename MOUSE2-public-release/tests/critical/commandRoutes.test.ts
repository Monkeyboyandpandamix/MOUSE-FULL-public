/**
 * /api/commands/* over HTTP through createApp(), with a fake MAVLink bridge
 * (tests/critical/support/routeHarness.ts). Covers who may dispatch, what is
 * refused before a bridge starts, ACK handling, bridge failures, and the
 * per-drone command lease.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, bridgeCalls, calls, argOf, CONN, type BridgeReply } from "./support/routeHarness";

const h = useRouteHarness();

const ACCEPTED: BridgeReply = { stdout: { success: true, ack: 0, ackName: "ACCEPTED" } };

function dispatch(role: "admin" | "operator" | "viewer", body: Record<string, unknown>) {
  return h.call("POST", "/api/commands/dispatch", { role, body });
}

// Each test that dispatches uses its own connection string so leases from one
// test do not leak into the next (ports 5800+ are unique per test).
let port = 5800;
const freshConn = () => `tcp:127.0.0.1:${port++}`;

test("dispatch, lease and history need a session", async () => {
  const n = calls.length;
  for (const [m, p] of [
    ["POST", "/api/commands/dispatch"],
    ["GET", "/api/commands/lease?connectionString=" + encodeURIComponent(CONN)],
    ["GET", "/api/commands"],
    ["GET", "/api/commands/anything"],
  ]) {
    const r = await h.call(m, p, { body: m === "POST" ? { type: "arm", connectionString: CONN } : undefined });
    assert.equal(r.status, 401, `${m} ${p}`);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("a viewer cannot dispatch any command and no bridge starts", async () => {
  const n = calls.length;
  for (const type of ["arm", "disarm", "abort", "takeoff", "rtl", "land", "terminal", "set_mode"]) {
    const r = await dispatch("viewer", { type, connectionString: freshConn(), payload: { mode: "LAND", command: "mavlink_shell 'arm throttle'" } });
    assert.equal(r.status, 403, type);
    assert.equal(r.json.success, false);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("a viewer cannot read command history", async () => {
  assert.equal((await h.call("GET", "/api/commands", { role: "viewer" })).status, 403);
  assert.equal((await h.call("GET", "/api/commands/x", { role: "viewer" })).status, 403);
});

test("unsupported commands and a missing connection are refused before any bridge starts", async () => {
  const n = calls.length;
  const cases: Array<[Record<string, unknown>, number, RegExp]> = [
    [{ type: "self_destruct", connectionString: CONN }, 400, /Unsupported command/],
    [{ type: "", connectionString: CONN }, 400, /Unsupported command/],
    [{ type: "arm" }, 400, /connectionString is required/],
    [{ type: "arm", connectionString: "   " }, 400, /connectionString is required/],
    // Terminal input that is not one of the parsed forms, or that pipes, is refused.
    [{ type: "terminal", command: "rm -rf /", connectionString: CONN }, 400, /Unsupported command/],
    [{ type: "terminal", command: "mavlink_shell 'arm throttle' | tee x", connectionString: CONN }, 400, /Unsupported command/],
    [{ type: "terminal", command: "", connectionString: CONN }, 400, /Unsupported command/],
  ];
  for (const [body, status, err] of cases) {
    const r = await dispatch("admin", body);
    assert.equal(r.status, status, JSON.stringify(body));
    assert.match(r.json.error, err);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("a connection string the bridge rules refuse never starts a process", async () => {
  const n = calls.length;
  onBridge(() => ACCEPTED);
  // Public internet host: RI-S9 refuses it inside safeSpawn, before any spawn.
  const r = await dispatch("admin", { type: "arm", connectionString: "tcp:8.8.8.8:5760" });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, false);
  assert.equal(r.json.command.status, "failed");
  assert.match(r.json.command.error, /Invalid connection/);
  assert.equal(calls.length, n, "nothing was spawned");
});

test("an out-of-range takeoff altitude is refused without running the bridge", async () => {
  const n = calls.length;
  onBridge(() => ACCEPTED);
  for (const altitude of [-5, 0, 100000, "high"]) {
    const r = await dispatch("operator", { type: "takeoff", payload: { altitude }, connectionString: freshConn() });
    assert.equal(r.json.success, false, String(altitude));
    assert.equal(r.json.command.status, "failed");
  }
  // Terminal form: "takeoff 0" used to become a 20 m takeoff.
  const t = await dispatch("operator", { type: "terminal", command: "mavlink_shell 'takeoff 0'", connectionString: freshConn() });
  assert.equal(t.json.success, false);
  assert.match(t.json.command.error, /altitude/);
  assert.equal(bridgeCalls(n).length, 0);
});

test("an accepted ACK reports success and the bridge gets the resolved command", async () => {
  const conn = freshConn();
  const n = calls.length;
  onBridge(() => ACCEPTED);
  const r = await dispatch("operator", { type: "arm", connectionString: conn });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.equal(r.json.command.status, "acked");
  assert.deepEqual(r.json.command.requestedBy.role, "operator");
  const [c] = bridgeCalls(n);
  assert.equal(c.script, "mavlink_vehicle_control.py");
  assert.equal(argOf(c, "--action"), "arm");
  assert.equal(argOf(c, "--connection"), conn);
});

test("IN_PROGRESS (5) counts as an acknowledgement", async () => {
  onBridge(() => ({ stdout: { success: true, ack: 5, ackName: "IN_PROGRESS" } }));
  const r = await dispatch("operator", { type: "rtl", connectionString: freshConn() });
  assert.equal(r.json.success, true);
  assert.equal(r.json.command.status, "acked");
});

test("a refused ACK is a failure, even when the bridge claims success (AUD-SAF-002)", async () => {
  for (const [ack, ackName] of [[4, "FAILED"], [2, "DENIED"], [1, "TEMPORARILY_REJECTED"]] as const) {
    onBridge(() => ({ stdout: { success: true, ack, ackName } }));
    const r = await dispatch("admin", { type: "disarm", connectionString: freshConn() });
    assert.equal(r.json.success, false, ackName);
    assert.equal(r.json.command.status, "failed");
    assert.match(r.json.command.error, new RegExp(`Vehicle rejected command \\(${ackName}\\)`));
  }
});

test("no ACK at all is a failure", async () => {
  onBridge(() => ({ stdout: { success: true } }));
  const r = await dispatch("admin", { type: "land", connectionString: freshConn() });
  assert.equal(r.json.success, false);
  assert.match(r.json.command.error, /did not provide ACK/);
});

test("bridge failures are reported as failed commands and the server keeps running", async () => {
  const replies: Array<[BridgeReply, RegExp]> = [
    [{ stdout: { success: false, error: "No heartbeat from vehicle" }, code: 1 }, /No heartbeat/],
    [{ stdout: "Traceback (most recent call last): boom", stderr: "ImportError: pymavlink", code: 1 }, /ImportError/],
    [{ stdout: "", code: 1 }, /Vehicle command failed/],
    [{ spawnError: "ENOENT" }, /ENOENT|Vehicle command failed|Invalid bridge/],
  ];
  for (const [reply, err] of replies) {
    onBridge(() => reply);
    const r = await dispatch("admin", { type: "disarm", connectionString: freshConn() });
    assert.equal(r.status, 200);
    assert.equal(r.json.success, false);
    assert.equal(r.json.command.status, "failed");
    assert.match(r.json.command.error, err);
  }
  assert.equal((await h.call("GET", "/api/health")).status, 200);
});

test("a bridge that never answers times out instead of hanging the request", async () => {
  onBridge(() => ({ hang: true }));
  const t0 = Date.now();
  // A requested 500 ms is raised to the 12 s floor (CMD-TIMEOUT): shorter than the
  // bridge's own ACK wait, a command the vehicle then obeyed was reported timed out.
  const r = await dispatch("admin", { type: "disarm", connectionString: freshConn(), timeoutMs: 500 });
  assert.equal(r.json.success, false);
  assert.equal(r.json.command.status, "timed_out");
  assert.match(r.json.command.error, /timed out after 12000ms/);
  const took = Date.now() - t0;
  assert.ok(took >= 11_500 && took < 30_000, `took ${took} ms`);
});

test("named commands resolve to the flight-controller action they mean", async () => {
  onBridge(() => ACCEPTED);
  const cases: Array<[Record<string, unknown>, string, Record<string, string>]> = [
    [{ type: "rtl" }, "set_mode", { "--mode": "RTL" }],
    [{ type: "land" }, "set_mode", { "--mode": "LAND" }],
    [{ type: "loiter" }, "set_mode", { "--mode": "LOITER" }],
    // COV7-MSTART: MAV_CMD_MISSION_START (a bare AUTO leaves ArduCopter on the ground waiting for throttle).
    [{ type: "mission_start" }, "mission_start", {}],
    [{ type: "mission_stop" }, "set_mode", { "--mode": "LAND" }],
    [{ type: "set_mode", payload: { mode: "guided" } }, "set_mode", { "--mode": "GUIDED" }],
    [{ type: "takeoff", payload: { altitude: 15 } }, "takeoff", { "--altitude": "15" }],
    [{ type: "gimbal", payload: { pitch: -30, yaw: 10 } }, "gimbal", { "--pitch": "-30", "--yaw": "10" }],
    [{ type: "terminal", command: "mavlink_shell 'mode guided'" }, "set_mode", { "--mode": "GUIDED" }],
    [{ type: "terminal", command: "mavlink_shell 'mode guided' && mavlink_shell 'takeoff 12'" }, "takeoff", { "--altitude": "12" }],
  ];
  for (const [body, action, flags] of cases) {
    const n = calls.length;
    const r = await dispatch("admin", { ...body, connectionString: freshConn() });
    assert.equal(r.json.success, true, JSON.stringify(body));
    const [c] = bridgeCalls(n);
    assert.equal(argOf(c, "--action"), action, JSON.stringify(body));
    for (const [flag, value] of Object.entries(flags)) assert.equal(argOf(c, flag), value, `${JSON.stringify(body)} ${flag}`);
  }
});

test("abort switches to a recovery mode (LAND by default, MOUSE_ABORT_MODE if it is one)", async () => {
  onBridge(() => ACCEPTED);
  const prev = process.env.MOUSE_ABORT_MODE;
  try {
    for (const [env, expected] of [[undefined, "LAND"], ["rtl", "RTL"], ["FLIP", "LAND"], ["STABILIZE", "LAND"]] as const) {
      if (env === undefined) delete process.env.MOUSE_ABORT_MODE;
      else process.env.MOUSE_ABORT_MODE = env;
      const n = calls.length;
      const r = await dispatch("operator", { type: "abort", connectionString: freshConn() });
      assert.equal(r.json.success, true);
      const [c] = bridgeCalls(n);
      assert.equal(argOf(c, "--action"), "set_mode", "abort never disarms");
      assert.equal(argOf(c, "--mode"), expected, String(env));
    }
  } finally {
    if (prev === undefined) delete process.env.MOUSE_ABORT_MODE;
    else process.env.MOUSE_ABORT_MODE = prev;
  }
});

test("an ACKed command gives its sender the lease; another user is refused with 409 and no bridge", async () => {
  const conn = freshConn();
  onBridge(() => ACCEPTED);
  assert.equal((await dispatch("operator", { type: "arm", connectionString: conn })).json.success, true);

  const mine = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "operator" });
  assert.equal(mine.json.hasLease, true);
  assert.ok(mine.json.lease.expiresInMs > 0 && mine.json.lease.expiresInMs <= 120_000);

  const theirs = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "admin" });
  assert.equal(theirs.json.hasLease, false);
  assert.ok(theirs.json.lease.heldBy);

  const n = calls.length;
  const blocked = await dispatch("admin", { type: "arm", connectionString: conn });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /controlled by/i);
  assert.equal(bridgeCalls(n).length, 0);

  // The holder keeps control, and another drone is unaffected.
  assert.equal((await dispatch("operator", { type: "loiter", connectionString: conn })).json.success, true);
  assert.equal((await dispatch("admin", { type: "arm", connectionString: freshConn() })).json.success, true);
});

test("emergency rule: a user with Emergency Override can land another user's drone, and then holds its lease", async () => {
  const conn = freshConn();
  onBridge(() => ACCEPTED);
  assert.equal((await dispatch("operator", { type: "arm", connectionString: conn })).json.success, true);
  const landed = await dispatch("admin", { type: "land", connectionString: conn });
  assert.equal(landed.status, 200);
  assert.equal(landed.json.success, true);
  const l = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "admin" });
  assert.equal(l.json.hasLease, true, "the lease passed to the user who landed it");
  // The previous holder is now the one refused for anything but a safety action.
  assert.equal((await dispatch("operator", { type: "arm", connectionString: conn })).status, 409);
});

test("a command the vehicle refused does not take the lease", async () => {
  const conn = freshConn();
  onBridge(() => ({ stdout: { success: false, ack: 4, ackName: "FAILED" } }));
  assert.equal((await dispatch("operator", { type: "arm", connectionString: conn })).json.success, false);
  const l = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "admin" });
  assert.equal(l.json.lease, null);
  onBridge(() => ACCEPTED);
  assert.equal((await dispatch("admin", { type: "arm", connectionString: conn })).json.success, true);
});

test("an expired lease no longer blocks other users", async () => {
  const conn = freshConn();
  onBridge(() => ACCEPTED);
  assert.equal((await dispatch("operator", { type: "arm", connectionString: conn })).json.success, true);
  const { commandLeases, COMMAND_LEASE_TTL_MS } = await import("../../server/routes/shared");
  commandLeases.get(conn)!.acquiredAt = Date.now() - COMMAND_LEASE_TTL_MS - 1;
  const r = await dispatch("admin", { type: "arm", connectionString: conn });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
});

test("the lease covers the drone, not one spelling of its connection string", async () => {
  // Spellings that safeSpawn hands to pymavlink as the same link.
  const spellings: Array<[string, string]> = [
    ["udp:10.20.30.40:14550", "udpout:10.20.30.40:14550"],
    ["/dev/ttyACM7", "serial:/dev/ttyACM7:57600"],
    ["/dev/ttyACM8,115200", "/dev/ttyACM8:57600"],
    ["tcp:LOCALHOST:5799", "tcp:localhost:5799"],
  ];
  onBridge(() => ACCEPTED);
  for (const [holderConn, otherConn] of spellings) {
    assert.equal((await dispatch("operator", { type: "arm", connectionString: holderConn })).json.success, true, holderConn);
    const n = calls.length;
    const r = await dispatch("admin", { type: "arm", connectionString: otherConn });
    assert.equal(r.status, 409, `${otherConn} while ${holderConn} is leased`);
    assert.equal(bridgeCalls(n).length, 0);
    const l = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(otherConn)}`, { role: "admin" });
    assert.ok(l.json.lease, `lease visible under ${otherConn}`);
  }
});

test("command history lists dispatched commands and finds one by id", async () => {
  onBridge(() => ACCEPTED);
  const sent = await dispatch("admin", { type: "loiter", connectionString: freshConn() });
  const id = sent.json.command.id;
  const list = await h.call("GET", "/api/commands?limit=5", { role: "operator" });
  assert.equal(list.status, 200);
  assert.ok(list.json.commands.length <= 5);
  assert.equal(list.json.commands[0].id, id, "newest first");
  const one = await h.call("GET", `/api/commands/${encodeURIComponent(id)}`, { role: "operator" });
  assert.equal(one.json.command.type, "set_mode");
  assert.equal((await h.call("GET", "/api/commands/not-a-command", { role: "operator" })).status, 404);
  const noConn = await h.call("GET", "/api/commands/lease", { role: "operator" });
  assert.equal(noConn.json.lease, null);
});

test("command dispatch is rate limited per user (30 a minute)", async () => {
  const n = calls.length;
  let limited = 0;
  for (let i = 0; i < 32; i++) {
    // Refused before the bridge (unsupported type), but still counted.
    const r = await dispatch("operator", { type: "nope", connectionString: CONN });
    if (r.status === 429) limited++;
  }
  assert.equal(limited, 2);
  assert.equal(bridgeCalls(n).length, 0);
  // Budget spent: a command that only makes the vehicle safer still goes through.
  const land = await dispatch("operator", { type: "land", connectionString: CONN });
  assert.notEqual(land.status, 429, "LAND must never be refused by the rate limiter");
  const disarm = await dispatch("operator", { type: "disarm", connectionString: CONN });
  assert.notEqual(disarm.status, 429, "disarm (emergency stop) must never be refused by the rate limiter");
  const again = await dispatch("operator", { type: "nope", connectionString: CONN });
  assert.equal(again.status, 429, "other commands stay limited");
});
