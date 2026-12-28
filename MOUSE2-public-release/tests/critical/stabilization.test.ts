import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { normalizeWsTelemetry } from "../../client/src/lib/telemetryNormalize";

test("STAB-1: the stick-correction actuation path is gone", () => {
  // Nothing in the client may send the browser laws' corrections to a vehicle.
  for (const f of [
    "client/src/components/controls/StabilizationActuatorBridge.tsx",
    "client/src/lib/stabilizerActuation.ts",
    "shared/stabilizationActuation.ts",
    // Owner decision 2026-12-08: the display-only browser laws are removed too.
    "client/src/lib/mlStabilizer.ts",
    "client/src/lib/autoStabilizer.ts",
    "client/src/components/controls/MLStabilizationEngine.tsx",
    "client/src/components/controls/AutoStabilizationController.tsx",
  ]) {
    assert.equal(existsSync(f), false, f);
  }
});

test("ws telemetry with flat roll/pitch/yaw gets an attitude object", () => {
  const n = normalizeWsTelemetry({ roll: -10.5, pitch: 1.2, yaw: 90, latitude: 1, longitude: 2, armed: true });
  assert.deepEqual(n.attitude, { roll: -10.5, pitch: 1.2, yaw: 90 });
  assert.deepEqual(n.position, { lat: 1, lng: 2 });
  assert.equal(normalizeWsTelemetry({ latitude: 1 }).attitude, undefined, "no attitude invented");
  const given = { roll: 1, pitch: 2, yaw: 3 };
  assert.equal(normalizeWsTelemetry({ attitude: given, roll: 9, pitch: 9 }).attitude, given);
});


