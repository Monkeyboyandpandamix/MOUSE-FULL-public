/**
 * connectionIdentity(): one key per physical link, whatever spelling of the
 * connection string a client sends. Per-link safety state (the command lease,
 * manual-control preemption) is keyed by it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { connectionIdentity } from "../../server/mavlinkConnection";
import { trackManualOneShot, preemptManualControl, __resetManualPreemptionForTests } from "../../server/services/manualPreemption";
import { EventEmitter } from "node:events";

test("equivalent spellings of one link have one identity", () => {
  const groups: string[][] = [
    ["udp:10.20.30.40:14550", "udpout:10.20.30.40:14550", " udpout:10.20.30.40:14550 "],
    ["/dev/ttyACM0", "/dev/ttyACM0,115200", "/dev/ttyACM0:57600", "serial:/dev/ttyACM0", "serial:/dev/ttyACM0:57600"],
    ["COM3", "com3", "COM3:57600", "serial:COM3:115200"],
    ["tcp:localhost:5760", "tcp:LOCALHOST:5760", "tcp:127.0.0.1:5760"],
    ["udp:0.0.0.0:14550", "udpin:0.0.0.0:14550"],
  ];
  for (const g of groups) {
    const ids = new Set(g.map(connectionIdentity));
    assert.equal(ids.size, 1, `${g.join(" | ")} -> ${[...ids].join(" | ")}`);
  }
});

test("different links keep different identities", () => {
  const distinct = [
    "udpout:10.20.30.40:14550",
    "udpout:10.20.30.40:14551",
    "udpout:10.20.30.41:14550",
    "tcp:10.20.30.40:14550",
    "/dev/ttyACM0",
    "/dev/ttyACM1",
    "COM3",
    "COM4",
  ];
  assert.equal(new Set(distinct.map(connectionIdentity)).size, distinct.length);
});

test("an invalid or empty string is its own trimmed self", () => {
  assert.equal(connectionIdentity(""), "");
  assert.equal(connectionIdentity("  "), "");
  assert.equal(connectionIdentity(" tcp:8.8.8.8:5760 "), "tcp:8.8.8.8:5760");
});

test("a command preempts manual control running on another spelling of the same link (RI-S5b)", () => {
  __resetManualPreemptionForTests();
  const child: any = new EventEmitter();
  const kills: string[] = [];
  child.kill = (sig: string) => { kills.push(sig); return true; };
  trackManualOneShot("/dev/ttyACM0", child);
  assert.equal(preemptManualControl("/dev/ttyACM0,115200"), 1);
  assert.deepEqual(kills, ["SIGTERM"]);
  __resetManualPreemptionForTests();
});
