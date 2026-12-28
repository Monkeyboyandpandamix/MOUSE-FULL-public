/**
 * Mission run records in SQLite (server/services/MissionExecutionService.ts),
 * used for mission runs when USE_DB is set (server/routes/shared.ts
 * setMissionRunRecord / getMissionRun), on a fresh database per run.
 *
 * COV-MRUN: createRun used to store every run under a newly generated id and
 * ignore the id the route had given it, so in USE_DB mode getMissionRun(runId)
 * never found a run, GET /api/missions/runs/:id was 404, stop/complete were
 * 404, and each status change inserted another orphan row.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-mrun-"));
process.env.DATA_DIR = dataDir;

const { runMigrations } = await import("../../server/db/migrate");
const { getDb, closeDb } = await import("../../server/db/client");
const { MissionExecutionService } = await import("../../server/services/MissionExecutionService");
runMigrations();
const svc = new MissionExecutionService();

after(() => {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const base = (over: Record<string, unknown> = {}) => ({
  missionId: "m-1",
  status: "uploading" as const,
  error: null,
  connectionString: "tcp:127.0.0.1:5760",
  commandIds: [] as string[],
  ...over,
});

test("a run is stored under the id the caller gave it (COV-MRUN)", () => {
  const created = svc.createRun({ ...base(), id: "route-run-1" } as any);
  assert.equal(created.id, "route-run-1");
  const back = svc.getRun("route-run-1");
  assert.ok(back, "the run is found by the caller's id");
  assert.equal(back!.missionId, "m-1");
  assert.equal(back!.status, "uploading");
  assert.equal(back!.connectionString, "tcp:127.0.0.1:5760");
  const rows = getDb().prepare("SELECT COUNT(*) AS n FROM mission_runs WHERE missionId = 'm-1'").get() as any;
  assert.equal(rows.n, 1);
});

test("a run without an id gets a generated one that it can be read back by", () => {
  const created = svc.createRun(base({ missionId: "m-2" }) as any);
  assert.match(created.id, /^\d+-[a-z0-9]+$/);
  assert.equal(svc.getRun(created.id)?.missionId, "m-2");
  assert.equal(svc.getRun("no-such-run"), undefined);
});

test("updateRun keeps the id, merges fields and round-trips command ids and progress", () => {
  svc.createRun({ ...base({ missionId: "m-3" }), id: "route-run-3" } as any);
  const updated = svc.updateRun("route-run-3", {
    status: "running",
    commandIds: ["c1", "c2"],
    waypointCount: 4,
    currentWaypointIndex: 2,
    expectedCompletionAt: "2030-01-01T00:00:00.000Z",
  });
  assert.equal(updated?.id, "route-run-3");
  const back = svc.getRun("route-run-3")!;
  assert.equal(back.status, "running");
  assert.deepEqual(back.commandIds, ["c1", "c2"]);
  assert.equal(back.waypointCount, 4);
  assert.equal(back.currentWaypointIndex, 2);
  assert.equal(back.missionId, "m-3", "fields not in the update are kept");
  assert.equal(svc.updateRun("no-such-run", { status: "failed" }), undefined);
});

test("active runs exclude finished ones; a restart fails every unfinished run but keeps its error", () => {
  svc.createRun({ ...base({ missionId: "m-4", status: "running" }), id: "active-1" } as any);
  svc.createRun({ ...base({ missionId: "m-4", status: "arming", error: "earlier problem" }), id: "active-2" } as any);
  svc.createRun({ ...base({ missionId: "m-4", status: "completed" }), id: "done-1" } as any);
  const active = svc.getActiveRuns().map((r) => r.id);
  assert.ok(active.includes("active-1") && active.includes("active-2"));
  assert.ok(!active.includes("done-1"));
  assert.ok(svc.getAllRuns().some((r) => r.id === "done-1"));

  svc.recoverInterruptedRuns();
  assert.deepEqual(svc.getActiveRuns(), []);
  assert.equal(svc.getRun("active-1")!.status, "failed");
  assert.equal(svc.getRun("active-1")!.error, "Mission run interrupted by server restart");
  assert.equal(svc.getRun("active-2")!.error, "earlier problem");
  assert.equal(svc.getRun("done-1")!.status, "completed");
});

test("a malformed commandIds column reads as an empty list", () => {
  svc.createRun({ ...base({ missionId: "m-5" }), id: "bad-json" } as any);
  getDb().prepare("UPDATE mission_runs SET commandIds = '{not json' WHERE id = 'bad-json'").run();
  assert.deepEqual(svc.getRun("bad-json")!.commandIds, []);
});
