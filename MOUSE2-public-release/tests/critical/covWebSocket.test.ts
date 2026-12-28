/**
 * The /ws event socket (server/routes.ts): deny-by-default authentication,
 * per-permission event filtering, private delivery of direct messages, and
 * live revocation or role change of an authenticated socket.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { useRouteHarness } from "./support/routeHarness";

const h = useRouteHarness();

beforeEach(async () => {
  const { __resetLoginLimitsForTests } = await import("../../server/rateLimit");
  __resetLoginLimitsForTests();
});

interface Sock {
  ws: WebSocket;
  events: any[];
  next: (type: string, pred?: (e: any) => boolean, ms?: number) => Promise<any>;
  closed: Promise<{ code: number; reason: string }>;
}

async function open(): Promise<Sock> {
  const ws = new WebSocket(h.base.replace("http", "ws") + "/ws");
  const events: any[] = [];
  const waiters: Array<{ type: string; pred: (e: any) => boolean; resolve: (e: any) => void }> = [];
  ws.on("message", (raw) => {
    const e = JSON.parse(raw.toString());
    events.push(e);
    for (const w of [...waiters]) {
      if (w.type === e.type && w.pred(e)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(e);
      }
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const next = (type: string, pred: (e: any) => boolean = () => true, ms = 5000) => {
    const seen = events.find((e) => e.type === type && pred(e));
    if (seen) return Promise.resolve(seen);
    return new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), ms);
      waiters.push({ type, pred, resolve: (e) => { clearTimeout(t); resolve(e); } });
    });
  };
  return { ws, events, next, closed };
}

async function authed(token: string): Promise<Sock> {
  const s = await open();
  s.ws.send(JSON.stringify({ type: "auth", sessionToken: token }));
  await s.next("auth_ok");
  return s;
}

/** Wait long enough for anything already broadcast to arrive. */
const settle = () => new Promise((r) => setTimeout(r, 150));

test("an unauthenticated socket is told to authenticate and a bad token fails", async () => {
  const s = await open();
  s.ws.send("not json at all");
  s.ws.send(JSON.stringify({ type: "subscribe" }));
  const req = await s.next("auth_required");
  assert.match(req.data.error, /Authenticate/);
  s.ws.send(JSON.stringify({ type: "auth", sessionToken: randomBytes(32).toString("hex") }));
  const failed = await s.next("auth_failed");
  assert.match(failed.data.error, /Invalid or expired/);
  s.ws.close();
  await s.closed;
});

test("events are filtered by permission; unauthenticated sockets get none", async () => {
  const anon = await open();
  const viewer = await authed(h.tokens.viewer);
  const operator = await authed(h.tokens.operator);
  assert.equal((await viewer.next("auth_ok")).data.role, "viewer");

  // debug_event needs system_settings: an operator sees it, a viewer does not.
  await h.call("POST", "/api/drone/follow", { role: "operator", body: { targetId: "ws" } });
  await operator.next("debug_event", (e) => e.data.source === "drone.follow");
  // app_config_updated has no permission: every signed-in socket gets it.
  await h.call("PUT", "/api/app-config/ui.theme", { role: "operator", body: { value: "light" } });
  const cfgV = await viewer.next("app_config_updated", (e) => e.data.key === "ui.theme");
  assert.equal(cfgV.data.value, "light");
  await operator.next("app_config_updated");
  // mission_updated / airspace need view_map, which viewers have.
  await settle();
  assert.ok(!viewer.events.some((e) => e.type === "debug_event"), "viewer must not get debug events");
  assert.ok(!anon.events.some((e) => e.type === "app_config_updated" || e.type === "debug_event"));

  for (const s of [anon, viewer, operator]) s.ws.close();
});

test("direct messages reach only sender and recipients; public ones reach everyone", async () => {
  const admin = await authed(h.tokens.admin);
  const viewer = await authed(h.tokens.viewer);
  const operator = await authed(h.tokens.operator);
  const adminId = (await h.call("GET", "/api/auth/session", { role: "admin" })).json.session.userId;

  const tag = randomBytes(4).toString("hex");
  const dm = await h.call("POST", "/api/messages", { role: "operator", body: { content: `dm ${tag}`, recipientId: adminId } });
  assert.equal(dm.status, 200);
  await admin.next("new_message", (e) => e.data.content === `dm ${tag}`);
  await operator.next("new_message", (e) => e.data.content === `dm ${tag}`);

  const pub = await h.call("POST", "/api/messages", { role: "operator", body: { content: `pub ${tag}` } });
  assert.equal(pub.status, 200);
  await viewer.next("new_message", (e) => e.data.content === `pub ${tag}`);

  // Edits and deletes of the DM stay private too, and carry no pre-edit text.
  await h.call("PATCH", `/api/messages/${dm.json.id}`, { role: "operator", body: { content: `dm2 ${tag}` } });
  const upd = await admin.next("message_updated", (e) => e.data.id === dm.json.id);
  assert.equal(upd.data.originalContent, undefined);
  await h.call("DELETE", `/api/messages/${dm.json.id}`, { role: "operator" });
  await admin.next("message_deleted", (e) => e.data.id === dm.json.id);

  await settle();
  const leaked = viewer.events.filter((e) => JSON.stringify(e).includes(`dm ${tag}`) || JSON.stringify(e).includes(`dm2 ${tag}`) || e.data?.id === dm.json.id);
  assert.deepEqual(leaked, [], "a third user saw a direct message");
  for (const s of [admin, viewer, operator]) s.ws.close();
});

test("logging out closes the socket; a role change is pushed to it", async () => {
  // A user of its own, so the shared harness sessions stay valid.
  const username = `ws${randomBytes(4).toString("hex")}`;
  const password = `P-${randomBytes(12).toString("hex")}`;
  const created = await h.call("POST", "/api/admin/users", { role: "admin", body: { username, password, role: "viewer" } });
  assert.equal(created.status, 200);
  const login = async () => (await h.call("POST", "/api/auth/login", { body: { username, password } })).json.sessionToken as string;

  const t1 = await login();
  const s1 = await authed(t1);
  const role = await h.call("PATCH", `/api/admin/users/${created.json.user.id}`, { role: "admin", body: { role: "operator" } });
  assert.equal(role.status, 200);
  const pushed = await s1.next("auth_ok", (e) => e.data.role === "operator");
  assert.equal(pushed.data.role, "operator");

  const out = await h.call("POST", "/api/auth/logout", { token: t1 });
  assert.equal(out.status, 200);
  const revoked = await s1.next("auth_revoked");
  assert.match(revoked.data.error, /Session ended/);
  const closed = await s1.closed;
  assert.equal(closed.code, 1008);

  // Disabling the account ends its other sockets the same way.
  const t2 = await login();
  const s2 = await authed(t2);
  await h.call("PATCH", `/api/admin/users/${created.json.user.id}`, { role: "admin", body: { enabled: false } });
  await s2.next("auth_revoked");
  assert.equal((await s2.closed).code, 1008);
});

test("an oversized frame closes only that socket; the server keeps running (WS-ERR)", async () => {
  // ws emits 'error' on the server-side socket for a frame over maxPayload
  // (256 KB). With no 'error' listener that was an uncaught exception that
  // stopped the whole server, from an unauthenticated client.
  const s = await open();
  s.ws.on("error", () => {});
  s.ws.send("x".repeat(300 * 1024));
  const closed = await s.closed;
  assert.equal(closed.code, 1009);
  await settle();
  const health = await h.call("GET", "/api/health");
  assert.equal(health.status, 200);
  const again = await authed(h.tokens.viewer);
  again.ws.close();
  await again.closed;
});
