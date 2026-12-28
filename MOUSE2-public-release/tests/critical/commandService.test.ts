import test from "node:test";
import assert from "node:assert/strict";
import { CommandService } from "../../server/commandService";

test("CommandService transitions to acked on successful acknowledged execution", async () => {
  const service = new CommandService();
  const command = await service.dispatchAndWait(
    {
      type: "arm",
      payload: {},
      requestedBy: { userId: "u1", role: "operator", name: "Op" },
      timeoutMs: 5000,
    },
    async () => ({ ok: true, acknowledged: true, result: { ack: 0 } }),
  );

  assert.equal(command.status, "acked");
  assert.ok(command.sentAt);
  assert.ok(command.ackedAt);
  assert.equal(command.history[0].status, "queued");
  assert.equal(command.history[1].status, "sent");
  assert.equal(command.history[2].status, "acked");
});

test("CommandService transitions to failed when executor returns failure", async () => {
  const service = new CommandService();
  const command = await service.dispatchAndWait(
    {
      type: "rtl",
      payload: {},
      requestedBy: { userId: "u2", role: "operator", name: "Op2" },
      timeoutMs: 5000,
    },
    async () => ({ ok: false, acknowledged: false, error: "boom" }),
  );

  assert.equal(command.status, "failed");
  assert.equal(command.error, "boom");
  assert.ok(command.failedAt);
});

test("CommandService transitions to timed_out when execution exceeds timeout", async () => {
  const service = new CommandService();
  const command = await service.dispatchAndWait(
    {
      type: "land",
      payload: {},
      requestedBy: { userId: "u3", role: "operator", name: "Op3" },
      timeoutMs: 500,
    },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { ok: true, acknowledged: true };
    },
  );

  assert.equal(command.status, "timed_out");
  assert.ok(command.timedOutAt);
});

test("a command that answers after its timeout records the late outcome (CMD-LATE)", async () => {
  const service = new CommandService();
  const command = await service.dispatchAndWait(
    { type: "arm", payload: {}, requestedBy: { userId: "u4", role: "operator", name: "Op4" }, timeoutMs: 500 },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      return { ok: true, acknowledged: true, result: { ack: 0 } };
    },
  );
  assert.equal(command.status, "timed_out");
  assert.match(command.error || "", /may still carry it out/);
  const settled = await service.settled(command.id, 5000);
  assert.equal(settled?.status, "acked");
  assert.equal(settled?.error, undefined);
  assert.deepEqual(settled?.result, { ack: 0 });
  assert.match(settled?.history.at(-1)?.note || "", /late answer/);
  // Already settled: answers at once.
  assert.equal((await service.settled(command.id, 0))?.status, "acked");
});

test("a late failure and a late throw are recorded as failed", async () => {
  const service = new CommandService();
  const failed = await service.dispatchAndWait(
    { type: "arm", payload: {}, requestedBy: { userId: "u5", role: "operator", name: "Op5" }, timeoutMs: 500 },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { ok: false, error: "denied" };
    },
  );
  assert.equal((await service.settled(failed.id, 5000))?.status, "failed");
  assert.match(failed.error || "", /denied/);

  const thrown = await service.dispatchAndWait(
    { type: "arm", payload: {}, requestedBy: { userId: "u5", role: "operator", name: "Op5" }, timeoutMs: 500 },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      throw new Error("bridge crashed");
    },
  );
  const s = await service.settled(thrown.id, 5000);
  assert.equal(s?.status, "failed");
  assert.match(s?.error || "", /bridge crashed/);
});

test("settled() gives up after maxWaitMs and returns the record as it is", async () => {
  // The service's timers are unref'd so they never keep a server process
  // alive. With a command that never answers, nothing else would hold this
  // test's event loop open, and Node would end the test before the timeout.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const service = new CommandService();
    const command = await service.dispatchAndWait(
      { type: "arm", payload: {}, requestedBy: { userId: "u6", role: "operator", name: "Op6" }, timeoutMs: 500 },
      () => new Promise(() => {}),
    );
    const s = await service.settled(command.id, 100);
    assert.equal(s?.status, "timed_out");
    assert.equal(await service.settled("no-such-id", 10), null);
  } finally {
    clearInterval(keepAlive);
  }
});
