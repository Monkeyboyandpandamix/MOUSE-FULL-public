import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { sendManualSetpoint, activeManualSessions, stopManualSession, __setManualSpawnForTests } from "../../server/services/manualControlSession";
import { followStartSchema, startGroundFollow, followSessionFor, stopAllFollow, __setFollowDepsForTests } from "../../server/services/followService";
import { parseSupervisorStart, startSupervisor, supervisorSessionFor, __setSupervisorDepsForTests } from "../../server/services/stabilizationSupervisor";
import { restartBridgesAfterKeyChange, KEY_CHANGED_REASON } from "../../server/services/keyChangeRestart";

function fakeChild(readyLine: string | null) {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.written = [] as string[];
  child.stdin.on("data", (d: Buffer) => {
    for (const line of d.toString().split("\n").filter(Boolean)) {
      child.written.push(line);
      // The real bridges exit on a stop request.
      if (/"stop"/.test(line) && child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit("close", 0, null));
      }
    }
  });
  child.kill = (sig = "SIGTERM") => {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    child.signalCode = sig;
    setImmediate(() => child.emit("close", null, sig));
    return true;
  };
  if (readyLine) setImmediate(() => child.stdout.write(readyLine));
  return child;
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test("RI-S9b: a key change restarts manual control and stops follow and the supervisor on that link only", async () => {
  const ROTATED = "udpout:10.42.0.1:14550";
  const OTHER = "udpout:10.42.0.2:14550";
  const manual: any[] = [];
  __setManualSpawnForTests(((_c: string, args: string[]) => {
    const ch = fakeChild('{"success": true, "ready": true}\n');
    manual.push({ args, ch });
    return ch;
  }) as any);
  __setFollowDepsForTests({ spawn: (() => fakeChild(null)) as any });
  __setSupervisorDepsForTests({ spawn: (() => fakeChild(null)) as any });
  const user = { userId: "u1" };
  const broadcast = () => {};
  try {
    const sp = { x: 0, y: 0, z: 500, r: 0, buttons: 0, ttlMs: 500 };
    await sendManualSetpoint(ROTATED, sp);
    await sendManualSetpoint(OTHER, sp);
    startGroundFollow({ req: followStartSchema.parse({ connectionString: ROTATED, droneId: "d1" }), connectionString: ROTATED, fence: null, user, broadcast });
    startGroundFollow({ req: followStartSchema.parse({ connectionString: OTHER, droneId: "d2" }), connectionString: OTHER, fence: null, user, broadcast });
    startSupervisor({ req: parseSupervisorStart({ connectionString: ROTATED, droneId: "d1" }), user, broadcast });

    const out = restartBridgesAfterKeyChange([ROTATED]);
    await tick();

    assert.equal(out.manualControlClosed, 1);
    assert.deepEqual(out.stoppedFollow, ["d1"]);
    assert.deepEqual(out.stoppedSupervisor, ["d1"]);
    assert.deepEqual(activeManualSessions(), [OTHER], "the other link's manual session is untouched");
    assert.equal(followSessionFor(ROTATED)?.running, false);
    assert.equal(followSessionFor(ROTATED)?.reason, KEY_CHANGED_REASON);
    assert.equal(followSessionFor(OTHER)?.running, true, "follow on another link keeps running");
    assert.equal(supervisorSessionFor(ROTATED)?.running, false);
    assert.equal(supervisorSessionFor(ROTATED)?.reason, KEY_CHANGED_REASON);

    // The next stick input opens a new session, which gets the new key when it starts.
    await sendManualSetpoint(ROTATED, sp);
    assert.equal(manual.filter((m) => m.args.includes(ROTATED)).length, 2);
  } finally {
    stopManualSession(ROTATED);
    stopManualSession(OTHER);
    stopAllFollow();
    await tick();
    __setManualSpawnForTests(null);
    __setFollowDepsForTests({ spawn: null });
    __setSupervisorDepsForTests({ spawn: null });
  }
});

test("RI-S9b: nothing running means nothing to restart", () => {
  const out = restartBridgesAfterKeyChange(["udpout:10.42.0.9:14550"]);
  assert.deepEqual(out, { streams: [], manualControlClosed: 0, stoppedFollow: [], stoppedSupervisor: [] });
});
