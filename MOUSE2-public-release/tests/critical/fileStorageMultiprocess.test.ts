import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Two server processes sharing one DATA_DIR (RI coverage note): each process
// serialized its own writes, but one process could read a file, the other
// write it, and the first write its stale copy back.
const root = mkdtempSync(path.join(os.tmpdir(), "mouse-multiproc-"));
const dataDir = path.join(root, "self");
process.env.DATA_DIR = dataDir;
delete process.env.USE_DB;
const { FileStorage } = await import("../../server/storage");
const { acquireStorageLock, storageLockPath, registerDataDirProcess, STALE_MS } = await import("../../server/storage/dataDirLock");
const worker = path.join(import.meta.dirname, "helpers/storageWorker.ts");
const children: ChildProcess[] = [];
test.after(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

function startWorker(dir: string, args: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", worker, ...args], {
    env: { ...process.env, DATA_DIR: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  // Generous: child start-up (tsx + the storage module) is slow on a loaded machine.
  const line = (re: RegExp, timeoutMs = 180_000) =>
    new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`worker gave no ${re} in ${timeoutMs} ms; stderr: ${err}`)), timeoutMs);
      const check = () => {
        const m = out.split("\n").find((l) => re.test(l));
        if (m !== undefined) { clearTimeout(t); resolve(m); }
      };
      child.stdout!.on("data", check);
      check();
    });
  return { child, exited, line, stderr: () => err };
}

test("two processes adding to one collection at the same time lose nothing", { timeout: 600_000 }, async () => {
  const dir = path.join(root, "shared");
  mkdirSync(dir, { recursive: true });
  const go = path.join(dir, "go");
  const N = 150;
  const a = startWorker(dir, ["append", "A", String(N), go]);
  const b = startWorker(dir, ["append", "B", String(N), go]);
  // Both have loaded the store before either starts writing.
  await Promise.all([a.line(/^ready$/), b.line(/^ready$/)]);
  writeFileSync(go, "");
  const [ca, cb] = await Promise.all([a.exited, b.exited]);
  assert.equal(ca, 0, a.stderr());
  assert.equal(cb, 0, b.stderr());

  const messages = JSON.parse(readFileSync(path.join(dir, "messages.json"), "utf8")) as { content: string }[];
  const contents = new Set(messages.map((m) => m.content));
  const missing = ["A", "B"].flatMap((w) => Array.from({ length: N }, (_, i) => `${w}-${i}`)).filter((c) => !contents.has(c));
  assert.equal(missing.length, 0, `${missing.length} of ${2 * N} messages lost`);
  assert.equal(messages.length, 2 * N);
  assert.equal(readdirSync(dir).some((f) => f.endsWith(".tmp")), false, "temporary files left behind");
  assert.equal(existsSync(storageLockPath(dir)), false, "lock left behind");
});

test("a process killed while holding the lock does not block the others", { timeout: 600_000 }, async () => {
  const store = new FileStorage();
  const h = startWorker(dataDir, ["hold"]);
  await h.line(/^holding$/);
  assert.ok(existsSync(storageLockPath(dataDir)), "the holder should hold the lock file");
  h.child.kill("SIGKILL");
  await h.exited;
  assert.ok(existsSync(storageLockPath(dataDir)), "a killed holder leaves its lock behind");

  // Make the lock look freshly refreshed, so only the dead owner can make it stale.
  const now = new Date();
  utimesSync(storageLockPath(dataDir), now, now);
  const started = Date.now();
  await store.createMessage({ senderId: "u", senderName: "U", senderRole: "operator", recipientId: null, recipientName: null, recipients: null, content: "after-crash" } as any);
  assert.ok(Date.now() - started < STALE_MS, "a dead owner's lock is recovered at once, not after the stale timeout");
  const contents = (await store.getAllMessages()).map((m) => m.content);
  assert.ok(contents.includes("held") && contents.includes("after-crash"));
  assert.equal(existsSync(storageLockPath(dataDir)), false);
});

test("a live owner's lock is waited for, never broken; an old unrefreshed one is", async () => {
  const lockFile = storageLockPath(dataDir);
  mkdirSync(path.dirname(lockFile), { recursive: true });
  // The test runner's parent process is alive and is not us.
  writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, host: os.hostname(), token: "live", acquiredAt: new Date().toISOString() }));
  await assert.rejects(acquireStorageLock(dataDir, { timeoutMs: 300 }), /Timed out/);
  assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).token, "live");

  // Owner on another machine (or hung) that stopped refreshing the lock.
  writeFileSync(lockFile, JSON.stringify({ pid: 1, host: "other-host", token: "old", acquiredAt: "2020-01-01T00:00:00Z" }));
  const past = new Date(Date.now() - 120_000);
  utimesSync(lockFile, past, past);
  const held = await acquireStorageLock(dataDir, { staleMs: 60_000, timeoutMs: 2000 });
  const now = JSON.parse(readFileSync(lockFile, "utf8"));
  assert.equal(now.pid, process.pid);
  // While we hold it, nobody else gets it.
  await assert.rejects(acquireStorageLock(dataDir, { timeoutMs: 200 }), /Timed out/);
  held.release();
  assert.equal(existsSync(lockFile), false);
});

test("the server warns at startup when another live process uses the same DATA_DIR", { timeout: 600_000 }, async () => {
  const dir = path.join(root, "registry");
  mkdirSync(dir, { recursive: true });
  const first = startWorker(dir, ["register"]);
  assert.deepEqual(JSON.parse(await first.line(/^\{/)), { warning: null });
  const second = startWorker(dir, ["register"]);
  const { warning } = JSON.parse(await second.line(/^\{/));
  assert.match(warning, new RegExp(`another server process is using the same DATA_DIR.*pid ${first.child.pid}`));

  // Once the other process is gone (even killed), there is no warning.
  first.child.kill("SIGKILL");
  second.child.kill("SIGKILL");
  await Promise.all([first.exited, second.exited]);
  const msgs: string[] = [];
  assert.equal(registerDataDirProcess(dir, "file", (m) => msgs.push(m)), null);
  assert.deepEqual(msgs, []);
});
