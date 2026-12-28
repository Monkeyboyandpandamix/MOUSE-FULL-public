/**
 * Parameter manager routes (/api/mavlink/params*, mode mapping read) over HTTP
 * through createApp() with a fake MAVLink bridge (support/routeHarness.ts).
 *
 * Safety: parameter names are checked before the bridge runs (1-16 of A-Z,
 * 0-9, _), values must be finite numbers, an import is capped and reports each
 * failure, compare/export only read, and viewers reach none of it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, bridgeCalls, calls, argOf, type SpawnCall, type BridgeReply } from "./support/routeHarness";

const h = useRouteHarness();
/** Parameter-bridge calls only (the disarmed check runs through the vehicle bridge). */
const paramCalls = (n: number) => bridgeCalls(n).filter((c) => c.script === "mavlink_params.py");

let port = 6300;
const freshConn = () => `tcp:127.0.0.1:${port++}`;

/** A fake autopilot holding parameters. It is disarmed: writes of non-tuning
 * parameters first confirm that (PARAM-ARMED, see armedTunableParams.test.ts). */
function autopilot(params: Record<string, number>, opts: { listGarbage?: boolean } = {}) {
  return (c: SpawnCall): BridgeReply | undefined => {
    if (c.script === "mavlink_vehicle_control.py" && argOf(c, "--action") === "require_disarmed") {
      return { stdout: { success: true, armed: false, ack: 0, ackName: "DISARMED" } };
    }
    if (c.script !== "mavlink_params.py") return undefined;
    const name = String(argOf(c, "--name"));
    if (c.args[1] === "list") {
      if (opts.listGarbage) return { stdout: "not json" };
      return { stdout: { success: true, count: Object.keys(params).length, params: Object.entries(params).map(([n, value]) => ({ name: n, value })) } };
    }
    if (c.args[1] === "get") {
      if (!(name in params)) return { stdout: { success: false, error: `Parameter not found or timed out: ${name}` }, code: 1 };
      return { stdout: { success: true, name, value: params[name] } };
    }
    if (c.args[1] === "set") {
      if (!(name in params)) return { stdout: { success: false, error: `Timed out waiting for ack on ${name}` }, code: 1 };
      params[name] = Number(argOf(c, "--value"));
      return { stdout: { success: true, name, value: params[name] } };
    }
    return undefined;
  };
}

test("viewers reach no parameter route and no bridge runs", async () => {
  const n = calls.length;
  const conn = freshConn();
  assert.equal((await h.call("GET", `/api/mavlink/params?connectionString=${conn}`, { role: "viewer" })).status, 403);
  assert.equal((await h.call("PATCH", "/api/mavlink/params/ARMING_CHECK", { role: "viewer", body: { connectionString: conn, value: 0 } })).status, 403);
  assert.equal((await h.call("POST", "/api/mavlink/params/import", { role: "viewer", body: { connectionString: conn, params: [{ name: "A", value: 1 }] } })).status, 403);
  assert.equal(bridgeCalls(n).length, 0);
});

test("list and read one parameter; bad names and missing connection are refused before the bridge", async () => {
  onBridge(autopilot({ ARMING_CHECK: 1, FENCE_ENABLE: 0 }));
  const conn = freshConn();
  const n = calls.length;
  assert.equal((await h.call("GET", "/api/mavlink/params", { role: "operator" })).status, 400);
  assert.equal((await h.call("GET", "/api/mavlink/params/ARMING_CHECK", { role: "operator" })).status, 400);
  for (const bad of ["THIS_NAME_IS_TOO_LONG_X", "BAD-NAME", "A%20B"]) {
    assert.equal((await h.call("GET", `/api/mavlink/params/${bad}?connectionString=${conn}`, { role: "operator" })).status, 400, bad);
  }
  assert.equal(bridgeCalls(n).length, 0);

  const list = await h.call("GET", `/api/mavlink/params?connectionString=${conn}&timeout=999`, { role: "operator" });
  assert.equal(list.status, 200);
  assert.equal(list.json.count, 2);
  assert.equal(argOf(bridgeCalls(n)[0], "--timeout"), "30", "timeout is clamped");

  const one = await h.call("GET", `/api/mavlink/params/arming_check?connectionString=${conn}`, { role: "operator" });
  assert.deepEqual([one.json.name, one.json.value], ["ARMING_CHECK", 1]);
  assert.equal((await h.call("GET", `/api/mavlink/params/NOPE?connectionString=${conn}`, { role: "operator" })).status, 404);

  onBridge(autopilot({}, { listGarbage: true }));
  const garbage = await h.call("GET", `/api/mavlink/params?connectionString=${conn}`, { role: "operator" });
  assert.equal(garbage.status, 500);
});

test("set one parameter: name and finite value required; the bridge gets exactly that write", async () => {
  const params = { FENCE_ENABLE: 0 };
  onBridge(autopilot(params));
  const conn = freshConn();
  const n = calls.length;
  // null, "", false and [] used to become 0 (Number(x)) and were written to the vehicle.
  for (const body of [{ connectionString: conn, value: "abc" }, { connectionString: conn, value: null }, { connectionString: conn, value: "" }, { connectionString: conn, value: false }, { connectionString: conn, value: [] }, { connectionString: conn }, { value: 1 }]) {
    assert.equal((await h.call("PATCH", "/api/mavlink/params/FENCE_ENABLE", { role: "operator", body })).status, 400, JSON.stringify(body));
  }
  assert.equal(bridgeCalls(n).length, 0);
  const ok = await h.call("PATCH", "/api/mavlink/params/fence_enable", { role: "operator", body: { connectionString: conn, value: 1 } });
  assert.equal(ok.status, 200);
  assert.equal(params.FENCE_ENABLE, 1);
  assert.equal((await h.call("PATCH", "/api/mavlink/params/FENCE_ENABLE", { role: "operator", body: { connectionString: conn, value: " 2.5 " } })).status, 200, "a numeric string is still accepted");
  assert.equal(params.FENCE_ENABLE, 2.5);
  const [c] = paramCalls(n);
  assert.deepEqual([c.args[1], argOf(c, "--name"), argOf(c, "--value")], ["set", "FENCE_ENABLE", "1"]);
  assert.equal((await h.call("PATCH", "/api/mavlink/params/UNKNOWN_P", { role: "operator", body: { connectionString: conn, value: 1 } })).status, 500);
});

test("import applies valid rows, reports invalid and refused ones, and is capped", async () => {
  const params: Record<string, number> = { A1: 0, B2: 0 };
  onBridge(autopilot(params));
  const conn = freshConn();
  assert.equal((await h.call("POST", "/api/mavlink/params/import", { role: "operator", body: { params: [{ name: "A1", value: 1 }] } })).status, 400);
  assert.equal((await h.call("POST", "/api/mavlink/params/import", { role: "operator", body: { connectionString: conn, params: [] } })).status, 400);
  const huge = Array.from({ length: 5001 }, (_, i) => ({ name: `P${i}`, value: 1 }));
  const n0 = calls.length;
  assert.equal((await h.call("POST", "/api/mavlink/params/import", { role: "operator", body: { connectionString: conn, params: huge } })).status, 400);
  assert.equal(bridgeCalls(n0).length, 0);

  const n = calls.length;
  const r = await h.call("POST", "/api/mavlink/params/import", {
    role: "operator",
    body: { connectionString: conn, params: [{ name: "a1", value: 3 }, { name: "bad name", value: 1 }, { name: "B2", value: "x" }, { name: "B2", value: null }, { name: "ZZ", value: 2 }] },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.applied, [{ name: "A1", value: 3 }]);
  assert.deepEqual(r.json.failed.map((f: any) => f.name), ["BAD NAME", "B2", "B2", "ZZ"]);
  assert.equal(params.A1, 3);
  assert.equal(params.B2, 0);
  assert.equal(paramCalls(n).length, 2, "only the two well-formed rows reached the bridge");
});

test("export is a JSON download of the vehicle's parameters; a failed list is a 500", async () => {
  onBridge(autopilot({ X: 1, Y: 2 }));
  const conn = freshConn();
  assert.equal((await h.call("GET", "/api/mavlink/params/export", { role: "operator" })).status, 400);
  const r = await h.call("GET", `/api/mavlink/params/export?connectionString=${conn}`, { role: "operator" });
  assert.equal(r.status, 200);
  assert.equal(r.json.count, 2);
  assert.equal(r.json.connectionString, conn);
  onBridge(autopilot({}, { listGarbage: true }));
  assert.equal((await h.call("GET", `/api/mavlink/params/export?connectionString=${conn}`, { role: "operator" })).status, 500);
});

test("compare reports matches, mismatches beyond the tolerance, and parameters missing on either side, and writes nothing", async () => {
  onBridge(autopilot({ A: 1, B: 2.0005, C: 3, EXTRA: 9 }));
  const conn = freshConn();
  assert.equal((await h.call("POST", "/api/mavlink/params/compare", { role: "operator", body: { params: [{ name: "A", value: 1 }] } })).status, 400);
  assert.equal((await h.call("POST", "/api/mavlink/params/compare", { role: "operator", body: { connectionString: conn } })).status, 400);
  const n = calls.length;
  const r = await h.call("POST", "/api/mavlink/params/compare", { role: "operator", body: { connectionString: conn, params: { A: 1, B: 2, C: 4, MISSING: 5, BAD: "x" } } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.matchedCount, r.json.mismatchCount, r.json.missingOnFcCount], [2, 1, 1]);
  assert.deepEqual(r.json.mismatched, [{ name: "C", expected: 4, actual: 3 }]);
  assert.deepEqual(r.json.missingInInput, ["EXTRA"]);
  assert.ok(bridgeCalls(n).every((c) => c.args[1] === "list"), "compare only reads");
  const strict = await h.call("POST", "/api/mavlink/params/compare", { role: "operator", body: { connectionString: conn, params: [{ name: "B", value: 2 }], tolerance: 0 } });
  assert.equal(strict.json.mismatchCount, 1);
  onBridge(autopilot({}, { listGarbage: true }));
  assert.equal((await h.call("POST", "/api/mavlink/params/compare", { role: "operator", body: { connectionString: conn, params: { A: 1 } } })).status, 500);
});

test("mode mapping read returns each mode parameter, null where the vehicle has none", async () => {
  onBridge(autopilot({ FLTMODE1: 0, FLTMODE2: 5, MODE_CH: 8 }));
  assert.equal((await h.call("GET", "/api/mavlink/mode-mapping", { role: "operator" })).status, 400);
  const r = await h.call("GET", `/api/mavlink/mode-mapping?connectionString=${freshConn()}`, { role: "operator" });
  assert.equal(r.status, 200);
  assert.equal(r.json.mapping.FLTMODE2, 5);
  assert.equal(r.json.mapping.MODE_CH, 8);
  assert.equal(r.json.mapping.FLTMODE6, null);
  assert.equal(Object.keys(r.json.mapping).length, 11);
});
