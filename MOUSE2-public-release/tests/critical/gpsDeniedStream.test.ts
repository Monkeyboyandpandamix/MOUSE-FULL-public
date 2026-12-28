import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  streamArgs,
  startTelemetryStream,
  stopAllTelemetryStreams,
  telemetryStreamStatus,
  __setTelemetryStreamDepsForTests,
} from "../../server/services/telemetryStream";

test("telemetry stream: GPS-denied events are relayed, auto-switch flag follows the env", async () => {
  assert.deepEqual(streamArgs("tcp:x", {}), ["--connection", "tcp:x", "--auto-ekf-source"]);
  assert.deepEqual(streamArgs("tcp:x", { MOUSE_GPS_DENIED_AUTO_SWITCH: "0" }), ["--connection", "tcp:x"]);
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => setImmediate(() => child.emit("close"));
  __setTelemetryStreamDepsForTests({ spawn: (() => child) as any, enforce: (async () => {}) as any });
  const sent: Array<[string, any]> = [];
  try {
    startTelemetryStream({ droneId: "d1", connectionString: "tcp:127.0.0.1:5763", broadcast: (t, d) => sent.push([t, d]) });
    child.stdout.write('{"type":"nav_event","event":"switched","message":"EKF source set 2 active (GPS lost)","severity":"warning","set":2}\n');
    await new Promise((r) => setImmediate(r));
    const ev = sent.find(([t]) => t === "gps_denied_event");
    assert.ok(ev, "event broadcast");
    assert.equal(ev![1].droneId, "d1");
    assert.equal(ev![1].set, 2);
    assert.equal(telemetryStreamStatus()[0].lastNavEvent?.event, "switched");
    assert.ok(!sent.some(([t]) => t === "telemetry"), "a nav event is not a telemetry row");
  } finally {
    stopAllTelemetryStreams();
    __setTelemetryStreamDepsForTests({ spawn: null, enforce: null });
  }
});
