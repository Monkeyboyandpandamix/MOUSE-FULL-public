import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNT_MAX_FAILURES,
  __resetLoginLimitsForTests,
  __setLockoutDbForTests,
  accountLockRemainingMs,
  clearSharedAccountLock,
  lockoutDocId,
  recordSharedLoginFailure,
  sharedAccountLockRemainingMs,
} from "../../server/rateLimit";

/** Minimal Firestore stand-in: one collection map shared by all "instances". */
function fakeFirestore() {
  const docs = new Map<string, any>();
  const ref = (id: string) => ({
    id,
    get: async () => ({ exists: docs.has(id), data: () => docs.get(id) }),
    delete: async () => void docs.delete(id),
  });
  let chain = Promise.resolve();
  return {
    docs,
    collection: (_name: string) => ({ doc: (id: string) => ref(id) }),
    // Serialised like a real transaction would be for one document.
    runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const run = chain.then(() =>
        fn({
          get: (r: any) => r.get(),
          set: (r: any, data: any) => void docs.set(r.id, data),
        }),
      );
      chain = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

/** Another server instance: same Firestore, empty memory. */
const otherInstance = () => __resetLoginLimitsForTests();

afterEach(() => {
  __setLockoutDbForTests(undefined);
  __resetLoginLimitsForTests();
});

test("RI-R3b: failures spread over instances still lock the account", async () => {
  const db = fakeFirestore();
  __setLockoutDbForTests(db);
  const t0 = 1_000_000;
  for (let i = 0; i < ACCOUNT_MAX_FAILURES; i++) {
    otherInstance(); // each guess lands on a different instance
    await recordSharedLoginFailure("Pilot", t0 + i);
  }
  otherInstance();
  assert.equal(accountLockRemainingMs("pilot", t0 + 20), 0, "no single instance saw 10 failures");
  assert.ok((await sharedAccountLockRemainingMs("pilot", t0 + 20)) > 0, "the shared store did");
  assert.ok(accountLockRemainingMs("pilot", t0 + 20) > 0, "and the lock is mirrored locally");
});

test("RI-R3b: an admin unlock on one instance reaches the others", async () => {
  const db = fakeFirestore();
  __setLockoutDbForTests(db);
  const now = Date.now();
  for (let i = 0; i < ACCOUNT_MAX_FAILURES; i++) await recordSharedLoginFailure("ops", now + i);
  assert.ok((await sharedAccountLockRemainingMs("ops")) > 0);
  otherInstance();
  assert.equal(await clearSharedAccountLock("ops"), true, "reports the shared lock it cleared");
  otherInstance();
  assert.equal(await sharedAccountLockRemainingMs("ops"), 0);
});

test("RI-R3b: usernames are not stored in clear", async () => {
  const db = fakeFirestore();
  __setLockoutDbForTests(db);
  await recordSharedLoginFailure("Some.User", Date.now());
  const ids = Array.from(db.docs.keys());
  assert.deepEqual(ids, [lockoutDocId("some.user")]);
  assert.match(ids[0], /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(Array.from(db.docs.values())), /some\.user/i);
});

test("RI-R3b: without Firestore, or when it fails, the local lockout still applies", async () => {
  __setLockoutDbForTests(null);
  const now = Date.now();
  for (let i = 0; i < ACCOUNT_MAX_FAILURES; i++) await recordSharedLoginFailure("a", now + i);
  assert.ok((await sharedAccountLockRemainingMs("a")) > 0);

  __resetLoginLimitsForTests();
  const broken = {
    collection: () => ({ doc: () => ({ get: async () => { throw new Error("unavailable"); }, delete: async () => {} }) }),
    runTransaction: async () => { throw new Error("unavailable"); },
  };
  __setLockoutDbForTests(broken as any);
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    for (let i = 0; i < ACCOUNT_MAX_FAILURES; i++) await recordSharedLoginFailure("b", now + i);
    assert.ok((await sharedAccountLockRemainingMs("b")) > 0);
  } finally {
    console.warn = origWarn;
  }
});

test("RI-R3b: a hanging Firestore does not hold up the login", async () => {
  const hanging = {
    collection: () => ({ doc: () => ({ get: () => new Promise(() => {}), delete: () => new Promise(() => {}) }) }),
    runTransaction: () => new Promise(() => {}),
  };
  __setLockoutDbForTests(hanging as any);
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const t = Date.now();
    assert.equal(await sharedAccountLockRemainingMs("c"), 0);
    assert.ok(Date.now() - t < 3000);
  } finally {
    console.warn = origWarn;
  }
});
