/**
 * Remote link (REMOTE-LINK-1): the device registry, the MAVLink framer and the
 * relay hub, without the HTTP app (remoteLinkRoutes.test.ts covers that).
 * The hub runs on real sockets: a `ws` server stands in for the HTTP upgrade
 * and a `ws` client plays the companion.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { RemoteLinkStore, normalizeEnrollmentCode, parseCredential } from "../../server/remoteLink/deviceStore";
import { MavlinkFramer, MAX_FRAME_LEN } from "../../server/remoteLink/mavlinkFramer";
import { RelayHub, CLOSE_REVOKED, CLOSE_REPLACED } from "../../server/remoteLink/relayHub";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "mouse-rl-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function clock(start = Date.parse("2026-12-07T12:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

// -- store ------------------------------------------------------------------------

test("enrollment: a code is exchanged once for a credential; only hashes are stored", () => {
  const dir = tmp();
  const c = clock();
  const store = new RemoteLinkStore(dir, { now: c.now, portBase: 47100 });
  const { enrollment, code } = store.createEnrollment({ droneId: "d1", createdBy: "admin (u1)" });
  assert.equal(enrollment.state, "pending");
  assert.equal((enrollment as any).codeHash, undefined, "API view has no hash");
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{20}$/);

  const r = store.redeemEnrollment(code.toLowerCase().replace(/(.{5})/g, "$1-"), { address: "10.0.0.9" });
  assert.ok(r, "code redeemed (case and dashes forgiven)");
  assert.equal(r!.device.droneId, "d1");
  assert.equal(r!.device.localPort, 47100);
  assert.ok(parseCredential(r!.credential));
  assert.equal((r!.device as any).secretHash, undefined);

  // Reuse refused.
  assert.equal(store.redeemEnrollment(code, { address: "10.0.0.9" }), null);
  assert.equal(store.listEnrollments()[0].state, "used");

  // Nothing secret on disk: neither the code nor the credential's secret.
  const onDisk = readFileSync(path.join(dir, "remote_link.json"), "utf8");
  const audit = readFileSync(path.join(dir, "remote_link_audit.jsonl"), "utf8");
  const secret = parseCredential(r!.credential)!.secret;
  for (const text of [onDisk, audit]) {
    assert.equal(text.includes(code), false);
    assert.equal(text.includes(secret), false);
  }
  if (process.platform !== "win32") assert.equal(statSync(path.join(dir, "remote_link.json")).mode & 0o777, 0o600);
  const events = store.recentAudit().map((e) => e.event);
  assert.deepEqual(events.slice(0, 3), ["enrollment.refused", "device.enrolled", "enrollment.created"]);
});

test("enrollment: expired, cancelled and unknown codes are refused alike; ttl is bounded", () => {
  const c = clock();
  const store = new RemoteLinkStore(tmp(), { now: c.now });
  const a = store.createEnrollment({ droneId: "d1", createdBy: "x", ttlMinutes: 5 });
  c.advance(5 * 60_000);
  assert.equal(store.redeemEnrollment(a.code, { address: "a" }), null, "expired at exactly ttl");
  const b = store.createEnrollment({ droneId: "d1", createdBy: "x" });
  store.cancelEnrollment(b.enrollment.id, "x");
  assert.equal(store.redeemEnrollment(b.code, { address: "a" }), null, "cancelled");
  assert.equal(store.redeemEnrollment("00000-00000-00000-00000", { address: "a" }), null, "unknown");
  assert.equal(store.redeemEnrollment("", { address: "a" }), null);
  for (const ttlMinutes of [0, 61, 1.5, -1]) {
    assert.throws(() => store.createEnrollment({ droneId: "d1", createdBy: "x", ttlMinutes }), /ttlMinutes/);
  }
  const details = store.recentAudit().filter((e) => e.event === "enrollment.refused").map((e) => e.detail);
  assert.deepEqual(details.sort(), ["code cancelled", "code expired", "unknown code", "unknown code"].sort());
  assert.equal(normalizeEnrollmentCode(" ab-cO il "), "ABC011");
});

test("credential: checked in constant time, revoked devices refused, rotation keeps the old one until the new is used", () => {
  const store = new RemoteLinkStore(tmp(), { now: clock().now });
  const { code } = store.createEnrollment({ droneId: "d1", createdBy: "x" });
  const { credential, device } = store.redeemEnrollment(code, { address: "a" })!;
  assert.equal(store.authenticate(credential, "a")?.id, device.id);
  const p = parseCredential(credential)!;
  const wrong = `mrl1_${p.deviceId}_${"A".repeat(43)}`;
  assert.equal(store.authenticate(wrong, "a"), null);
  assert.equal(store.authenticate("Bearer junk", "a"), null);
  assert.equal(store.authenticate(`mrl1_${"0".repeat(16)}_${p.secret}`, "a"), null, "secret of another id");

  const next = store.rotate(device.id, "a");
  assert.notEqual(next, credential);
  assert.equal(store.getDevice(device.id)!.rotationPending, true);
  assert.ok(store.authenticate(credential, "a"), "old credential still works until the new one is used");
  assert.ok(store.authenticate(next, "a"), "new credential works");
  assert.equal(store.getDevice(device.id)!.rotationPending, false);
  assert.equal(store.authenticate(credential, "a"), null, "old credential retired after first use of the new one");

  store.revoke(device.id, "admin", "lost");
  assert.equal(store.authenticate(next, "a"), null, "revoked");
  assert.throws(() => store.rotate(device.id, "a"), /not found/);
  const refusals = store.recentAudit().filter((e) => e.event === "device.auth_refused").map((e) => e.detail);
  assert.ok(refusals.includes("device revoked") && refusals.includes("wrong secret") && refusals.includes("malformed credential"));
});

test("re-enrolling a drone revokes its old device and keeps the drone's local port", () => {
  const store = new RemoteLinkStore(tmp(), { now: clock().now, portBase: 47100, portCount: 2 });
  const one = store.redeemEnrollment(store.createEnrollment({ droneId: "d1", createdBy: "x" }).code, { address: "a" })!;
  const two = store.redeemEnrollment(store.createEnrollment({ droneId: "d2", createdBy: "x" }).code, { address: "a" })!;
  assert.deepEqual([one.device.localPort, two.device.localPort], [47100, 47101]);
  const again = store.redeemEnrollment(store.createEnrollment({ droneId: "d1", createdBy: "x" }).code, { address: "a" })!;
  assert.deepEqual(again.replaced, [one.device.id]);
  assert.equal(again.device.localPort, 47100);
  assert.equal(store.authenticate(one.credential, "a"), null);
  // Ports exhausted: a third drone is refused with 503.
  assert.throws(() => store.redeemEnrollment(store.createEnrollment({ droneId: "d3", createdBy: "x" }).code, { address: "a" }), /No free remote-link port/);
  // State survives a restart.
  const reloaded = new RemoteLinkStore(store.dir, { now: clock().now });
  assert.equal(reloaded.authenticate(again.credential, "a")?.id, again.device.id);
});

// -- framer ---------------------------------------------------------------------------

function v2Frame(payloadLen: number, opts: { signed?: boolean; sys?: number; msgId?: number; fill?: number } = {}): Buffer {
  const len = 10 + payloadLen + 2 + (opts.signed ? 13 : 0);
  const f = Buffer.alloc(len, opts.fill ?? 0x11);
  f[0] = 0xfd;
  f[1] = payloadLen;
  f[2] = opts.signed ? 1 : 0;
  f[3] = 0;
  f[5] = opts.sys ?? 1;
  const id = opts.msgId ?? 0;
  f[7] = id & 0xff;
  f[8] = (id >> 8) & 0xff;
  f[9] = (id >> 16) & 0xff;
  return f;
}
function v1Frame(payloadLen: number): Buffer {
  const f = Buffer.alloc(6 + payloadLen + 2, 0x22);
  f[0] = 0xfe;
  f[1] = payloadLen;
  return f;
}

test("framer: whole v1, v2 and signed v2 frames across arbitrary chunk boundaries", () => {
  const frames = [v2Frame(9), v1Frame(9), v2Frame(255, { signed: true }), v2Frame(0), v2Frame(28, { signed: true })];
  const stream = Buffer.concat(frames);
  assert.equal(v2Frame(255, { signed: true }).length, MAX_FRAME_LEN);
  for (const step of [1, 2, 7, 64, stream.length]) {
    const fr = new MavlinkFramer();
    const out: Buffer[] = [];
    for (let i = 0; i < stream.length; i += step) out.push(...fr.push(stream.subarray(i, i + step)));
    assert.deepEqual(out, frames, `chunk ${step}`);
    assert.equal(fr.pendingBytes, 0);
    assert.equal(fr.skippedBytes, 0);
  }
});

test("framer: garbage and impossible flags are skipped, then frames resume", () => {
  const fr = new MavlinkFramer();
  const bad = Buffer.from([0x00, 0x41, 0xfd, 0x05, 0x80 /* undefined incompat flag */]);
  const good = v2Frame(4);
  const out = fr.push(Buffer.concat([bad, good]));
  assert.deepEqual(out, [good]);
  assert.equal(fr.skippedBytes, bad.length);
  // A partial frame never holds more than one frame's bytes.
  fr.push(v2Frame(255).subarray(0, 200));
  assert.ok(fr.pendingBytes <= MAX_FRAME_LEN);
});

// -- hub --------------------------------------------------------------------------------

interface Rig {
  hub: RelayHub;
  wss: WebSocketServer;
  url: string;
  device: any;
  close: () => Promise<void>;
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

async function rig(opts: ConstructorParameters<typeof RelayHub>[0] = {}): Promise<Rig> {
  const hub = new RelayHub({ pingIntervalMs: 60_000, ...opts });
  const device = { id: "aaaaaaaaaaaaaaaa", droneId: "d1", localPort: await freePort() } as any;
  await hub.ensureDevice(device);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", maxPayload: 64 * 1024 });
  wss.on("connection", (ws, req) => hub.attach(device, ws, req.socket.remoteAddress || ""));
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  return {
    hub,
    wss,
    url,
    device,
    close: async () => {
      await hub.stop();
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

async function companion(url: string): Promise<{ ws: WebSocket; got: Buffer[]; closed: Promise<{ code: number; at: number }> }> {
  const ws = new WebSocket(url);
  const got: Buffer[] = [];
  ws.on("message", (d: Buffer) => got.push(Buffer.from(d)));
  const closed = new Promise<{ code: number; at: number }>((r) => ws.on("close", (code) => r({ code, at: Date.now() })));
  await new Promise<void>((r, j) => {
    ws.once("open", () => r());
    ws.once("error", j);
  });
  return { ws, got, closed };
}

async function bridge(port: number): Promise<{ sock: net.Socket; got: () => Buffer }> {
  const sock = net.connect(port, "127.0.0.1");
  const chunks: Buffer[] = [];
  sock.on("data", (d) => chunks.push(d));
  await new Promise<void>((r, j) => {
    sock.once("connect", () => r());
    sock.once("error", j);
  });
  return { sock, got: () => Buffer.concat(chunks) };
}

const until = async (cond: () => boolean, ms = 3000, what = "condition") => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("hub: frames from the drone reach every bridge; bridges' frames reach the drone whole", async () => {
  const r = await rig();
  try {
    const dev = await companion(r.url);
    await until(() => r.hub.status(r.device.id)!.connected, 3000, "session");
    const b1 = await bridge(r.device.localPort);
    const b2 = await bridge(r.device.localPort);
    await until(() => r.hub.status(r.device.id)!.localClients === 2);

    const hb = v2Frame(9, { sys: 1, msgId: 0 });
    const pos = v2Frame(28, { sys: 1, msgId: 33, signed: true });
    dev.ws.send(Buffer.concat([hb, pos.subarray(0, 10)]));
    dev.ws.send(pos.subarray(10));
    await until(() => b1.got().length === hb.length + pos.length && b2.got().length === hb.length + pos.length, 3000, "downlink");
    assert.deepEqual(b1.got(), Buffer.concat([hb, pos]));
    assert.equal(r.hub.status(r.device.id)!.vehicleSysId, 1);

    // Two bridges writing byte by byte at the same time: the drone gets whole frames, never a mix.
    const fa = v2Frame(20, { sys: 255, fill: 0xaa });
    const fb = v2Frame(20, { sys: 255, fill: 0xbb });
    for (let i = 0; i < fa.length; i++) {
      b1.sock.write(fa.subarray(i, i + 1));
      b2.sock.write(fb.subarray(i, i + 1));
      await new Promise((res) => setImmediate(res));
    }
    await until(() => Buffer.concat(dev.got).length === fa.length * 2, 3000, "uplink");
    const fr = new MavlinkFramer();
    const frames = fr.push(Buffer.concat(dev.got));
    assert.equal(frames.length, 2);
    assert.ok(frames.some((f) => f.equals(fa)) && frames.some((f) => f.equals(fb)));
    dev.ws.close();
    b1.sock.destroy();
    b2.sock.destroy();
  } finally {
    await r.close();
  }
});

test("hub: nothing is queued across an outage (a late command never reaches the vehicle)", async () => {
  const r = await rig();
  try {
    const b = await bridge(r.device.localPort);
    const cmd = v2Frame(33, { sys: 255, msgId: 76 });
    b.sock.write(cmd); // no drone connected
    await until(() => r.hub.status(r.device.id)!.counters.droppedUpNoLink === 1, 3000, "drop counted");
    const dev = await companion(r.url);
    await until(() => r.hub.status(r.device.id)!.connected);
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(dev.got.length, 0, "the frame sent during the outage was not delivered on reconnect");
    const hb = v2Frame(9, { sys: 255, msgId: 0 });
    b.sock.write(hb);
    await until(() => dev.got.length === 1);
    assert.deepEqual(dev.got[0], hb);
    dev.ws.close();
    b.sock.destroy();
  } finally {
    await r.close();
  }
});

test("hub: oversize messages close the link; over-rate data is dropped", async () => {
  const r = await rig({ maxBytesPerSecond: 4096 });
  try {
    const dev = await companion(r.url);
    await until(() => r.hub.status(r.device.id)!.connected);
    const frame = v2Frame(200);
    for (let i = 0; i < 40; i++) dev.ws.send(frame);
    await until(() => r.hub.status(r.device.id)!.counters.droppedDownRate > 0, 3000, "rate drop");

    // 64 KiB + 1: the ws server refuses it (1009, message too big).
    dev.ws.send(Buffer.alloc(64 * 1024 + 1, 0xfd));
    const { code } = await dev.closed;
    assert.equal(code, 1009);
    await until(() => !r.hub.status(r.device.id)!.connected, 3000, "session ended");
  } finally {
    await r.close();
  }
});

test("hub: a bridge that stops reading loses whole frames; the others keep theirs", async () => {
  const r = await rig({ maxBytesPerSecond: 1e12, clientBufferLimit: 1024 });
  try {
    const dev = await companion(r.url);
    await until(() => r.hub.status(r.device.id)!.connected);
    const slow = net.connect(r.device.localPort, "127.0.0.1");
    await new Promise<void>((res) => slow.once("connect", () => res()));
    slow.pause();
    const fast = await bridge(r.device.localPort);
    await until(() => r.hub.status(r.device.id)!.localClients === 2);
    const big = v2Frame(255);
    const batch = Buffer.concat(Array(200).fill(big)); // ~58 KB per message
    let sent = 0;
    const deadline = Date.now() + 20_000;
    while (r.hub.status(r.device.id)!.counters.droppedDownBackpressure === 0 && Date.now() < deadline) {
      dev.ws.send(batch);
      sent += 200;
      await new Promise((res) => setTimeout(res, 5));
    }
    assert.ok(r.hub.status(r.device.id)!.counters.droppedDownBackpressure > 0, "backpressure drop counted");
    // The reading bridge got every frame, whole.
    await until(() => fast.got().length === sent * big.length, 20_000, "fast bridge caught up");
    const frames = new MavlinkFramer().push(fast.got());
    assert.equal(frames.length, sent);
    slow.destroy();
    fast.sock.destroy();
    dev.ws.close();
  } finally {
    await r.close();
  }
});

test("hub: revoking drops the drone at once and closes the local port; a newer connection replaces an older one", async () => {
  const r = await rig();
  try {
    const first = await companion(r.url);
    await until(() => r.hub.status(r.device.id)!.connected);
    const second = await companion(r.url);
    assert.equal((await first.closed).code, CLOSE_REPLACED);
    await until(() => r.hub.status(r.device.id)!.connected);

    const b = await bridge(r.device.localPort);
    const bridgeClosed = new Promise<void>((res) => b.sock.on("close", () => res()));
    const t0 = Date.now();
    await r.hub.removeDevice(r.device.id);
    const { code, at } = await second.closed;
    assert.equal(code, CLOSE_REVOKED);
    assert.ok(at - t0 < 1000, `closed ${at - t0} ms after revocation`);
    await bridgeClosed;
    await assert.rejects(bridge(r.device.localPort), /ECONNREFUSED/);
    assert.equal(r.hub.status(r.device.id), null);
  } finally {
    await r.close();
  }
});

test("hub: a drone that stops answering pings is dropped", async () => {
  const r = await rig({ pingIntervalMs: 100 });
  try {
    // A raw TCP client that completes the WebSocket handshake and then goes silent (no pongs).
    const port = Number(new URL(r.url).port);
    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((res) => sock.once("connect", () => res()));
    sock.write(
      "GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
    );
    await until(() => r.hub.status(r.device.id)!.connected, 3000, "session");
    await until(() => !r.hub.status(r.device.id)!.connected, 3000, "dropped after a missed pong");
    assert.equal(r.hub.status(r.device.id)!.lastDisconnectReason, "no pong");
    sock.destroy();
  } finally {
    await r.close();
  }
});
