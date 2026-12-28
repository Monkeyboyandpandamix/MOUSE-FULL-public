import test from "node:test";
import assert from "node:assert/strict";
import { validateConnectionString, validateConnectionArgs, isSerialDevicePath } from "../../server/mavlinkConnection";
import { safeSpawn } from "../../server/bridge";

const LOCALS = new Set(["0.0.0.0", "127.0.0.1", "::", "::1", "localhost", "192.168.1.50"]);
const v = (s: string) => validateConnectionString(s, LOCALS);

test("RI-S9: serial forms accepted", () => {
  for (const ok of ["serial:/dev/ttyACM0:57600", "/dev/ttyUSB0", "/dev/ttyACM0,115200", "COM3", "COM12:57600", "/dev/cu.usbmodem14101", "/dev/serial/by-id/usb-CubePilot_CubeOrange+_0-if00", "serial:/dev/ttyAMA0:921600"]) {
    assert.equal(v(ok), ok, ok);
  }
});

test("RI-S9: files, other devices and odd bauds are refused", () => {
  for (const bad of ["/etc/passwd", "/dev/sda", "/dev/tty/../sda", "serial:/etc/shadow:57600", "/dev/ttyACM0,12345", "logs/flight.tlog", "", "udp:1.2.3.4:x", "file:/x", "/dev/tty\nACM0"]) {
    assert.throws(() => v(bad), undefined, JSON.stringify(bad));
  }
});

test("RI-S9: network forms: local listeners, private peers, udp->udpout normalization", () => {
  assert.equal(v("udp:0.0.0.0:14550"), "udp:0.0.0.0:14550");
  assert.equal(v("udpin:192.168.1.50:14550"), "udpin:192.168.1.50:14550");
  assert.equal(v("udp:10.42.0.1:14550"), "udpout:10.42.0.1:14550", "UI's udp:<drone> becomes udpout");
  assert.equal(v("tcp:127.0.0.1:5760"), "tcp:127.0.0.1:5760");
  assert.equal(v("udpout:192.168.1.100:14550"), "udpout:192.168.1.100:14550");
  for (const bad of ["tcp:8.8.8.8:5760", "udpout:example.com:14550", "udpin:10.9.9.9:14550", "tcp:192.168.1.2:70000", "udpout:0.0.0.0:14550", "ftp:1.2.3.4:21"]) {
    assert.throws(() => v(bad), undefined, bad);
  }
});

test("RI-S9: MOUSE_MAVLINK_ALLOWED_HOSTS opens specific remote hosts", () => {
  process.env.MOUSE_MAVLINK_ALLOWED_HOSTS = "relay.example.org";
  try {
    assert.equal(v("tcp:relay.example.org:5760"), "tcp:relay.example.org:5760");
    assert.throws(() => v("tcp:other.example.org:5760"));
  } finally {
    delete process.env.MOUSE_MAVLINK_ALLOWED_HOSTS;
  }
});

test("RI-S9: --connection args validated in place", () => {
  assert.deepEqual(validateConnectionArgs(["x.py", "--connection", "udp:10.0.0.2:14550", "--timeout", "8"]), ["x.py", "--connection", "udpout:10.0.0.2:14550", "--timeout", "8"]);
  assert.throws(() => validateConnectionArgs(["x.py", "--connection=/etc/passwd"]));
});

test("RI-S9: safeSpawn refuses a bad connection without starting a process", async () => {
  const child = safeSpawn("python3", ["/srv/scripts/mavlink_mission.py", "download", "--connection", "/etc/passwd"]);
  let out = "";
  child.stdout.on("data", (d) => (out += d.toString()));
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 2);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.success, false);
  assert.match(parsed.error, /Invalid connection/);
});

test("RI-SEC4: serial device path check", () => {
  assert.equal(isSerialDevicePath("/dev/ttyACM0"), true);
  assert.equal(isSerialDevicePath("/Users/me/.ssh/id_rsa"), false);
  assert.equal(isSerialDevicePath("/dev/../etc/passwd"), false);
});

// ---------- RI-S10: experimental actuation interlock ----------
import { experimentalActuationAllowed } from "../../server/actuationInterlock";

test("RI-S10: ML actuation only reaches a local simulator unless the owner opts in", () => {
  assert.equal(experimentalActuationAllowed("tcp:127.0.0.1:5760", {}).allowed, true);
  assert.equal(experimentalActuationAllowed("udp:127.0.0.1:14550", {}).allowed, true);
  for (const real of ["serial:/dev/ttyACM0:57600", "/dev/ttyUSB0", "udp:10.42.0.1:14550", "udpout:192.168.1.100:14550", "udp:0.0.0.0:14550"]) {
    const r = experimentalActuationAllowed(real, {});
    assert.equal(r.allowed, false, real);
    assert.match(r.reason!, /disabled for real vehicles/);
  }
  assert.equal(experimentalActuationAllowed("serial:/dev/ttyACM0:57600", { MOUSE_ENABLE_EXPERIMENTAL_ACTUATION: "1" }).allowed, true);
  assert.equal(experimentalActuationAllowed("serial:/dev/ttyACM0:57600", { MOUSE_ENABLE_EXPERIMENTAL_ACTUATION: "true" }).allowed, false, "only the exact value 1 opts in");
  assert.equal(experimentalActuationAllowed("/etc/passwd", {}).allowed, false);
});
