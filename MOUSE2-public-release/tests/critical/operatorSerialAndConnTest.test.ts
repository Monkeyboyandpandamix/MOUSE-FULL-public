/**
 * Honest hardware checks (server/routes/operator.ts):
 *
 * - GET /api/serial-ports lists serial device files on the server machine and
 *   never claims a flight controller was found.
 * - POST /api/connections/test reports what it actually checked (`probe`) and
 *   whether the device answered (`verified`); settings-only results say the
 *   device was not probed.
 *
 * The TCP probe only reaches a listener this test opens on 127.0.0.1.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { existsSync } from "node:fs";
import { useRouteHarness } from "./support/routeHarness";

const h = useRouteHarness();

const NOT_PROBED = /Configuration accepted; the device was not probed/;

async function connTest(body: unknown, role: "operator" | "viewer" = "operator") {
  return h.call("POST", "/api/connections/test", { role, body });
}

// ---- Serial port listing ----

test("serial ports: needs a session and system_settings", async () => {
  assert.equal((await h.call("GET", "/api/serial-ports")).status, 401);
  assert.equal((await h.call("GET", "/api/serial-ports", { role: "viewer" })).status, 403);
});

test("serial ports: lists only serial device paths and does not name what is attached", async () => {
  const r = await h.call("GET", "/api/serial-ports", { role: "operator" });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.ok(Array.isArray(r.json.ports));
  const { isSerialDevicePath } = await import("../../server/mavlinkConnection");
  for (const p of r.json.ports) {
    assert.ok(isSerialDevicePath(p.path), p.path);
    assert.equal(p.path, `/dev/${p.name}`);
  }
  assert.doesNotMatch(r.text, /flight controller (found|detected)/i);
});

test("listSerialPorts: picks the flight-controller-style devices out of /dev", async () => {
  const { listSerialPorts } = await import("../../server/routes/operator");
  const dev = [
    "ttyACM0", "ttyUSB1", "ttyAMA0", "serial0", "serial1", "serial2",
    "cu.usbmodem14101", "cu.usbserial-A10K", "cu.SLAB_USBtoUART",
    "tty", "tty0", "ttyS0", "console", "null", "sda1", "cu.Bluetooth-Incoming-Port", "tty.usbmodem14101",
  ];
  const r = await listSerialPorts("linux", async (dir) => {
    assert.equal(dir, "/dev");
    return dev;
  });
  assert.equal(r.success, true);
  assert.deepEqual(
    r.ports.map((p) => p.name),
    ["cu.SLAB_USBtoUART", "cu.usbmodem14101", "cu.usbserial-A10K", "serial0", "serial1", "ttyACM0", "ttyAMA0", "ttyUSB1"],
  );
  assert.ok(r.ports.every((p) => p.path === `/dev/${p.name}`));
  assert.match(r.note ?? "", /what is attached to them is unknown/);

  const none = await listSerialPorts("darwin", async () => ["null", "random"]);
  assert.equal(none.success, true);
  assert.deepEqual(none.ports, []);
});

test("listSerialPorts: Windows returns no ports and says why; a /dev read error is reported", async () => {
  const { listSerialPorts } = await import("../../server/routes/operator");
  let read = false;
  const win = await listSerialPorts("win32", async () => {
    read = true;
    return ["ttyACM0"];
  });
  assert.equal(read, false, "/dev is not read on Windows");
  assert.equal(win.success, true);
  assert.deepEqual(win.ports, []);
  assert.match(win.note ?? "", /Windows/);

  const broken = await listSerialPorts("linux", async () => {
    throw new Error("EACCES");
  });
  assert.equal(broken.success, false);
  assert.deepEqual(broken.ports, []);
  assert.match(broken.error ?? "", /EACCES/);
});

// ---- Connection test honesty ----

test("connection test: settings-only results are not reported as verified", async () => {
  const gps = await connTest({ device: "gps" });
  assert.equal(gps.json.success, true, "success keeps its old meaning for callers");
  assert.equal(gps.json.verified, false);
  assert.equal(gps.json.probe, "none");
  assert.match(gps.json.message, NOT_PROBED);
  assert.doesNotMatch(gps.json.message, /connect(ed|ion successful)/i);

  const lidar = await connTest({ device: "lidar", settings: { lidarAddress: "0x10" } });
  assert.equal(lidar.json.verified, false);
  assert.equal(lidar.json.probe, "none");
  assert.match(lidar.json.message, NOT_PROBED);
  assert.match(lidar.json.message, /0x10/);

  const can = await connTest({ device: "fc", settings: { connectionType: "can", canBusId: "2" } });
  assert.equal(can.json.verified, false);
  assert.equal(can.json.probe, "none");
  assert.match(can.json.message, NOT_PROBED);
  assert.match(can.json.message, /Bus 2/);

  const other = await connTest({ device: "fc", settings: { connectionType: "udp" } });
  assert.equal(other.json.verified, false);
  assert.match(other.json.message, NOT_PROBED);

  const skip = await connTest({ device: "camera", settings: { connectionType: "usb" } });
  assert.equal(skip.json.verified, false);
  assert.equal(skip.json.probe, "none");
  assert.match(skip.json.message, /skipped/);
  assert.match(skip.json.message, /not probed/);
});

test("connection test: failures carry verified:false and what was tried", async () => {
  const off = await connTest({ device: "gps", settings: { gpsEnabled: false } });
  assert.equal(off.json.success, false);
  assert.equal(off.json.verified, false);
  assert.equal(off.json.probe, "none");

  const missing = await connTest({ device: "fc", settings: { connectionType: "usb", fcPort: "/dev/ttyNOSUCH9" } });
  assert.equal(missing.json.success, false);
  assert.equal(missing.json.verified, false);
  assert.equal(missing.json.probe, "device-node");
});

test("connection test: a present serial device is not reported as a tested flight controller", async (t) => {
  // Any serial device file that exists on this machine will do; skip when none does.
  const port = ["/dev/ttyS0", "/dev/tty0", "/dev/ttyACM0", "/dev/ttyUSB0", "/dev/cu.Bluetooth-Incoming-Port"].find((p) => existsSync(p));
  if (!port) return t.skip("no serial device file on this machine");
  const r = await connTest({ device: "fc", settings: { connectionType: "usb", fcPort: port } });
  assert.equal(r.json.success, true);
  assert.equal(r.json.verified, false);
  assert.equal(r.json.probe, "device-node");
  assert.match(r.json.message, /is present; the flight controller itself was not probed/);
});

test("connection test: a TCP probe that connects is verified; one that cannot is not", async () => {
  const server = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const open = (server.address() as net.AddressInfo).port;
  const settings = { connectionType: "wifi", droneIp: "127.0.0.1", telemetryPort: open };
  try {
    const up = await connTest({ device: "camera", settings });
    assert.equal(up.json.success, true);
    assert.equal(up.json.verified, true);
    assert.equal(up.json.probe, "tcp-connect");
    assert.equal(up.json.simulated, false, "a real probe is not simulated");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  const down = await connTest({ device: "camera", settings });
  assert.equal(down.json.success, false);
  assert.equal(down.json.verified, false);
  assert.equal(down.json.probe, "tcp-connect");
});

test("connection test in production off onboard hardware: unprobed is a fail, a real probe still passes", async (t) => {
  if (process.env.DEVICE_ROLE === "ONBOARD" || existsSync("/sys/firmware/devicetree/base/model")) {
    return t.skip("running on onboard hardware");
  }
  const server = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const open = (server.address() as net.AddressInfo).port;
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const gps = await connTest({ device: "gps" });
    assert.equal(gps.json.success, false);
    assert.equal(gps.json.verified, false);
    assert.match(gps.json.error, /not probed/);

    const cam = await connTest({ device: "camera", settings: { connectionType: "wifi", droneIp: "127.0.0.1", telemetryPort: open } });
    assert.equal(cam.json.success, true);
    assert.equal(cam.json.verified, true);
  } finally {
    process.env.NODE_ENV = prev;
    await new Promise<void>((r) => server.close(() => r()));
  }
});
