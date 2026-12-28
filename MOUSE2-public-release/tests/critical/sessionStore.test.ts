import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

// Isolate persistence to a temp dir before the store module is loaded.
const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-sessions-"));
process.env.DATA_DIR = dataDir;

const store = await import("../../server/sessionStore");
const { validateSession } = await import("../../server/routes/middleware");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("AUD-SEC-002: session tokens are never used as storage keys", async () => {
  store.__resetSessionsForTests();
  const token = randomBytes(32).toString("hex");
  await store.setSession(token, { userId: "u1", role: "operator", name: "Op", createdAt: Date.now() });

  assert.equal(store.getSessionMap().has(token), false, "raw token must not be a map key");
  assert.equal(store.getSessionMap().has(store.sessionKey(token)), true);

  const s = await store.getSession(token);
  assert.equal(s?.userId, "u1");
  assert.equal(validateSession(token)?.role, "operator");

  await wait(400); // debounced file persist (250 ms)
  const file = path.join(dataDir, "runtime_sessions.json");
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, "utf8").includes(token), false, "raw token must not be persisted");
});

test("AUD-SEC-002: a persisted hash cannot be replayed as a token", async () => {
  store.__resetSessionsForTests();
  const token = randomBytes(32).toString("hex");
  await store.setSession(token, { userId: "u2", role: "admin", name: "A", createdAt: Date.now() });
  const leakedKey = store.sessionKey(token);
  assert.equal(await store.getSession(leakedKey), null);
  assert.equal(validateSession(leakedKey), null);
});

test("expired sessions are rejected and deleted", async () => {
  store.__resetSessionsForTests();
  const token = randomBytes(32).toString("hex");
  await store.setSession(token, { userId: "u3", role: "viewer", name: "V", createdAt: Date.now() - 25 * 3600 * 1000 });
  assert.equal(await store.getSession(token), null);
  assert.equal(store.getSessionMap().size, 0);
});

test("deleteSession and revokeUserSessions remove sessions", async () => {
  store.__resetSessionsForTests();
  const a = randomBytes(32).toString("hex");
  const b = randomBytes(32).toString("hex");
  await store.setSession(a, { userId: "u4", role: "viewer", name: "V", createdAt: Date.now() });
  await store.setSession(b, { userId: "u5", role: "viewer", name: "V", createdAt: Date.now() });
  assert.equal(await store.deleteSession(a), true);
  assert.equal(await store.getSession(a), null);
  await store.revokeUserSessions("u5");
  assert.equal(await store.getSession(b), null);
  assert.equal(await store.deleteSession(""), false);
});

test("missing / malformed tokens are rejected", async () => {
  assert.equal(await store.getSession(undefined), null);
  assert.equal(await store.getSession(""), null);
  assert.equal(validateSession(undefined), null);
});

// ---------- RI-R2: cross-instance revocation through the shared store ----------

function fakeFirestore() {
  const docs = new Map<string, any>();
  const ref = (id: string) => ({
    get: async () => ({ exists: docs.has(id), data: () => docs.get(id), id }),
    set: async (v: any) => void docs.set(id, { ...v }),
    delete: async () => void docs.delete(id),
  });
  return {
    docs,
    collection: () => ({
      doc: (id: string) => ref(id),
      where: (field: string, _op: string, value: any) => ({
        get: async () => ({
          docs: Array.from(docs.entries())
            .filter(([, v]) => v[field] === value)
            .map(([id, v]) => ({ id, data: () => v, ref: ref(id) })),
        }),
      }),
      get: async () => ({ docs: [] }),
    }),
  };
}

test("RI-R2: a session deleted on another instance stops working after revalidation", async (t) => {
  const db = fakeFirestore();
  store.__setSessionDbForTests(db);
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    store.__resetSessionsForTests();
    const tok = randomBytes(32).toString("hex");
    await store.setSession(tok, { userId: "u9", role: "operator", name: "O", createdAt: Date.now() });
    assert.equal(db.docs.size, 1);
    db.docs.clear(); // logout on another instance
    assert.ok(await store.getSession(tok), "still cached inside the revalidation window");
    t.mock.timers.tick(store.SESSION_REVALIDATE_MS + 1);
    assert.equal(await store.getSession(tok), null);
  } finally {
    store.__setSessionDbForTests(undefined);
    store.__resetSessionsForTests();
  }
});

test("RI-R2: role change on another instance is picked up; revocation deletes sessions this instance never cached", async (t) => {
  const db = fakeFirestore();
  store.__setSessionDbForTests(db);
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  try {
    store.__resetSessionsForTests();
    const tok = randomBytes(32).toString("hex");
    await store.setSession(tok, { userId: "u10", role: "operator", name: "O", createdAt: Date.now() });
    db.docs.get(store.sessionKey(tok)).role = "viewer";
    t.mock.timers.tick(store.SESSION_REVALIDATE_MS + 1);
    assert.equal((await store.getSession(tok))?.role, "viewer");

    // A session created elsewhere (only in Firestore) is removed by revokeUserSessions here.
    db.docs.set("other-instance-key", { userId: "u10", role: "viewer", name: "O", createdAt: Date.now() });
    let changed = 0;
    const off = store.onSessionsChanged(() => changed++);
    await store.revokeUserSessions("u10");
    off();
    assert.equal(db.docs.size, 0);
    assert.equal(changed, 1);
    assert.equal(await store.getSession(tok), null);
  } finally {
    store.__setSessionDbForTests(undefined);
    store.__resetSessionsForTests();
  }
});

test("RI-R2: Firestore outage keeps serving cached sessions", async (t) => {
  const db: any = fakeFirestore();
  store.__setSessionDbForTests(db);
  t.mock.timers.enable({ apis: ["Date"], now: 3_000_000 });
  try {
    store.__resetSessionsForTests();
    const tok = randomBytes(32).toString("hex");
    await store.setSession(tok, { userId: "u11", role: "operator", name: "O", createdAt: Date.now() });
    db.collection = () => ({ doc: () => ({ get: async () => { throw new Error("offline"); }, set: async () => {}, delete: async () => {} }) });
    t.mock.timers.tick(store.SESSION_REVALIDATE_MS + 1);
    assert.equal((await store.getSession(tok))?.role, "operator");
  } finally {
    store.__setSessionDbForTests(undefined);
    store.__resetSessionsForTests();
  }
});
