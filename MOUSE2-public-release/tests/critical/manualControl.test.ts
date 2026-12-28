import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  supportsPersistentSession,
  sendManualSetpoint,
  stopManualSession,
  activeManualSessions,
  __setManualSpawnForTests,
} from "../../server/services/manualControlSession";
import { bridgeTimeoutFor } from "../../server/bridge";

function fakeBridge(readyLine = '{"success": true, "ready": true}\n') {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.signalCode = "SIGKILL";
    child.emit("close", null, "SIGKILL");
  };
  const written: string[] = [];
  child.stdin.on("data", (d: Buffer) => written.push(...d.toString().split("\n").filter(Boolean)));
  setImmediate(() => child.stdout.write(readyLine));
  return { child, written };
}

test("RI-S5: only shareable udpout links get a persistent session", () => {
  assert.equal(supportsPersistentSession("udpout:10.42.0.1:14550"), true);
  assert.equal(supportsPersistentSession("udp:10.42.0.1:14550"), true, "normalized to udpout");
  assert.equal(supportsPersistentSession("serial:/dev/ttyACM0:57600"), false, "serial port is exclusive");
  assert.equal(supportsPersistentSession("udp:0.0.0.0:14550"), false, "listener is exclusive");
  assert.equal(supportsPersistentSession("tcp:127.0.0.1:5760"), false);
  assert.equal(supportsPersistentSession("/etc/passwd"), false);
});

test("RI-S5: one process per link; setpoints streamed as JSON lines", async () => {
  const spawned: any[] = [];
  __setManualSpawnForTests(((_cmd: string, args: string[]) => {
    const b = fakeBridge();
    spawned.push({ args, ...b });
    return b.child;
  }) as any);
  try {
    await sendManualSetpoint("udpout:10.42.0.1:14550", { x: 100, y: -50, z: 600, r: 0, buttons: 0, ttlMs: 500 });
    await sendManualSetpoint("udpout:10.42.0.1:14550", { x: 0, y: 0, z: 500, r: 20, buttons: 0, ttlMs: 500 });
    await new Promise((r) => setImmediate(r));
    assert.equal(spawned.length, 1, "the link is reused");
    assert.deepEqual(spawned[0].args.slice(1, 4), ["manual-session", "--connection", "udpout:10.42.0.1:14550"]);
    const lines = spawned[0].written.map((l: string) => JSON.parse(l));
    assert.deepEqual(lines[0], { x: 100, y: -50, z: 600, r: 0, buttons: 0, ttl_ms: 500 });
    assert.equal(lines[1].r, 20);
    stopManualSession("udpout:10.42.0.1:14550");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(JSON.parse(spawned[0].written.at(-1)), { stop: true });
    assert.deepEqual(activeManualSessions(), []);
  } finally {
    __setManualSpawnForTests(null);
  }
});

test("RI-S5: a link that fails to come up reports the bridge error", async () => {
  __setManualSpawnForTests((() => fakeBridge('{"success": false, "error": "no heartbeat"}\n').child) as any);
  try {
    await assert.rejects(sendManualSetpoint("udpout:10.42.0.2:14550", { x: 0, y: 0, z: 500, r: 0, buttons: 0, ttlMs: 300 }), /no heartbeat/);
  } finally {
    stopManualSession("udpout:10.42.0.2:14550");
    __setManualSpawnForTests(null);
  }
});

test("RI-S5: the session bridge is not killed by the one-shot deadline", () => {
  assert.equal(bridgeTimeoutFor(["/x/mavlink_vehicle_control.py", "manual-session"]), null);
  assert.equal(bridgeTimeoutFor(["/x/mavlink_vehicle_control.py", "manual"]), 60_000);
});
