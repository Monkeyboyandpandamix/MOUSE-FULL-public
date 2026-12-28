/**
 * Terminal "param set NAME VALUE" / "param show NAME" through
 * /api/commands/dispatch (TERM-PRESETS), over HTTP through createApp() with a
 * fake MAVLink bridge (tests/critical/support/routeHarness.ts).
 *
 * Safety: a terminal parameter command needs run_terminal AND the parameter
 * panel's permissions (flight_control, system_settings); a write is refused
 * unless an autopilot heartbeat says disarmed, is read back, and takes the
 * command lease; a read does not need or take the lease.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, bridgeCalls, calls, argOf, type SpawnCall, type BridgeReply } from "./support/routeHarness";
import { ROLE_PERMISSIONS, type PermissionId } from "../../shared/permissions";
import { isVehicleWrite } from "../../server/commandLease";

const h = useRouteHarness();

let port = 5900;
const freshConn = () => `tcp:127.0.0.1:${port++}`;

const SET = (name: string, value: string) => `mavlink_shell 'param set ${name} ${value}'`;
const SHOW = (name: string) => `mavlink_shell 'param show ${name}'`;

function terminal(role: "admin" | "operator" | "viewer", command: string, connectionString: string) {
  return h.call("POST", "/api/commands/dispatch", { role, body: { type: "terminal", command, connectionString } });
}

/** A fake vehicle: disarmed or armed, holding parameters; `clamp` changes what a write reads back as. */
function vehicle(opts: { armed?: boolean | null; params?: Record<string, number>; clamp?: (name: string, v: number) => number } = {}) {
  const params: Record<string, number> = { AVOID_ENABLE: 3, FENCE_ENABLE: 0, ...(opts.params || {}) };
  return (c: SpawnCall): BridgeReply => {
    if (c.script === "mavlink_vehicle_control.py" && argOf(c, "--action") === "require_disarmed") {
      if (opts.armed === false || opts.armed === undefined) return { stdout: { success: true, armed: false, ack: 0, ackName: "DISARMED" } };
      return {
        stdout: {
          success: false,
          armed: opts.armed,
          error: opts.armed ? "Vehicle is armed: disarm it first" : "Could not confirm the vehicle is disarmed (no autopilot heartbeat)",
        },
        code: 3,
      };
    }
    if (c.script === "mavlink_params.py") {
      const name = String(argOf(c, "--name"));
      if (c.args[1] === "get") {
        if (!(name in params)) return { stdout: { success: false, error: `Parameter not found or timed out: ${name}` }, code: 1 };
        return { stdout: { success: true, name, value: params[name], type: 2 } };
      }
      if (c.args[1] === "set") {
        if (!(name in params)) return { stdout: { success: false, error: `Timed out waiting for ack on ${name}` }, code: 1 };
        const v = Number(argOf(c, "--value"));
        params[name] = opts.clamp ? opts.clamp(name, v) : v;
        return { stdout: { success: true, name, value: params[name], type: 2 } };
      }
    }
    return { stdout: { success: false, error: "unexpected bridge call" }, code: 1 };
  };
}

/** Runs `fn` with the operator role lacking `perm` (roles are fixed; this is the only way to get such a user here). */
async function withoutOperatorPermission(perm: PermissionId, fn: () => Promise<void>) {
  const saved = [...ROLE_PERMISSIONS.operator];
  ROLE_PERMISSIONS.operator.splice(0, ROLE_PERMISSIONS.operator.length, ...saved.filter((p) => p !== perm));
  try {
    await fn();
  } finally {
    ROLE_PERMISSIONS.operator.splice(0, ROLE_PERMISSIONS.operator.length, ...saved);
  }
}

test("a viewer gets 403 for param set and param show, and no bridge starts", async () => {
  onBridge(vehicle());
  const n = calls.length;
  for (const cmd of [SET("AVOID_ENABLE", "0"), SHOW("AVOID_ENABLE")]) {
    const r = await terminal("viewer", cmd, freshConn());
    assert.equal(r.status, 403, cmd);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("param commands need run_terminal AND the parameter panel's permissions (system_settings, flight_control)", async () => {
  onBridge(vehicle());
  for (const perm of ["system_settings", "flight_control", "run_terminal"] as PermissionId[]) {
    await withoutOperatorPermission(perm, async () => {
      const n = calls.length;
      for (const cmd of [SET("AVOID_ENABLE", "0"), SHOW("AVOID_ENABLE")]) {
        const r = await terminal("operator", cmd, freshConn());
        assert.equal(r.status, 403, `${cmd} without ${perm}`);
        assert.equal(r.json.success, false);
      }
      assert.equal(bridgeCalls(n).length, 0, `no bridge without ${perm}`);
    });
  }
  // Other terminal commands still only need run_terminal.
  await withoutOperatorPermission("system_settings", async () => {
    onBridge(() => ({ stdout: { success: true, ack: 0, ackName: "ACCEPTED" } }));
    const r = await terminal("operator", "mavlink_shell 'mode loiter'", freshConn());
    assert.equal(r.status, 200);
    assert.equal(r.json.success, true);
  });
});

test("an invalid name or value is a 400 and no bridge starts", async () => {
  onBridge(vehicle());
  const n = calls.length;
  for (const [cmd, err] of [
    [SET("BAD-NAME", "1"), /parameter name/],
    [SET("NAME_LONGER_THAN_16", "1"), /parameter name/],
    [SET("AVOID_ENABLE", "abc"), /numeric value/],
    [SET("AVOID_ENABLE", "NaN"), /numeric value/],
    [SET("AVOID_ENABLE", "Infinity"), /numeric value/],
    [SET("AVOID_ENABLE", "${value}"), /numeric value/],
    ["mavlink_shell 'param set AVOID_ENABLE'", /numeric value/],
    [SHOW("RNGFND1*"), /parameter name/],
    ["mavlink_shell 'param show'", /single|one/],
    ["mavlink_shell 'param save'", /one/],
    [`${SET("RNGFND1_TYPE", "8")} && ${SET("PRX1_TYPE", "4")}`, /no chains/],
  ] as Array<[string, RegExp]>) {
    const r = await terminal("operator", cmd, freshConn());
    assert.equal(r.status, 400, cmd);
    assert.match(r.json.error, err, cmd);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("param set on an armed vehicle (or one with no heartbeat) is refused before anything is written", async () => {
  for (const armed of [true, null]) {
    onBridge(vehicle({ armed }));
    const conn = freshConn();
    const n = calls.length;
    const r = await terminal("operator", SET("AVOID_ENABLE", "0"), conn);
    assert.equal(r.status, 200);
    assert.equal(r.json.success, false);
    assert.equal(r.json.command.status, "failed");
    assert.match(r.json.command.error, armed ? /armed/ : /Could not confirm the vehicle is disarmed/);
    const bc = bridgeCalls(n);
    assert.deepEqual(bc.map((c) => [c.script, argOf(c, "--action")]), [["mavlink_vehicle_control.py", "require_disarmed"]]);
    assert.equal(bc.filter((c) => c.script === "mavlink_params.py").length, 0, "no parameter write");
    // A refused write does not take the lease.
    const lease = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "operator" });
    assert.equal(lease.json.lease, null);
  }
});

test("param set on a disarmed vehicle writes through the parameter bridge and reports the readback", async () => {
  onBridge(vehicle());
  const conn = freshConn();
  const n = calls.length;
  const r = await terminal("operator", SET("avoid_enable", "0"), conn);
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.equal(r.json.command.status, "acked");
  assert.deepEqual(r.json.command.result, { name: "AVOID_ENABLE", requested: 0, value: 0 });
  const bc = bridgeCalls(n);
  assert.equal(bc.length, 2);
  assert.equal(argOf(bc[0], "--action"), "require_disarmed");
  assert.equal(bc[1].script, "mavlink_params.py");
  assert.equal(bc[1].args[1], "set");
  assert.equal(argOf(bc[1], "--name"), "AVOID_ENABLE");
  assert.equal(argOf(bc[1], "--value"), "0");
  assert.equal(argOf(bc[1], "--connection"), conn);
});

test("a readback that differs from the value written is a failure that says what the vehicle holds", async () => {
  onBridge(vehicle({ params: { RTL_ALT: 1500 }, clamp: (_n, v) => Math.trunc(v) }));
  const r = await terminal("operator", SET("RTL_ALT", "1500.5"), freshConn());
  assert.equal(r.json.success, false);
  assert.equal(r.json.command.status, "failed");
  assert.match(r.json.command.error, /RTL_ALT reads back as 1500, not 1500\.5/);
  assert.deepEqual(r.json.command.result, { name: "RTL_ALT", requested: 1500.5, value: 1500 });

  // float32 rounding is not a mismatch.
  onBridge(vehicle({ params: { WPNAV_SPEED: 500 }, clamp: (_n, v) => Math.fround(v) }));
  const ok = await terminal("operator", SET("WPNAV_SPEED", "0.1"), freshConn());
  assert.equal(ok.json.success, true);

  // A parameter the vehicle does not have never gets a readback.
  onBridge(vehicle());
  const missing = await terminal("operator", SET("NO_SUCH_PARAM", "1"), freshConn());
  assert.equal(missing.json.success, false);
  assert.match(missing.json.command.error, /Timed out waiting for ack on NO_SUCH_PARAM/);
});

test("param set takes the command lease; another user's param set is then refused with 409 and no bridge", async () => {
  onBridge(vehicle());
  const conn = freshConn();
  assert.equal((await terminal("operator", SET("AVOID_ENABLE", "0"), conn)).json.success, true);
  const lease = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "operator" });
  assert.equal(lease.json.hasLease, true);

  const n = calls.length;
  const blocked = await terminal("admin", SET("AVOID_ENABLE", "3"), conn);
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /controlled by/i);
  assert.equal(bridgeCalls(n).length, 0);
});

test("param show reads the value without the lease: it neither needs nor takes it, and never checks arming", async () => {
  const conn = freshConn();
  // operator holds the lease on this drone
  onBridge(vehicle());
  assert.equal((await terminal("operator", SET("AVOID_ENABLE", "2"), conn)).json.success, true);

  onBridge(vehicle({ armed: true, params: { AVOID_ENABLE: 2 } }));
  const n = calls.length;
  const r = await terminal("admin", SHOW("avoid_enable"), conn);
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.deepEqual(r.json.command.result, { name: "AVOID_ENABLE", value: 2 });
  const bc = bridgeCalls(n);
  assert.deepEqual(bc.map((c) => [c.script, c.args[1], argOf(c, "--name")]), [["mavlink_params.py", "get", "AVOID_ENABLE"]]);

  // The read did not move the lease to admin.
  const lease = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "operator" });
  assert.equal(lease.json.hasLease, true);

  // A read on a free drone does not take its lease either.
  const free = freshConn();
  onBridge(vehicle());
  assert.equal((await terminal("admin", SHOW("FENCE_ENABLE"), free)).json.success, true);
  const freeLease = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(free)}`, { role: "admin" });
  assert.equal(freeLease.json.lease, null);

  // Unknown parameter: a failed read.
  const missing = await terminal("admin", SHOW("NO_SUCH_PARAM"), free);
  assert.equal(missing.json.success, false);
  assert.match(missing.json.command.error, /not found/);
});

test("lease scope: terminal param show is not a vehicle write, param set and other terminal commands are", () => {
  const p = "/api/commands/dispatch";
  assert.equal(isVehicleWrite(p, "POST", { type: "terminal", payload: { command: SHOW("AVOID_ENABLE") } }), false);
  assert.equal(isVehicleWrite(p, "POST", { type: "terminal", command: SHOW("AVOID_ENABLE") }), false);
  assert.equal(isVehicleWrite(p, "POST", { type: "terminal", payload: { command: SET("AVOID_ENABLE", "0") } }), true);
  assert.equal(isVehicleWrite(p, "POST", { type: "terminal", payload: { command: "mavlink_shell 'arm throttle'" } }), true);
  // Something that only looks like a read but is not one parses as unsupported: still treated as a write.
  assert.equal(isVehicleWrite(p, "POST", { type: "terminal", payload: { command: `${SHOW("AVOID_ENABLE")} && ${SET("AVOID_ENABLE", "0")}` } }), true);
});
