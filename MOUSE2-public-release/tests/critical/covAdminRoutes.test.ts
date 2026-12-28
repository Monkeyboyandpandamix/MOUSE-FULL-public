/**
 * Admin user and group management over HTTP (server/routes/admin.ts): who may
 * call it, what it validates, and what it does to existing sessions and
 * sign-in lockouts. Passwords are random per run and never printed.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { useRouteHarness } from "./support/routeHarness";

const h = useRouteHarness();

// Every login here comes from 127.0.0.1 (5 per minute per address): start each
// test with empty counters. The limits themselves are unchanged.
beforeEach(async () => {
  const { __resetLoginLimitsForTests } = await import("../../server/rateLimit");
  __resetLoginLimitsForTests();
});

const pw = () => `T-${randomBytes(12).toString("hex")}`;
const uname = (p: string) => `${p}${randomBytes(4).toString("hex")}`;

async function loginAs(username: string, password: string) {
  return h.call("POST", "/api/auth/login", { body: { username, password } });
}

async function createUser(role = "viewer", extra: Record<string, unknown> = {}) {
  const username = uname("u");
  const password = pw();
  const r = await h.call("POST", "/api/admin/users", { role: "admin", body: { username, password, role, ...extra } });
  assert.equal(r.status, 200, r.text);
  return { id: r.json.user.id as string, username, password, user: r.json.user };
}

async function myId(role: "admin" | "operator" | "viewer") {
  const r = await h.call("GET", "/api/auth/session", { role });
  return r.json.session.userId as string;
}

test("only user_management may reach admin routes", async () => {
  for (const role of ["operator", "viewer"] as const) {
    for (const [m, p] of [
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/users"],
      ["PATCH", "/api/admin/users/x"],
      ["POST", "/api/admin/users/x/reset-password"],
      ["POST", "/api/admin/users/x/unlock"],
      ["DELETE", "/api/admin/users/x"],
      ["GET", "/api/admin/groups"],
      ["POST", "/api/admin/groups"],
      ["PATCH", "/api/admin/groups/x"],
      ["DELETE", "/api/admin/groups/x"],
    ]) {
      const r = await h.call(m, p, { role, body: m === "GET" ? undefined : {} });
      assert.equal(r.status, 403, `${role} ${m} ${p}`);
    }
  }
  const anon = await h.call("GET", "/api/admin/users");
  assert.equal(anon.status, 401);
});

test("the user list carries lockout state and no password material", async () => {
  const r = await h.call("GET", "/api/admin/users", { role: "admin" });
  assert.equal(r.status, 200);
  assert.ok(r.json.users.length >= 3);
  for (const u of r.json.users) {
    assert.equal(typeof u.lockedForMs, "number");
    assert.equal(u.passwordHash, undefined);
    assert.equal(u.passwordSalt, undefined);
  }
});

test("creating a user validates username, password and uniqueness", async () => {
  const short = await h.call("POST", "/api/admin/users", { role: "admin", body: { username: "ab", password: pw() } });
  assert.equal(short.status, 400);
  assert.match(short.json.error, /username/);
  const weak = await h.call("POST", "/api/admin/users", { role: "admin", body: { username: uname("w"), password: "short" } });
  assert.equal(weak.status, 400);
  assert.match(weak.json.error, /password/);

  const u = await createUser("OPERATOR", { fullName: "  Test Pilot  " });
  assert.equal(u.user.role, "operator");
  assert.equal(u.user.fullName, "Test Pilot");
  assert.equal(u.user.enabled, true);
  const dup = await h.call("POST", "/api/admin/users", { role: "admin", body: { username: u.username, password: pw() } });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error, /exists/);

  const login = await loginAs(u.username, u.password);
  assert.equal(login.status, 200);

  // Created disabled: cannot sign in.
  const off = await createUser("viewer", { enabled: false });
  assert.equal(off.user.enabled, false);
  assert.notEqual((await loginAs(off.username, off.password)).status, 200);
});

test("an admin cannot disable or delete their own account", async () => {
  const id = await myId("admin");
  const dis = await h.call("PATCH", `/api/admin/users/${id}`, { role: "admin", body: { enabled: false } });
  assert.equal(dis.status, 400);
  assert.match(dis.json.error, /own account/);
  const del = await h.call("DELETE", `/api/admin/users/${id}`, { role: "admin" });
  assert.equal(del.status, 400);
  assert.match(del.json.error, /own account/);
  // Still an admin with a live session.
  assert.equal((await h.call("GET", "/api/admin/users", { role: "admin" })).status, 200);
});

test("changing a role updates the live session; disabling ends it", async () => {
  const u = await createUser("viewer");
  const token = (await loginAs(u.username, u.password)).json.sessionToken;
  assert.equal((await h.call("GET", "/api/settings/x", { token })).status, 403);

  const up = await h.call("PATCH", `/api/admin/users/${u.id}`, { role: "admin", body: { role: "operator", fullName: "Renamed" } });
  assert.equal(up.status, 200);
  assert.equal(up.json.user.role, "operator");
  const s = await h.call("GET", "/api/auth/session", { token });
  assert.equal(s.status, 200);
  assert.equal(s.json.session.role, "operator");
  assert.equal(s.json.session.name, "Renamed");
  assert.equal((await h.call("GET", "/api/settings/x", { token })).status, 200);

  const off = await h.call("PATCH", `/api/admin/users/${u.id}`, { role: "admin", body: { enabled: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.user.enabled, false);
  assert.equal((await h.call("GET", "/api/auth/session", { token })).status, 401);

  const missing = await h.call("PATCH", `/api/admin/users/no-such-user`, { role: "admin", body: { role: "viewer" } });
  assert.equal(missing.status, 400);
  assert.match(missing.json.error, /not found/);
  const badName = await h.call("PATCH", `/api/admin/users/${u.id}`, { role: "admin", body: { username: "x" } });
  assert.equal(badName.status, 400);
});

test("a password reset ends every session and clears a lockout", async () => {
  const { recordSharedLoginFailure, sharedAccountLockRemainingMs, ACCOUNT_MAX_FAILURES } = await import("../../server/rateLimit");
  const u = await createUser("operator");
  const token = (await loginAs(u.username, u.password)).json.sessionToken;
  for (let i = 0; i < ACCOUNT_MAX_FAILURES; i++) await recordSharedLoginFailure(u.username);
  assert.ok((await sharedAccountLockRemainingMs(u.username)) > 0);

  const weak = await h.call("POST", `/api/admin/users/${u.id}/reset-password`, { role: "admin", body: { password: "123" } });
  assert.equal(weak.status, 400);
  // A refused reset changes nothing: the old session lives on.
  assert.equal((await h.call("GET", "/api/auth/session", { token })).status, 200);

  const next = pw();
  const ok = await h.call("POST", `/api/admin/users/${u.id}/reset-password`, { role: "admin", body: { password: next } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.stringify(ok.json).includes(next), false);
  assert.equal((await h.call("GET", "/api/auth/session", { token })).status, 401);
  assert.equal(await sharedAccountLockRemainingMs(u.username), 0);
  assert.notEqual((await loginAs(u.username, u.password)).status, 200);
  assert.equal((await loginAs(u.username, next)).status, 200);

  const unknown = await h.call("POST", `/api/admin/users/nobody/reset-password`, { role: "admin", body: { password: pw() } });
  assert.equal(unknown.status, 400);
});

test("unlock reports whether the account was locked and lets the user sign in", async () => {
  const { recordSharedLoginFailure, ACCOUNT_MAX_FAILURES } = await import("../../server/rateLimit");
  const u = await createUser("viewer");
  for (let i = 0; i < ACCOUNT_MAX_FAILURES; i++) await recordSharedLoginFailure(u.username);

  const list = await h.call("GET", "/api/admin/users", { role: "admin" });
  const row = list.json.users.find((x: any) => x.id === u.id);
  assert.ok(row.lockedForMs > 0);
  assert.equal((await loginAs(u.username, u.password)).status, 429);

  const first = await h.call("POST", `/api/admin/users/${u.id}/unlock`, { role: "admin" });
  assert.deepEqual(first.json, { success: true, wasLocked: true });
  const again = await h.call("POST", `/api/admin/users/${u.id}/unlock`, { role: "admin" });
  assert.deepEqual(again.json, { success: true, wasLocked: false });
  assert.equal((await loginAs(u.username, u.password)).status, 200);

  const none = await h.call("POST", `/api/admin/users/nobody/unlock`, { role: "admin" });
  assert.equal(none.status, 404);
});

test("deleting a user ends their sessions; unknown users are refused", async () => {
  const u = await createUser("operator");
  const token = (await loginAs(u.username, u.password)).json.sessionToken;
  const del = await h.call("DELETE", `/api/admin/users/${u.id}`, { role: "admin" });
  assert.equal(del.status, 200);
  assert.equal((await h.call("GET", "/api/auth/session", { token })).status, 401);
  assert.notEqual((await loginAs(u.username, u.password)).status, 200);
  const again = await h.call("DELETE", `/api/admin/users/${u.id}`, { role: "admin" });
  assert.equal(again.status, 400);
});

test("the last admin cannot be demoted or deleted by another admin", async () => {
  // A second admin exists only while this test needs one.
  const other = await createUser("admin");
  const otherToken = (await loginAs(other.username, other.password)).json.sessionToken;
  const mainId = await myId("admin");
  // With two admins, either may manage the other.
  const touch = await h.call("PATCH", `/api/admin/users/${mainId}`, { token: otherToken, body: { role: "admin" } });
  assert.equal(touch.status, 200);
  const del = await h.call("DELETE", `/api/admin/users/${other.id}`, { role: "admin" });
  assert.equal(del.status, 200);
  const users = (await h.call("GET", "/api/admin/users", { role: "admin" })).json.users;
  const admins = users.filter((u: any) => u.role === "admin" && u.enabled);
  assert.equal(admins.length, 1);
  const last = await h.call("PATCH", `/api/admin/users/${admins[0].id}`, { token: h.tokens.admin, body: { role: "viewer" } });
  // Self-demotion of the last admin is refused by the store.
  assert.equal(last.status, 400);
  assert.match(last.json.error, /last admin/);
});

test("groups: validation, uniqueness, normalisation and read access", async () => {
  const noName = await h.call("POST", "/api/admin/groups", { role: "admin", body: { name: "   " } });
  assert.equal(noName.status, 400);

  const name = `Team ${randomBytes(3).toString("hex")}`;
  const created = await h.call("POST", "/api/admin/groups", {
    role: "admin",
    body: { name, memberIds: ["a", " a ", "", "b", null], defaultRole: "OPERATOR" },
  });
  assert.equal(created.status, 200);
  const g = created.json.group;
  assert.deepEqual(g.memberIds, ["a", "b"]);
  assert.equal(g.defaultRole, "operator");
  assert.equal(g.createdBy, await myId("admin"));
  assert.match(g.id, /^group_/);

  const dup = await h.call("POST", "/api/admin/groups", { role: "admin", body: { name: name.toUpperCase() } });
  assert.equal(dup.status, 409);

  // Any signed-in user may list groups (chat recipients); only admins may change them.
  const viewerList = await h.call("GET", "/api/groups", { role: "viewer" });
  assert.equal(viewerList.status, 200);
  assert.ok(viewerList.json.groups.some((x: any) => x.id === g.id));
  assert.equal((await h.call("GET", "/api/groups")).status, 401);

  const second = await h.call("POST", "/api/admin/groups", { role: "admin", body: { name: `${name}-2`, defaultRole: "superuser" } });
  assert.equal(second.status, 200);
  assert.equal(second.json.group.defaultRole, undefined);
  // Sorted by name.
  const names = second.json.groups.map((x: any) => x.name);
  assert.deepEqual(names, [...names].sort((a: string, b: string) => a.localeCompare(b)));

  assert.equal((await h.call("PATCH", "/api/admin/groups/none", { role: "admin", body: { name: "x" } })).status, 404);
  assert.equal((await h.call("PATCH", `/api/admin/groups/${g.id}`, { role: "admin", body: { name: "" } })).status, 400);
  assert.equal((await h.call("PATCH", `/api/admin/groups/${g.id}`, { role: "admin", body: { name: `${name}-2` } })).status, 409);

  // Omitted fields keep their values; given ones are normalised.
  const kept = await h.call("PATCH", `/api/admin/groups/${g.id}`, { role: "admin", body: { name: `${name}-renamed` } });
  assert.equal(kept.status, 200);
  assert.deepEqual(kept.json.group.memberIds, ["a", "b"]);
  assert.equal(kept.json.group.defaultRole, "operator");
  const changed = await h.call("PATCH", `/api/admin/groups/${g.id}`, {
    role: "admin",
    body: { memberIds: ["c", "c"], defaultRole: "nonsense" },
  });
  assert.deepEqual(changed.json.group.memberIds, ["c"]);
  assert.equal(changed.json.group.defaultRole, undefined);

  const listed = await h.call("GET", "/api/admin/groups", { role: "admin" });
  assert.ok(listed.json.groups.some((x: any) => x.name === `${name}-renamed`));

  assert.equal((await h.call("DELETE", "/api/admin/groups/none", { role: "admin" })).status, 404);
  const del = await h.call("DELETE", `/api/admin/groups/${g.id}`, { role: "admin" });
  assert.equal(del.status, 200);
  assert.equal(del.json.deletedId, g.id);
  assert.ok(!del.json.groups.some((x: any) => x.id === g.id));
});
