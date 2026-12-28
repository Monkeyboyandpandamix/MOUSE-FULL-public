import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MAX_TAKEOFF_ALT_M, takeoffAltitudeError } from "../../server/services/takeoffLimits";

test("takeoff altitude: positive, finite and at most the configured ceiling", () => {
  const env = {} as NodeJS.ProcessEnv;
  assert.equal(DEFAULT_MAX_TAKEOFF_ALT_M, 120);
  assert.equal(takeoffAltitudeError(20, env), null);
  assert.equal(takeoffAltitudeError("20", env), null);
  assert.equal(takeoffAltitudeError(120, env), null);
  assert.match(takeoffAltitudeError(120.5, env)!, /limit/);
  assert.match(takeoffAltitudeError(5000, env)!, /limit/);
  for (const bad of [0, -5, NaN, Infinity, "abc", null, ""]) {
    assert.match(takeoffAltitudeError(bad, env)!, /positive/, String(bad));
  }
  assert.equal(takeoffAltitudeError(300, { MOUSE_MAX_TAKEOFF_ALT_M: "400" } as NodeJS.ProcessEnv), null);
  assert.match(takeoffAltitudeError(500, { MOUSE_MAX_TAKEOFF_ALT_M: "400" } as NodeJS.ProcessEnv)!, /400 m/);
  // A nonsense setting falls back to the default rather than lifting the limit.
  assert.match(takeoffAltitudeError(500, { MOUSE_MAX_TAKEOFF_ALT_M: "-1" } as NodeJS.ProcessEnv)!, /120 m/);
});
