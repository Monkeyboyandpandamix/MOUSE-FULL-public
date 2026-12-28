import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  checkStreamLink,
  startTelemetryStream,
  stopTelemetryStream,
  stopAllTelemetryStreams,
  telemetryStreamStatus,
  parseTelemetryStreamsEnv,
  TelemetryStreamError,
  __setTelemetryStreamDepsForTests,
} from "../../server/services/telemetryStream";
import { apiPermissionForRequest } from "../../server/routes/middleware";

function fakeChild() {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit("close", null, "SIGTERM"));
  };
  return child;
}

const tick = () => new Promise((r) => setImmediate(r));

test("RI-GEO-FEED: the stream may not hold an exclusive command link", () => {
  assert.throws(() => checkStreamLink("tcp:127.0.0.1:5760", "tcp:127.0.0.1:5760"), TelemetryStreamError);
  assert.throws(() => checkStreamLink("serial:/dev/ttyACM0:57600", "serial:/dev/ttyACM0:57600"), TelemetryStreamError);
  assert.equal(checkStreamLink("tcp:127.0.0.1:5763", "tcp:127.0.0.1:5760"), "tcp:127.0.0.1:5763");
  assert.equal(checkStreamLink("udp:10.0.0.5:14550", "udpout:10.0.0.5:14550"), "udpout:10.0.0.5:14550", "shareable udpout");
  assert.throws(() => checkStreamLink("/etc/passwd", null), TelemetryStreamError, "validated like every connection");
});

test("RI-GEO-FEED: rows are broadcast and checked against the geofence with relative altitude", async () => {
  const children: any[] = [];
  const checks: any[] = [];
  __setTelemetryStreamDepsForTests({
    spawn: ((_cmd: string, args: readonly string[]) => {
      assert.ok(String(args[0]).endsWith("mavlink_telemetry_stream.py"));
      const c = fakeChild();
      children.push(c);
      return c;
    }) as any,
    enforce: (async (opts: any) => void checks.push(opts)) as any,
  });
  const sent: Array<[string, any]> = [];
  try {
    startTelemetryStream({ droneId: "d1", connectionString: "tcp:127.0.0.1:5763", commandConnectionString: "tcp:127.0.0.1:5760", broadcast: (t, d) => sent.push([t, d]) });
    const c = children[0];
    c.stdout.write('{"type":"ready","system":1}\n');
    c.stdout.write('{"type":"telemetry","latitude":-35.36,"longitude":149.16,"altitude":599.1,"relativeAltitude":15.2,"roll":-10.5,"pitch":1,"yaw":90,"armed":true}\n');
    c.stdout.write('{"type":"telemetry","latitude":null,"longitude":149.16}\nnot json\n');
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], "telemetry");
    assert.equal(sent[0][1].droneId, "d1");
    assert.equal(sent[0][1].roll, -10.5);
    assert.equal(checks.length, 1);
    assert.deepEqual(checks[0].position, { lat: -35.36, lng: 149.16, altitude: 15.2 });
    assert.equal(checks[0].canDispatchActions, true);
    c.stdout.write('{"type":"error","error":"no heartbeat for 5 s"}\n');
    await tick();
    const st = telemetryStreamStatus().find((x) => x.droneId === "d1")!;
    assert.equal(st.rows, 1);
    assert.equal(st.lastError, "no heartbeat for 5 s");
    // A stopped stream is not restarted.
    assert.equal(stopTelemetryStream("d1"), true);
    await tick();
    assert.equal(children[0].killed, true);
    assert.equal(telemetryStreamStatus().length, 0);
  } finally {
    stopAllTelemetryStreams();
    __setTelemetryStreamDepsForTests({ spawn: null, enforce: null });
  }
});

test("RI-GEO-FEED: a stream whose process exits is restarted with backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children: any[] = [];
  __setTelemetryStreamDepsForTests({ spawn: (() => { const c = fakeChild(); children.push(c); return c; }) as any, enforce: (async () => {}) as any });
  try {
    startTelemetryStream({ droneId: "d2", connectionString: "udpout:10.0.0.5:14550", broadcast: () => {} });
    children[0].emit("close", 1, null);
    assert.equal(children.length, 1);
    t.mock.timers.tick(2_000);
    assert.equal(children.length, 2, "restarted after 2 s");
    assert.equal(telemetryStreamStatus()[0].restarts, 1);
    children[1].emit("close", 1, null);
    t.mock.timers.tick(2_000);
    assert.equal(children.length, 2, "second restart waits longer");
    t.mock.timers.tick(2_000);
    assert.equal(children.length, 3);
  } finally {
    stopAllTelemetryStreams();
    __setTelemetryStreamDepsForTests({ spawn: null, enforce: null });
  }
});

test("RI-GEO-FEED: env format and permissions", () => {
  assert.deepEqual(parseTelemetryStreamsEnv("a=tcp:127.0.0.1:5763; b = udpout:10.0.0.5:14550 ;bad;=x"), [
    { droneId: "a", connectionString: "tcp:127.0.0.1:5763" },
    { droneId: "b", connectionString: "udpout:10.0.0.5:14550" },
  ]);
  assert.equal(apiPermissionForRequest("/api/telemetry/streams", "GET"), "view_telemetry");
  assert.equal(apiPermissionForRequest("/api/telemetry/streams", "POST"), "flight_control");
  assert.equal(apiPermissionForRequest("/api/telemetry/streams/d1", "DELETE"), "flight_control");
});
