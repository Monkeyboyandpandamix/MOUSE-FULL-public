/**
 * FCStateService: what the server records as applied to each flight controller
 * (mission, fence, profile hashes), on a fresh migrated SQLite database.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-fcstate-"));
let svc: import("../../server/services/FCStateService").FCStateService;
let closeDb: () => void;

before(async () => {
  process.env.DATA_DIR = dataDir;
  const { runMigrations } = await import("../../server/db/migrate");
  ({ closeDb } = await import("../../server/db/client"));
  runMigrations();
  const { FCStateService } = await import("../../server/services/FCStateService");
  svc = new FCStateService();
});

after(() => {
  closeDb?.();
  rmSync(dataDir, { recursive: true, force: true });
});

test("an unknown drone has no applied state", () => {
  assert.equal(svc.getState("never-seen"), undefined);
});

test("the first record of each kind creates the row with the other hashes empty", () => {
  svc.recordMissionApplied("d-mission", "m1", "user-1");
  const m = svc.getState("d-mission")!;
  assert.deepEqual(
    { ...m, appliedAt: "t", mission: { ...m.mission, appliedAt: "t" } },
    {
      droneId: "d-mission", missionHash: "m1", fenceHash: null, profileHash: null, appliedAt: "t", appliedBy: "user-1",
      mission: { hash: "m1", appliedAt: "t", appliedBy: "user-1" }, fence: null, profile: null,
    },
  );
  svc.recordFenceApplied("d-fence", "f1");
  const f = svc.getState("d-fence")!;
  assert.equal(f.fenceHash, "f1");
  assert.equal(f.missionHash, null);
  assert.equal(f.appliedBy, null, "no user recorded as null, not undefined");
  svc.recordProfileApplied("d-profile", "p1", "user-2");
  const p = svc.getState("d-profile")!;
  assert.equal(p.profileHash, "p1");
  assert.equal(p.missionHash, null);
  assert.equal(p.fenceHash, null);
  assert.ok(!Number.isNaN(Date.parse(p.appliedAt)));
});

test("later records update only their own hash and keep the others", () => {
  const id = "d-all";
  svc.recordMissionApplied(id, "m1", "u1");
  svc.recordFenceApplied(id, "f1", "u2");
  svc.recordProfileApplied(id, "p1", "u3");
  let s = svc.getState(id)!;
  assert.deepEqual([s.missionHash, s.fenceHash, s.profileHash], ["m1", "f1", "p1"]);
  // appliedAt/appliedBy describe the most recent write of any kind.
  assert.equal(s.appliedBy, "u3");

  svc.recordMissionApplied(id, "m2");
  s = svc.getState(id)!;
  assert.deepEqual([s.missionHash, s.fenceHash, s.profileHash], ["m2", "f1", "p1"]);
  assert.equal(s.appliedBy, null);
  svc.recordFenceApplied(id, "f2", "u4");
  assert.equal(svc.getState(id)!.fenceHash, "f2");
  assert.equal(svc.getState(id)!.missionHash, "m2");
});

test("drones are independent", () => {
  svc.recordMissionApplied("d-a", "ma");
  svc.recordMissionApplied("d-b", "mb");
  assert.equal(svc.getState("d-a")!.missionHash, "ma");
  assert.equal(svc.getState("d-b")!.missionHash, "mb");
});

test("appliedAt moves forward on each record", async () => {
  svc.recordFenceApplied("d-time", "f1");
  const t1 = Date.parse(svc.getState("d-time")!.appliedAt);
  await new Promise((r) => setTimeout(r, 5));
  svc.recordFenceApplied("d-time", "f2");
  assert.ok(Date.parse(svc.getState("d-time")!.appliedAt) > t1);
});

test("FC-STATE-TIME: each kind keeps its own time and user", async () => {
  const id = "d-per-kind";
  svc.recordMissionApplied(id, "m1", "alice");
  const missionAt = svc.getState(id)!.mission!.appliedAt;
  await new Promise((r) => setTimeout(r, 5));
  svc.recordFenceApplied(id, "f1", "bob");
  const s = svc.getState(id)!;
  assert.deepEqual(s.mission, { hash: "m1", appliedAt: missionAt, appliedBy: "alice" }, "the fence upload left the mission record alone");
  assert.equal(s.fence!.appliedBy, "bob");
  assert.ok(s.fence!.appliedAt! > missionAt!);
  assert.equal(s.appliedBy, "bob", "the overall fields still describe the latest write");
  assert.equal(s.profile, null);
});

test("FC-STATE-TIME: rows written before migration 008 get their one time/user copied to each kind they have", async () => {
  const { getDb } = await import("../../server/db/client");
  const db = getDb();
  // As an older server would have left it, before the per-kind columns were filled.
  db.prepare("INSERT INTO fc_applied_state (droneId, missionHash, fenceHash, profileHash, appliedAt, appliedBy) VALUES (?, ?, ?, ?, ?, ?)")
    .run("d-legacy", "m0", "f0", null, "2026-01-01T00:00:00.000Z", "old-user");
  const sql = (await import("node:fs")).readFileSync(path.join(process.cwd(), "server/db/migrations/008_fc_applied_state_per_kind.sql"), "utf8");
  for (const stmt of sql.split(";").map((x) => x.replace(/--.*$/gm, "").trim()).filter((x) => x.startsWith("UPDATE"))) db.exec(stmt);
  const s = svc.getState("d-legacy")!;
  assert.deepEqual(s.mission, { hash: "m0", appliedAt: "2026-01-01T00:00:00.000Z", appliedBy: "old-user" });
  assert.deepEqual(s.fence, { hash: "f0", appliedAt: "2026-01-01T00:00:00.000Z", appliedBy: "old-user" });
  assert.equal(s.profile, null);
});
