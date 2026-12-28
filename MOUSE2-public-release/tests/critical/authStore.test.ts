import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Isolated data dir + explicit bootstrap passwords: the test must not depend on
// a credential committed to the repository (AUD-SEC-001).
const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-auth-"));
process.env.DATA_DIR = dataDir;
process.env.DEFAULT_ADMIN_PASSWORD = "Test-Admin-Pass-1";
process.env.DEFAULT_OPERATOR_PASSWORD = "Test-Operator-Pass-1";
process.env.DEFAULT_VIEWER_PASSWORD = "Test-Viewer-Pass-1";

const auth = await import("../../server/authStore");

test("auth store requires valid username+password pair", () => {
  assert.equal(auth.authenticateWithPassword("admin", "bad-password"), null);
  assert.equal(auth.authenticateWithPassword("", "x"), null);
  assert.equal(auth.authenticateWithPassword("admin", ""), null);
  assert.equal(auth.authenticateWithPassword("nobody", "Test-Admin-Pass-1"), null);

  const ok = auth.authenticateWithPassword("admin", "Test-Admin-Pass-1");
  assert.ok(ok);
  assert.equal(ok?.username, "admin");
  assert.equal(ok?.role, "admin");
  assert.equal((ok as any).passwordHash, undefined, "hash must not leak from auth result");
});

test("users file lives in DATA_DIR and stores scrypt hashes, not passwords", () => {
  const file = path.join(dataDir, "auth_users.json");
  assert.ok(existsSync(file));
  const raw = readFileSync(file, "utf8");
  assert.equal(raw.includes("Test-Admin-Pass-1"), false);
});

test("AUD-SEC-001: well-known default passwords are refused", () => {
  assert.throws(() => auth.assertAcceptablePassword("admin123"), /well-known/);
  assert.throws(() => auth.assertAcceptablePassword("PASSWORD"), /well-known/);
  assert.throws(() => auth.assertAcceptablePassword("short"), /at least 8/);
  assert.doesNotThrow(() => auth.assertAcceptablePassword("correct-horse-battery"));
  assert.throws(() => auth.createAuthUser({ username: "weakling", fullName: "W", password: "admin123", role: "viewer" } as any));
});

test("AUD-SEC-001: accounts with known default passwords are detected", async () => {
  assert.deepEqual(await auth.findAccountsWithKnownWeakPasswords(), []);
  // Write a legacy record (as found in the previously committed users file) directly.
  const { scryptSync, randomBytes } = await import("node:crypto");
  const { writeFileSync } = await import("node:fs");
  const file = path.join(dataDir, "auth_users.json");
  const users = JSON.parse(readFileSync(file, "utf8"));
  const salt = randomBytes(16);
  users.push({
    id: "legacy", username: "legacy", fullName: "Legacy", role: "operator", enabled: true,
    createdAt: new Date().toISOString(), lastLogin: null,
    passwordHash: scryptSync("operator123", salt, 64).toString("hex"), passwordSalt: salt.toString("hex"),
  });
  users.push({
    id: "legacy-off", username: "legacyoff", fullName: "Off", role: "viewer", enabled: false,
    createdAt: new Date().toISOString(), lastLogin: null,
    passwordHash: scryptSync("viewer123", salt, 64).toString("hex"), passwordSalt: salt.toString("hex"),
  });
  writeFileSync(file, JSON.stringify(users));
  assert.deepEqual(await auth.findAccountsWithKnownWeakPasswords(), ["legacy"], "disabled accounts are not flagged");
});

test("the default-password audit does not block the event loop (server startup)", async () => {
  let ticks = 0;
  let running = true;
  const tick = () => { if (!running) return; ticks++; setImmediate(tick); };
  setImmediate(tick);
  const pending = auth.findAccountsWithKnownWeakPasswords();
  assert.ok(pending instanceof Promise);
  await pending;
  running = false;
  // A synchronous audit would finish before the first tick ran.
  assert.ok(ticks > 0, `event loop ran ${ticks} times during the audit`);
});

test("generated bootstrap credentials are never logged and file is owner-only", async () => {
  const dir2 = mkdtempSync(path.join(tmpdir(), "mouse-auth2-"));
  const logs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: any[]) => logs.push(a.join(" "));
  try {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, ["--import", "tsx", "-e", `import("${path.resolve("server/authStore.ts").replace(/\\/g, "/")}").then(m => m.listAuthUsers())`], {
      env: { ...process.env, DATA_DIR: dir2, DEFAULT_ADMIN_PASSWORD: "", DEFAULT_OPERATOR_PASSWORD: "", DEFAULT_VIEWER_PASSWORD: "" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const cred = path.join(dir2, "bootstrap_credentials.txt");
    assert.ok(existsSync(cred));
    assert.equal(statSync(cred).mode & 0o077, 0, "credentials file must be 0600");
    const secretLines = readFileSync(cred, "utf8").split("\n").filter((l) => l.includes(":") && !l.startsWith("#"));
    assert.equal(secretLines.length, 3);
    for (const line of secretLines) {
      const pw = line.split(":")[1];
      assert.equal((r.stdout + r.stderr).includes(pw), false, "generated password must not be printed");
    }
  } finally {
    console.warn = origWarn;
  }
});
