import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// FileStorage resolves DATA_DIR when it is loaded.
const dataDir = mkdtempSync(path.join(os.tmpdir(), "mouse-filestore-"));
process.env.DATA_DIR = dataDir;
delete process.env.USE_DB;
const { FileStorage } = await import("../../server/storage");
test.after(() => rmSync(dataDir, { recursive: true, force: true }));

test("concurrent changes to one file are all kept", async () => {
  const store = new FileStorage();
  const base = { senderId: "u1", senderName: "U", senderRole: "operator", recipientId: null, recipientName: null, recipients: null };
  const created = await Promise.all(Array.from({ length: 40 }, (_, i) => store.createMessage({ ...base, content: `m${i}` } as any)));
  const ids = new Set((await store.getAllMessages()).map((m) => m.id));
  for (const m of created) assert.ok(ids.has(m.id), `lost message ${m.content}`);

  // Edits and deletes racing with creates.
  await Promise.all([
    ...created.slice(0, 10).map((m) => store.updateMessage(m.id, "edited")),
    ...created.slice(10, 20).map((m) => store.deleteMessage(m.id, "u1")),
    ...Array.from({ length: 10 }, (_, i) => store.createMessage({ ...base, content: `late${i}` } as any)),
  ]);
  const all = await store.getAllMessages();
  assert.equal(all.length, 50);
  assert.equal(all.filter((m) => m.content === "edited").length, 10);
  assert.equal(all.filter((m) => m.deleted).length, 10);
  assert.equal(readdirSync(dataDir).some((f) => f.endsWith(".tmp")), false, "temporary files left behind");
});

test("the Sheets export never writes its (possibly stale) list over the local messages", async () => {
  const store = new FileStorage();
  const before = readFileSync(path.join(dataDir, "messages.json"), "utf8");
  await store.syncMessagesToSheets([]);
  assert.equal(readFileSync(path.join(dataDir, "messages.json"), "utf8"), before);
});

test("a corrupt file is refused, not read as empty and overwritten", async () => {
  const store = new FileStorage();
  const file = path.join(dataDir, "drones.json");
  writeFileSync(file, '[{"id":"a","name":"A"');
  await assert.rejects(store.getAllDrones(), /not valid JSON/);
  await assert.rejects(store.createDrone({ name: "B", callsign: "B" } as any));
  assert.equal(readFileSync(file, "utf8"), '[{"id":"a","name":"A"');
});

test("every FileStorage method that writes a file is serialized", () => {
  const src = readFileSync(path.join(import.meta.dirname, "../../server/storage.ts"), "utf8");
  const cls = src.slice(src.indexOf("export class FileStorage"), src.indexOf("\n}\n", src.indexOf("export class FileStorage")));
  const listed = new Set([...src.slice(src.indexOf("const FILE_MUTATIONS")).matchAll(/"(\w+)"/g)].map((m) => m[1]));
  const methods = [...cls.matchAll(/\n  (?:async )?(\w+)\s*\(/g)];
  for (let i = 0; i < methods.length; i++) {
    const body = cls.slice(methods[i].index, methods[i + 1]?.index ?? cls.length);
    if (body.includes("writeJsonFile")) assert.ok(listed.has(methods[i][1]), `${methods[i][1]} writes a file but is not in FILE_MUTATIONS`);
  }
});
