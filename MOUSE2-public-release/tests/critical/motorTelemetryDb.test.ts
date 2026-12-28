/**
 * Legacy motor telemetry in the SQLite store (USE_DB=1): migration 009 adds
 * motors 5-8 and motorCount to a database that already holds 4-motor rows,
 * and both kinds read back. The HTTP side (validation, permissions, the JSON
 * store) is in httpRoutes.test.ts.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-motor-db-"));
process.env.DATA_DIR = dataDir;

after(async () => {
  const { closeDb } = await import("../../server/db/client");
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

test("a pre-009 database keeps its 4-motor rows and gains motors 5-8 and motorCount", async () => {
  const { getDb } = await import("../../server/db/client");
  const db = getDb();
  // The database as an older release left it: only the initial schema, one 4-motor row.
  for (const stmt of readFileSync(path.join(process.cwd(), "server/db/migrations/001_initial.sql"), "utf-8").split(";")) {
    if (stmt.trim()) db.exec(stmt + ";");
  }
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, appliedAt TEXT NOT NULL)");
  db.prepare("INSERT INTO _migrations (name, appliedAt) VALUES (?, ?)").run("001_initial.sql", "2026-01-01T00:00:00Z");
  db.prepare("INSERT INTO motor_telemetry (id, timestamp, motor1Rpm, motor4Rpm, escTemp) VALUES (?, ?, ?, ?, ?)").run("old", "2026-01-01T00:00:00.000Z", 4800, 4900, 41);

  const { DbStorage } = await import("../../server/storage/dbStorage");
  const { insertMotorTelemetrySchema } = await import("../../shared/schema");
  const store = new DbStorage(); // runs the remaining migrations, 009 included
  const cols = (db.prepare("PRAGMA table_info(motor_telemetry)").all() as Array<{ name: string }>).map((c) => c.name);
  for (const c of ["motorCount", "motor5Rpm", "motor8Rpm", "motor8Temp", "motor8Current"]) assert.ok(cols.includes(c), c);

  const hexa = await store.createMotorTelemetry(insertMotorTelemetrySchema.parse({
    motors: Array.from({ length: 6 }, (_, i) => ({ rpm: 5000 + i * 10, temp: 40 + i, current: 11 + i })),
  }));
  assert.equal(hexa.motorCount, 6);
  const quad = await store.createMotorTelemetry(insertMotorTelemetrySchema.parse({ motor1Rpm: 5100, motor4Rpm: 5150 }));
  assert.equal(quad.motorCount, undefined);

  const rows = await store.getRecentMotorTelemetry(10);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const old = byId.get("old")!;
  assert.equal(old.motor1Rpm, 4800);
  assert.equal(old.motor4Rpm, 4900);
  assert.equal(old.escTemp, 41);
  assert.equal(old.motorCount, undefined, "old rows do not claim a motor count");
  assert.equal("motor5Rpm" in old, false, "old rows do not gain empty motor 5-8 fields");
  const h = byId.get(hexa.id)!;
  assert.equal(h.motorCount, 6);
  assert.equal(h.motor6Rpm, 5050);
  assert.equal(h.motor6Temp, 45);
  assert.equal(h.motor6Current, 16);
  assert.equal(h.motor7Rpm, undefined);
  const q = byId.get(quad.id)!;
  assert.equal(q.motor4Rpm, 5150);
  assert.equal(q.motor2Rpm, null, "motors 1-4 read back as before (null when not sent)");
});
