import test from "node:test";
import assert from "node:assert/strict";
import { apiPermissionForRequest, normalizeApiPath, hasServerPermission } from "../../server/routes/middleware";
import { ROLE_PERMISSIONS } from "../../shared/permissions";

const viewer = { userId: "v", role: "viewer", name: "V", createdAt: Date.now() };
const operator = { userId: "o", role: "operator", name: "O", createdAt: Date.now() };
const admin = { userId: "a", role: "admin", name: "A", createdAt: Date.now() };

test("normalizeApiPath canonicalises case, duplicate and trailing slashes", () => {
  assert.equal(normalizeApiPath("/API/Drone/Follow"), "/api/drone/follow");
  assert.equal(normalizeApiPath("/api//drone///follow/"), "/api/drone/follow");
  assert.equal(normalizeApiPath("/"), "/");
  assert.equal(normalizeApiPath(""), "");
});

test("AUD-SEC-003: mixed-case paths get the same permission as canonical paths", () => {
  const cases: Array<[string, string, string]> = [
    ["/api/drone/follow", "POST", "flight_control"],
    ["/api/license-plates", "POST", "camera_control"],
    ["/api/flight-logs/1", "DELETE", "delete_records"],
    ["/api/flight-sessions/1", "DELETE", "delete_records"],
    ["/api/backlog/clear", "POST", "system_settings"],
    ["/api/motor-telemetry", "POST", "system_settings"],
    ["/api/sensor-data", "POST", "system_settings"],
    ["/api/telemetry/record", "POST", "system_settings"],
    ["/api/mapping/3d/reset", "POST", "system_settings"],
    ["/api/admin/users", "GET", "user_management"],
  ];
  for (const [p, method, perm] of cases) {
    for (const variant of [p, p.toUpperCase(), p.replace("/api/", "/Api/"), `${p}/`, p.replace(/\//g, "//")]) {
      assert.equal(apiPermissionForRequest(variant, method), perm, `${method} ${variant}`);
    }
  }
});

test("viewer is denied every sensitive operation; admin is allowed", () => {
  const sensitive: Array<[string, string, any?]> = [
    ["/API/Drone/follow", "POST"],
    ["/api/mavlink/vehicle/action", "POST", { action: "arm" }],
    ["/api/mavlink/vehicle/action", "POST", { action: "takeoff" }],
    ["/api/commands/dispatch", "POST", { commandType: "abort" }],
    ["/api/mavlink/mission/upload", "POST"],
    ["/api/mavlink/fence/upload", "POST"],
    ["/api/cloud/config", "POST"],
    ["/api/admin/users", "POST"],
  ];
  for (const [p, m, body] of sensitive) {
    const perm = apiPermissionForRequest(p, m, body);
    assert.ok(perm, `${m} ${p} must require a permission`);
    assert.equal(hasServerPermission(viewer, perm!), false, `viewer must be denied ${m} ${p}`);
    assert.equal(hasServerPermission(admin, perm!), true);
  }
});

test("AUD-SEC-004: operators cannot rewrite the cloud backend configuration", () => {
  const perm = apiPermissionForRequest("/api/cloud/config", "POST");
  assert.equal(perm, "user_management");
  assert.equal(hasServerPermission(operator, perm!), false);
  assert.equal(apiPermissionForRequest("/api/cloud/config", "GET"), "system_settings");
  assert.equal(hasServerPermission(operator, "system_settings"), true);
});

test("AUD-SEC-008: arm/disarm/reboot are gated by the body action, not the path", () => {
  for (const action of ["arm", "disarm", "reboot", "ARM"]) {
    assert.equal(apiPermissionForRequest("/api/mavlink/vehicle/action", "POST", { action }), "arm_disarm");
  }
  for (const action of ["takeoff", "set_mode", "gimbal", undefined]) {
    assert.equal(apiPermissionForRequest("/api/mavlink/vehicle/action", "POST", { action }), "flight_control");
  }
  assert.equal(apiPermissionForRequest("/api/commands/dispatch", "POST", { commandType: "abort" }), "arm_disarm");
  assert.equal(apiPermissionForRequest("/api/commands/dispatch", "POST", { type: "terminal" }), "run_terminal");
  assert.equal(apiPermissionForRequest("/api/commands/dispatch", "POST", { type: "rtl" }), "flight_control");
});

test("unknown roles get no permissions; null session is denied", () => {
  assert.equal(hasServerPermission(null, "view_map"), false);
  assert.equal(hasServerPermission({ ...viewer, role: "superuser" }, "view_map"), false);
  assert.equal(hasServerPermission({ ...viewer, role: "ADMIN" }, "user_management"), true);
});

test("role table: viewer is read-only, only admin manages users", () => {
  assert.deepEqual([...ROLE_PERMISSIONS.viewer].sort(), ["view_camera", "view_map", "view_telemetry"]);
  assert.equal(ROLE_PERMISSIONS.operator.includes("user_management"), false);
  assert.equal(ROLE_PERMISSIONS.operator.includes("delete_records"), false);
});
