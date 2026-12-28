import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  __resetManualPreemptionForTests,
  connectionFromArgs,
  preemptManualControl,
  trackManualOneShot,
} from "../../server/services/manualPreemption";

function fakeChild() {
  const c: any = new EventEmitter();
  c.signals = [] as string[];
  c.kill = (sig: string) => {
    c.signals.push(sig);
    setImmediate(() => c.emit("close"));
    return true;
  };
  return c;
}

beforeEach(() => __resetManualPreemptionForTests());

test("RI-S5b: a command stops one-shot manual control on its link only", () => {
  const a1 = fakeChild();
  const a2 = fakeChild();
  const other = fakeChild();
  trackManualOneShot("serial:/dev/ttyACM0:115200", a1);
  trackManualOneShot("serial:/dev/ttyACM0:115200", a2);
  trackManualOneShot("serial:/dev/ttyUSB1:57600", other);
  assert.equal(preemptManualControl("serial:/dev/ttyACM0:115200"), 2);
  assert.deepEqual(a1.signals, ["SIGTERM"]);
  assert.deepEqual(a2.signals, ["SIGTERM"]);
  assert.deepEqual(other.signals, [], "another vehicle's link is untouched");
  assert.equal(preemptManualControl("serial:/dev/ttyACM0:115200"), 0, "nothing left to stop");
});

test("RI-S5b: finished processes are forgotten", async () => {
  const c = fakeChild();
  trackManualOneShot("tcp:127.0.0.1:5760", c);
  c.emit("close");
  assert.equal(preemptManualControl("tcp:127.0.0.1:5760"), 0);
  assert.deepEqual(c.signals, []);
});

test("RI-S5b: the same link written two ways is one link", () => {
  const c = fakeChild();
  // validateConnectionString rewrites udp:<remote> to udpout:<remote>.
  trackManualOneShot("udp:192.168.1.50:14550", c);
  assert.equal(preemptManualControl("udpout:192.168.1.50:14550"), 1);
});

test("RI-S5b: connection is read from bridge argv", () => {
  assert.equal(connectionFromArgs(["action", "--connection", "tcp:127.0.0.1:5760", "--action", "land"]), "tcp:127.0.0.1:5760");
  assert.equal(connectionFromArgs(["action", "--connection"]), null);
  assert.equal(connectionFromArgs(["manual"]), null);
});

test("RI-S5b: one manual process per link; only the newest waiting input runs", async () => {
  const { submitManualOneShot } = await import("../../server/services/manualPreemption");
  let now = 0;
  const clock = () => now;
  const ran: string[] = [];
  const releases: Array<() => void> = [];
  const launch = (name: string) => () =>
    new Promise<string>((resolve) => {
      ran.push(name);
      releases.push(() => resolve(name));
    });
  const first = submitManualOneShot("tcp:127.0.0.1:5760", launch("a"), clock);
  assert.deepEqual(await submitManualOneShot("tcp:127.0.0.1:5760", launch("b"), clock), { queued: true, replaced: false });
  assert.deepEqual(await submitManualOneShot("tcp:127.0.0.1:5760", launch("c"), clock), { queued: true, replaced: true });
  now = 100;
  releases.shift()!();
  assert.deepEqual(await first, { queued: false, result: "a" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ran, ["a", "c"], "b was replaced by c, never sent");
  releases.shift()!();
});

test("RI-S5b: stale waiting input is dropped, and a command discards it", async () => {
  const { submitManualOneShot } = await import("../../server/services/manualPreemption");
  let now = 0;
  const clock = () => now;
  const ran: string[] = [];
  let release = () => {};
  const launch = (name: string) => () => new Promise<void>((resolve) => { ran.push(name); release = resolve; });

  const first = submitManualOneShot("serial:/dev/ttyACM0:115200", launch("a"), clock);
  await submitManualOneShot("serial:/dev/ttyACM0:115200", launch("old"), clock);
  now = 5000; // the link stayed busy past ONE_SHOT_MAX_AGE_MS
  release();
  await first;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ran, ["a"]);

  now = 6000;
  const second = submitManualOneShot("serial:/dev/ttyACM0:115200", launch("b"), clock);
  await submitManualOneShot("serial:/dev/ttyACM0:115200", launch("after-abort"), clock);
  preemptManualControl("serial:/dev/ttyACM0:115200"); // e.g. abort arrives
  release();
  await second;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ran, ["a", "b"], "input queued before the abort is not sent after it");
});
