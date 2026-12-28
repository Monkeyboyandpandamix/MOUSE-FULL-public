/**
 * authStore behaviour not covered by authStore.test.ts: the explicit bootstrap
 * account variables, migration of the legacy operator1/viewer1 names, an
 * unreadable users file (fails closed), and the account-management rules
 * (username and password checks, duplicate names, the last-admin invariant,
 * disabled accounts, password reset).
 *
 * The users file is created on first read when it is missing, so each
 * bootstrap test removes it and sets the variables before reading. Passwords
 * are random per run and never printed.
 */
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-authcov-"));
const usersFile = path.join(dataDir, "auth_users.json");
const credFile = path.join(dataDir, "bootstrap_credentials.txt");
const pw = () => `Pw-${randomBytes(12).toString("hex")}`;

const BOOT_VARS = [
  "AUTH_BOOTSTRAP_USERS_JSON", "AUTH_BOOTSTRAP_USERNAME", "AUTH_BOOTSTRAP_PASSWORD", "AUTH_BOOTSTRAP_FULL_NAME", "AUTH_BOOTSTRAP_ROLE",
  "DEFAULT_ADMIN_PASSWORD", "DEFAULT_OPERATOR_PASSWORD", "DEFAULT_VIEWER_PASSWORD",
];
process.env.DATA_DIR = dataDir;
for (const k of Object.keys(process.env)) {
  if (/^(FIREBASE_|GOOGLE_|GCLOUD_)/.test(k) || BOOT_VARS.includes(k)) delete process.env[k];
}

const auth = await import("../../server/authStore");

after(() => rmSync(dataDir, { recursive: true, force: true }));

/** Starts from no users file and only the given bootstrap variables. */
function freshBootstrap(env: Record<string, string>) {
  for (const k of BOOT_VARS) delete process.env[k];
  rmSync(usersFile, { force: true });
  rmSync(credFile, { force: true });
  Object.assign(process.env, env);
}

beforeEach(() => {
  for (const k of BOOT_VARS) delete process.env[k];
});

test("AUTH_BOOTSTRAP_USERS_JSON creates exactly the listed accounts: bad roles become viewer, short passwords are dropped", () => {
  const adminPw = pw();
  const crewPw = pw();
  freshBootstrap({
    AUTH_BOOTSTRAP_USERS_JSON: JSON.stringify([
      { id: "10", username: "  Chief ", fullName: "Chief Pilot", role: "ADMIN", password: adminPw },
      { username: "crew", role: "superuser", password: crewPw },
      { username: "tooshort", role: "admin", password: "1234567" },
      { username: "", role: "admin", password: pw() },
    ]),
  });
  const users = auth.listAuthUsers();
  assert.deepEqual(users.map((u) => [u.username, u.role]), [["chief", "admin"], ["crew", "viewer"]]);
  assert.equal(users.find((u) => u.username === "crew")?.fullName, "crew");
  assert.equal(existsSync(credFile), false, "no generated-credentials file when accounts were given explicitly");
  assert.equal(auth.authenticateWithPassword("CHIEF", adminPw)?.id, "10", "usernames are case-insensitive");
  assert.equal(auth.authenticateWithPassword("tooshort", "1234567"), null);
  for (const u of users) assert.equal((u as any).passwordHash, undefined, "the admin view never carries the hash");
});

test("an unparseable AUTH_BOOTSTRAP_USERS_JSON falls back to the default accounts with generated passwords", () => {
  freshBootstrap({ AUTH_BOOTSTRAP_USERS_JSON: "[not json" });
  assert.deepEqual(auth.listAuthUsers().map((u) => u.username), ["admin", "operator", "viewer"]);
  assert.ok(existsSync(credFile), "generated passwords go to the owner-only credentials file");
});

test("the single bootstrap account: an unknown role becomes admin; a short password falls back to the defaults", () => {
  const p = pw();
  freshBootstrap({ AUTH_BOOTSTRAP_USERNAME: "Owner", AUTH_BOOTSTRAP_PASSWORD: p, AUTH_BOOTSTRAP_ROLE: "pilot", AUTH_BOOTSTRAP_FULL_NAME: "The Owner" });
  const [u] = auth.listAuthUsers();
  assert.equal(u.username, "owner");
  assert.equal(u.role, "admin");
  assert.equal(u.fullName, "The Owner");
  assert.ok(auth.authenticateWithPassword("owner", p));

  freshBootstrap({ AUTH_BOOTSTRAP_USERNAME: "owner", AUTH_BOOTSTRAP_PASSWORD: "short" });
  assert.deepEqual(auth.listAuthUsers().map((x) => x.username), ["admin", "operator", "viewer"]);
});

test("legacy bootstrap names operator1/viewer1 are renamed once, and the file is rewritten", () => {
  freshBootstrap({});
  const rec = (id: string, username: string, role: string) => ({ id, username, fullName: username, role, enabled: true, createdAt: "2025-01-01T00:00:00.000Z", lastLogin: null, passwordHash: "00", passwordSalt: "00" });
  writeFileSync(usersFile, JSON.stringify([rec("1", "admin", "admin"), rec("2", "operator1", "operator"), rec("3", "viewer1", "viewer")]));
  assert.deepEqual(auth.listAuthUsers().map((u) => u.username), ["admin", "operator", "viewer"]);
  assert.deepEqual(JSON.parse(readFileSync(usersFile, "utf8")).map((u: any) => u.username), ["admin", "operator", "viewer"]);

  // Not renamed when the new name is already taken.
  writeFileSync(usersFile, JSON.stringify([rec("1", "admin", "admin"), rec("2", "operator1", "operator"), rec("9", "operator", "operator")]));
  assert.deepEqual(auth.listAuthUsers().map((u) => u.username), ["admin", "operator", "operator1"]);
});

test("an unreadable or non-array users file fails closed: nobody can log in, nothing overwrites it", () => {
  freshBootstrap({});
  for (const damaged of ["{ broken", JSON.stringify({ users: [] })]) {
    writeFileSync(usersFile, damaged);
    assert.equal(auth.authenticateWithPassword("admin", pw()), null);
    assert.equal(auth.getAuthenticatedUserById("1"), null);
    // The admin list says the file is damaged instead of showing no accounts,
    // and creating an account does not replace the file with just that one.
    assert.throws(() => auth.listAuthUsers(), auth.AuthStoreDamagedError);
    assert.throws(() => auth.createAuthUser({ username: "pilot2", fullName: "P", password: pw(), role: "viewer", enabled: true }), auth.AuthStoreDamagedError);
    assert.equal(readFileSync(usersFile, "utf-8"), damaged);
  }
});

test("a record with no hash or an unknown role cannot log in as more than a viewer", () => {
  freshBootstrap({});
  writeFileSync(usersFile, JSON.stringify([
    { id: "1", username: "nohash", role: "admin" },
    { id: "2", username: "odd", role: "root", enabled: true, passwordHash: "00", passwordSalt: "00" },
  ]));
  assert.equal(auth.authenticateWithPassword("nohash", pw()), null);
  assert.equal(auth.getAuthenticatedUserById("2")?.role, "viewer", "unknown roles are read as viewer");
});

test("account management: validation, duplicates, last-admin rule, disable, reset, delete", () => {
  const adminPw = pw();
  freshBootstrap({ AUTH_BOOTSTRAP_USERNAME: "root", AUTH_BOOTSTRAP_PASSWORD: adminPw });
  const root = auth.listAuthUsers()[0];

  assert.throws(() => auth.createAuthUser({ username: "ab", password: pw(), role: "operator" }), /at least 3/);
  assert.throws(() => auth.createAuthUser({ username: "pilot", password: "short", role: "operator" }), /at least 8/);
  assert.throws(() => auth.createAuthUser({ username: "pilot", password: "Password123", role: "operator" }), /well-known/);
  assert.throws(() => auth.createAuthUser({ username: "ROOT", password: pw(), role: "viewer" }), /already exists/);

  const pilotPw = pw();
  const pilot = auth.createAuthUser({ username: " Pilot ", fullName: "  ", password: pilotPw, role: "commander" });
  assert.equal(pilot.username, "pilot");
  assert.equal(pilot.fullName, "pilot", "a blank full name falls back to the username");
  assert.equal(pilot.role, "viewer", "an unknown role is created as viewer, never admin");
  assert.equal(pilot.enabled, true);
  const ghost = auth.createAuthUser({ username: "ghost", password: pw(), role: "operator", enabled: false });
  assert.equal(ghost.enabled, false);
  assert.deepEqual(auth.listAuthUsers().map((u) => u.username), ["ghost", "pilot", "root"], "sorted by username");

  // The only enabled admin can be neither demoted, disabled nor deleted.
  assert.throws(() => auth.updateAuthUser(root.id, { role: "operator" }), /last admin/);
  assert.throws(() => auth.updateAuthUser(root.id, { enabled: false }), /last admin/);
  assert.throws(() => auth.deleteAuthUser(root.id), /last admin/);

  assert.throws(() => auth.updateAuthUser("no-such-user", { fullName: "x" }), /not found/);
  assert.throws(() => auth.updateAuthUser(pilot.id, { username: "x" }), /at least 3/);
  assert.throws(() => auth.updateAuthUser(pilot.id, { username: "Root" }), /already exists/);

  const promoted = auth.updateAuthUser(pilot.id, { role: "ADMIN", fullName: "" });
  assert.equal(promoted.role, "admin");
  assert.equal(promoted.fullName, "pilot");
  // Now there are two enabled admins: root may be demoted.
  assert.equal(auth.updateAuthUser(root.id, { role: "operator" }).role, "operator");
  assert.throws(() => auth.updateAuthUser(pilot.id, { enabled: false }), /last admin/);
  assert.equal(auth.updateAuthUser(root.id, { role: "admin" }).role, "admin");

  // A disabled account can neither log in nor resolve from a session.
  assert.ok(auth.authenticateWithPassword("pilot", pilotPw));
  auth.updateAuthUser(pilot.id, { enabled: false, username: "pilot2" });
  assert.equal(auth.authenticateWithPassword("pilot2", pilotPw), null);
  assert.equal(auth.getAuthenticatedUserById(pilot.id), null);
  assert.equal(auth.getAuthenticatedUserById(root.id)?.username, "root");

  // Password reset: checked like a new password; the old one stops working.
  assert.throws(() => auth.resetAuthUserPassword(root.id, "changeme"), /well-known/);
  assert.throws(() => auth.resetAuthUserPassword("no-such-user", pw()), /not found/);
  const newPw = pw();
  auth.resetAuthUserPassword(root.id, newPw);
  assert.equal(auth.authenticateWithPassword("root", adminPw), null);
  const ok = auth.authenticateWithPassword("root", newPw);
  assert.equal(ok?.role, "admin");
  assert.ok(auth.listAuthUsers().find((u) => u.id === root.id)?.lastLogin, "a login records lastLogin");

  assert.throws(() => auth.deleteAuthUser("no-such-user"), /not found/);
  auth.deleteAuthUser(ghost.id);
  assert.ok(!auth.listAuthUsers().some((u) => u.id === ghost.id));
  auth.deleteAuthUser(pilot.id);
  assert.deepEqual(auth.listAuthUsers().map((u) => u.username), ["root"]);
  assert.throws(() => auth.deleteAuthUser(root.id), /last admin/);
  assert.equal(readFileSync(usersFile, "utf8").includes(newPw), false, "only hashes are stored");
});

test("cloud sync of an account is a no-op when no cloud back end is configured", async () => {
  await auth.syncAuthUserToCloud({ id: "x", username: "x", fullName: "x", role: "viewer", enabled: true, createdAt: "", lastLogin: null, passwordHash: "", passwordSalt: "" });
  await auth.syncAuthUserToCloud({ id: "x" } as any, "delete");
});
