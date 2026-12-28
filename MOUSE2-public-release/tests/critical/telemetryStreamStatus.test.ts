import { test } from "node:test";
import assert from "node:assert/strict";
import { describeFeed, FEED_STALE_MS, type TelemetryStreamStatus } from "../../client/src/lib/telemetryStreamStatus";

const base: TelemetryStreamStatus = {
  droneId: "d1",
  connectionString: "udpin:0.0.0.0:14551",
  running: true,
  startedAt: 1000,
  lastRowAt: null,
  rows: 0,
  restarts: 0,
  lastError: null,
};

test("RI-GEO-FEED-b: no stream means the server geofence is off", () => {
  assert.equal(describeFeed(null, 5000).tone, "off");
  assert.match(describeFeed(undefined, 5000).label, /not receiving/);
});

test("RI-GEO-FEED-b: only a recent row counts as live", () => {
  const now = 100_000;
  assert.deepEqual(describeFeed({ ...base, lastRowAt: now - 500, rows: 42 }, now), { label: "Live: 42 positions received", tone: "ok" });
  const stale = describeFeed({ ...base, lastRowAt: now - FEED_STALE_MS - 2000, rows: 42 }, now);
  assert.equal(stale.tone, "warn");
  assert.match(stale.label, /Stale: last position 5 s ago/);
});

test("RI-GEO-FEED-b: errors and connecting are warnings, never live", () => {
  assert.deepEqual(describeFeed(base, 2000), { label: "Connecting…", tone: "warn" });
  assert.deepEqual(describeFeed({ ...base, running: false }, 2000), { label: "Waiting to restart…", tone: "warn" });
  const err = describeFeed({ ...base, running: false, lastError: "link lost" }, 2000);
  assert.equal(err.tone, "warn");
  assert.match(err.label, /link lost/);
});
