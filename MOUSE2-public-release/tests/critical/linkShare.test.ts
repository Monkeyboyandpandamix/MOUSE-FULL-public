/**
 * RI-S5b: a link share owns one exclusive vehicle link and serves it to local
 * programs; while it is ready, every bridge opens the link through it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, bridgeCalls, calls, argOf } from "./support/routeHarness";
import { redirectConnectionArgs } from "../../server/bridge";
import { shareFor, shareSourceOf, isLinkSharePort, allShares } from "../../server/linkShareRegistry";
import { isSharedVehicleLink } from "../../server/sharedLinks";
import { supportsPersistentSession } from "../../server/services/manualControlSession";
import { checkStreamLink, TelemetryStreamError } from "../../server/services/telemetryStream";
import { experimentalActuationAllowed, followActuationAllowed } from "../../server/actuationInterlock";
import { acquireCommandLease } from "../../server/routes/shared";

const h = useRouteHarness({ MOUSE_LINK_SHARE_PORT_BASE: "47400" });
const SERIAL = "serial:/dev/ttyACM0:115200";
const ACCEPTED = { stdout: { success: true, ack: 0, ackName: "ACCEPTED" } };

function shareReply(call: { script: string; args: string[] }) {
  if (call.script === "mavlink_link_share.py") {
    return { stdout: { type: "ready", port: Number(argOf(call as any, "--listen-port")) }, hang: true };
  }
  return ACCEPTED;
}

async function waitReady(conn: string) {
  for (let i = 0; i < 100; i++) {
    if (shareFor(conn)?.ready) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("share never became ready");
}

test("RI-S5b: starting a share needs system_settings (viewers are refused)", async () => {
  onBridge(shareReply);
  const viewer = await h.call("POST", "/api/mavlink/link-share/start", { role: "viewer", body: { connectionString: SERIAL } });
  assert.equal(viewer.status, 403);
  const viewerStop = await h.call("POST", "/api/mavlink/link-share/stop", { role: "viewer", body: { connectionString: SERIAL } });
  assert.equal(viewerStop.status, 403);
  assert.equal(allShares().length, 0);
  // Every /api/mavlink route also needs flight_control, which viewers do not have.
  assert.equal((await h.call("GET", "/api/mavlink/link-share", { role: "viewer" })).status, 403);
  const status = await h.call("GET", "/api/mavlink/link-share", { role: "operator" });
  assert.equal(status.status, 200);
  assert.deepEqual(status.json.shares, []);
});

test("RI-S5b: a shared link is opened through the share; the share itself opens the real link", async () => {
  onBridge(shareReply);
  const from = calls.length;
  const r = await h.call("POST", "/api/mavlink/link-share/start", { role: "admin", body: { connectionString: SERIAL } });
  assert.equal(r.status, 200, r.text);
  const port = r.json.share.port;
  assert.equal(port, 47400);
  await waitReady(SERIAL);
  const shareCall = bridgeCalls(from).find((c) => c.script === "mavlink_link_share.py")!;
  assert.equal(argOf(shareCall, "--connection"), SERIAL, "the share opens the real link");
  assert.equal(argOf(shareCall, "--listen-port"), String(port));

  // The same link with a different baud spelling is the same link.
  const again = await h.call("POST", "/api/mavlink/link-share/start", { role: "admin", body: { connectionString: "/dev/ttyACM0" } });
  assert.equal(again.json.share.port, port, "one share per link");
  assert.equal(bridgeCalls(from).filter((c) => c.script === "mavlink_link_share.py").length, 1);

  // A command on the real link goes through the share's port.
  const before = calls.length;
  const cmd = await h.call("POST", "/api/mavlink/vehicle/action", { role: "admin", body: { connectionString: SERIAL, action: "set_mode", mode: "LOITER" } });
  assert.equal(cmd.status, 200, cmd.text);
  const sent = bridgeCalls(before).find((c) => c.script === "mavlink_vehicle_control.py")!;
  assert.equal(argOf(sent, "--connection"), `tcp:127.0.0.1:${port}`);

  // Manual control may now keep a persistent session; the stream may share the command link.
  assert.equal(supportsPersistentSession(SERIAL), true);
  assert.equal(checkStreamLink(SERIAL, SERIAL), SERIAL);

  // The port carries a real vehicle: not a simulator for the interlocks.
  assert.equal(isLinkSharePort(`tcp:127.0.0.1:${port}`), true);
  assert.equal(isSharedVehicleLink(`tcp:127.0.0.1:${port}`), true);
  assert.equal(shareSourceOf(`tcp:127.0.0.1:${port}`), SERIAL);

  const stop = await h.call("POST", "/api/mavlink/link-share/stop", { role: "admin", body: { connectionString: SERIAL } });
  assert.equal(stop.status, 200);
  assert.equal(shareFor(SERIAL), null);
  assert.deepEqual(redirectConnectionArgs(["x.py", "--connection", SERIAL]), ["x.py", "--connection", SERIAL], "no redirect after stop");
  assert.equal(supportsPersistentSession(SERIAL), false);
  assert.throws(() => checkStreamLink(SERIAL, SERIAL), TelemetryStreamError);
  const gone = await h.call("POST", "/api/mavlink/link-share/stop", { role: "admin", body: { connectionString: SERIAL } });
  assert.equal(gone.status, 404);
});

test("RI-S5b: no redirect until the share is ready", async () => {
  onBridge((call) => (call.script === "mavlink_link_share.py" ? { hang: true } : ACCEPTED));
  const conn = "tcp:192.168.4.1:5760";
  const r = await h.call("POST", "/api/mavlink/link-share/start", { role: "admin", body: { connectionString: conn } });
  assert.equal(r.status, 200);
  assert.equal(shareFor(conn)?.ready, false);
  assert.deepEqual(redirectConnectionArgs(["x.py", "--connection", conn]), ["x.py", "--connection", conn]);
  assert.equal(supportsPersistentSession(conn), false, "one-shot manual control until the share is ready");
  await h.call("POST", "/api/mavlink/link-share/stop", { role: "admin", body: { connectionString: conn } });
});

test("RI-S5b: naming the share port cannot dodge another user's lease", async () => {
  onBridge(shareReply);
  const r = await h.call("POST", "/api/mavlink/link-share/start", { role: "admin", body: { connectionString: SERIAL } });
  const port = r.json.share.port;
  await waitReady(SERIAL);
  acquireCommandLease(SERIAL, "someone-else", "Other pilot");
  const viaPort = await h.call("POST", "/api/mavlink/vehicle/action", {
    role: "operator",
    body: { connectionString: `tcp:127.0.0.1:${port}`, action: "set_mode", mode: "GUIDED" },
  });
  assert.equal(viaPort.status, 409, viaPort.text);
  assert.match(viaPort.json.error, /Other pilot/);
  // Stopping the share is also refused while another user flies the drone.
  const stop = await h.call("POST", "/api/mavlink/link-share/stop", { role: "admin", body: { connectionString: SERIAL } });
  assert.equal(stop.status, 409);
  const { commandLeases } = await import("../../server/routes/shared");
  commandLeases.clear();
  assert.equal((await h.call("POST", "/api/mavlink/link-share/stop", { role: "admin", body: { connectionString: SERIAL } })).status, 200);
});

test("RI-S5b: the actuation interlock does not treat a share port as a simulator", async () => {
  onBridge(shareReply);
  const r = await h.call("POST", "/api/mavlink/link-share/start", { role: "admin", body: { connectionString: SERIAL } });
  const port = r.json.share.port;
  await waitReady(SERIAL);
  assert.equal(experimentalActuationAllowed(`tcp:127.0.0.1:${port}`, {}).allowed, false);
  assert.equal(followActuationAllowed("ground", `tcp:127.0.0.1:${port}`, {}).allowed, false);
  assert.equal(experimentalActuationAllowed("tcp:127.0.0.1:5760", {}).allowed, true, "a plain loopback port is still a simulator");
  await h.call("POST", "/api/mavlink/link-share/stop", { role: "admin", body: { connectionString: SERIAL } });
});

test("RI-S5b: shareable and invalid links are refused", async () => {
  onBridge(shareReply);
  for (const conn of ["udpout:10.0.0.5:14550", "/etc/passwd", ""]) {
    const r = await h.call("POST", "/api/mavlink/link-share/start", { role: "admin", body: { connectionString: conn } });
    assert.equal(r.status, 400, conn);
  }
  assert.equal(allShares().length, 0);
});

test("RI-S5b: a share that exits is restarted and is not ready meanwhile", async () => {
  let n = 0;
  onBridge((call) => {
    if (call.script !== "mavlink_link_share.py") return ACCEPTED;
    n += 1;
    return n === 1 ? { stdout: { type: "error", error: "device disconnected" }, code: 1 } : { stdout: { type: "ready" }, hang: true };
  });
  const conn = "serial:/dev/ttyUSB3:57600";
  await h.call("POST", "/api/mavlink/link-share/start", { role: "admin", body: { connectionString: conn } });
  for (let i = 0; i < 400 && n < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(n, 2, "restarted after about 2 s");
  await waitReady(conn);
  const st = (await h.call("GET", "/api/mavlink/link-share", { role: "admin" })).json.shares.find((s: any) => s.connectionString === conn);
  assert.equal(st.restarts, 1);
  await h.call("POST", "/api/mavlink/link-share/stop", { role: "admin", body: { connectionString: conn } });
});
