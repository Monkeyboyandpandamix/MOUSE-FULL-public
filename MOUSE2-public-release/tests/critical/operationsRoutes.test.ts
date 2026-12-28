/**
 * Operations records API (server/routes/operations.ts) over HTTP through the
 * real app: permissions, validation, partial updates that keep the fields not
 * sent, aircraft deletion unlinking batteries, the summary, and the AI brief
 * refusing while it is switched off. Passwords are random per run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness } from "./support/routeHarness";
import { parseOpsUpdate } from "../../server/routes/operations";
import { aiBaseUrlProblem } from "../../server/services/AiAdvisorService";
import { insertOpsCustomerSchema, isMaintenanceDue } from "../../shared/schema";

const h = useRouteHarness();

test("view-only users cannot read operations records; operators can read and change them", async () => {
  assert.equal((await h.call("GET", "/api/ops/customers", { role: "viewer" })).status, 403);
  assert.equal((await h.call("GET", "/api/ops/summary", { role: "viewer" })).status, 403);
  assert.equal((await h.call("GET", "/api/ops/customers")).status, 401);
  assert.equal((await h.call("POST", "/api/ops/customers", { role: "viewer", body: { name: "X" } })).status, 403);

  const created = await h.call("POST", "/api/ops/customers", { role: "operator", body: { name: "Acme Survey", email: "ops@acme.test" } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.status, "lead", "default status");
  const list = await h.call("GET", "/api/ops/customers", { role: "operator" });
  assert.equal(list.status, 200);
  assert.ok(list.json.some((c: any) => c.id === created.json.id));
});

test("create validates the body and ignores id and timestamps sent by the client", async () => {
  const bad = await h.call("POST", "/api/ops/aircraft", { role: "admin", body: { name: "Quad", manufacturer: "Holybro", model: "X500", flightHours: -1 } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /flightHours/);
  assert.equal((await h.call("POST", "/api/ops/customers", { role: "admin", body: { name: "B", email: "not-an-email" } })).status, 400);

  const r = await h.call("POST", "/api/ops/aircraft", {
    role: "admin",
    body: { id: "chosen", createdAt: "1999-01-01", name: "Quad", manufacturer: "Holybro", model: "X500" },
  });
  assert.equal(r.status, 201, r.text);
  assert.notEqual(r.json.id, "chosen");
  assert.notEqual(r.json.createdAt, "1999-01-01");
});

test("an update changes only the fields sent (defaults are not re-applied)", async () => {
  const c = await h.call("POST", "/api/ops/customers", { role: "admin", body: { name: "Keep", status: "vip", phone: "555" } });
  const up = await h.call("PATCH", `/api/ops/customers/${c.json.id}`, { role: "admin", body: { notes: "called back" } });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.status, "vip", "status not reset to the default");
  assert.equal(up.json.phone, "555");
  assert.equal(up.json.notes, "called back");
  assert.equal(up.json.createdAt, c.json.createdAt);

  assert.equal((await h.call("PATCH", `/api/ops/customers/${c.json.id}`, { role: "admin", body: { status: "nope" } })).status, 400);
  assert.equal((await h.call("PATCH", "/api/ops/customers/missing", { role: "admin", body: { notes: "x" } })).status, 404);
  assert.equal((await h.call("PATCH", `/api/ops/customers/${c.json.id}`, { role: "viewer", body: { notes: "x" } })).status, 403);
});

test("deleting an aircraft unassigns its batteries", async () => {
  const a = await h.call("POST", "/api/ops/aircraft", { role: "admin", body: { name: "Hex", manufacturer: "Tarot", model: "680" } });
  const b = await h.call("POST", "/api/ops/batteries", { role: "admin", body: { label: "Pack 1", aircraftId: a.json.id } });
  assert.equal(b.status, 201, b.text);
  assert.equal((await h.call("DELETE", `/api/ops/aircraft/${a.json.id}`, { role: "admin" })).status, 200);
  const batteries = await h.call("GET", "/api/ops/batteries", { role: "operator" });
  assert.equal(batteries.json.find((x: any) => x.id === b.json.id)?.aircraftId, null);
});

test("summary counts overdue maintenance as due", async () => {
  const before = (await h.call("GET", "/api/ops/summary", { role: "operator" })).json.dueMaintenance;
  const a = await h.call("POST", "/api/ops/aircraft", { role: "admin", body: { name: "Plane", manufacturer: "Make", model: "M" } });
  await h.call("POST", "/api/ops/maintenance", { role: "admin", body: { entityType: "aircraft", entityId: a.json.id, title: "Prop check", dueDate: "2000-01-01" } });
  await h.call("POST", "/api/ops/maintenance", { role: "admin", body: { entityType: "aircraft", entityId: a.json.id, title: "Done", status: "completed", dueDate: "2000-01-01" } });
  await h.call("POST", "/api/ops/maintenance", { role: "admin", body: { entityType: "aircraft", entityId: a.json.id, title: "Later", dueDate: "2999-01-01" } });
  const after = await h.call("GET", "/api/ops/summary", { role: "operator" });
  assert.equal(after.status, 200);
  assert.equal(after.json.dueMaintenance, before + 1);
});

test("the AI brief is off by default and says so instead of calling out", async () => {
  const status = await h.call("GET", "/api/ai/status", { role: "operator" });
  assert.equal(status.status, 200);
  assert.equal(status.json.status, "disabled");
  const brief = await h.call("POST", "/api/ai/operations-brief", { role: "operator" });
  assert.equal(brief.status, 409);
  assert.match(brief.json.error, /disabled/);
  assert.equal((await h.call("POST", "/api/ai/operations-brief", { role: "viewer" })).status, 403);
});

test("parseOpsUpdate keeps only the keys sent and rejects non-objects", () => {
  const r = parseOpsUpdate(insertOpsCustomerSchema, { notes: "x" });
  assert.ok(r.success);
  assert.deepEqual(r.data, { notes: "x" });
  assert.equal(parseOpsUpdate(insertOpsCustomerSchema, null).success, false);
  assert.equal(parseOpsUpdate(insertOpsCustomerSchema, [1]).success, false);
});

test("AI server URL: http(s) only, no credentials, no link-local or metadata hosts", () => {
  assert.equal(aiBaseUrlProblem("http://127.0.0.1:11434"), null);
  assert.equal(aiBaseUrlProblem("https://ollama.lan:11434"), null);
  assert.match(String(aiBaseUrlProblem("file:///etc/passwd")), /http/);
  assert.match(String(aiBaseUrlProblem("http://169.254.169.254")), /link-local/);
  assert.match(String(aiBaseUrlProblem("http://[fe80::1]:80")), /link-local/);
  assert.match(String(aiBaseUrlProblem("http://metadata.google.internal")), /metadata/);
  assert.match(String(aiBaseUrlProblem("http://u:p@host")), /credentials/);
  assert.match(String(aiBaseUrlProblem("not a url")), /valid/);
});

test("isMaintenanceDue: marked due, or not completed and due today or earlier", () => {
  const now = new Date("2026-06-15T12:00:00");
  assert.equal(isMaintenanceDue({ status: "due", dueDate: null }, now), true);
  assert.equal(isMaintenanceDue({ status: "scheduled", dueDate: "2026-06-15" }, now), true);
  assert.equal(isMaintenanceDue({ status: "scheduled", dueDate: "2026-06-16T09:00:00" }, now), false);
  assert.equal(isMaintenanceDue({ status: "completed", dueDate: "2000-01-01" }, now), false);
  assert.equal(isMaintenanceDue({ status: "scheduled", dueDate: "garbage" }, now), false);
});
