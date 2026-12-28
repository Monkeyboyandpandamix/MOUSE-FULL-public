/**
 * Telemetry data (flight logs, motor telemetry, sensor data, BME688, telemetry
 * streams) and airspace/geocoding routes, over HTTP through createApp() with a
 * fake spawner (support/routeHarness.ts).
 *
 * The airspace and geocoding routes call outside services. Here every request
 * to a host other than the test server is answered by a fake (globalThis.fetch
 * for OpenAIP and Nominatim, __setFaaTestHooks for the FAA services), so
 * nothing reaches the network; the fake records each URL and its headers.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useRouteHarness, onBridge, calls, type SpawnCall } from "./support/routeHarness";
import { __setFaaTestHooks } from "../../server/services/faaAirspace";

const h = useRouteHarness();

// ---- Fake outside world ----

type Reply = { status?: number; json?: unknown; throws?: boolean };
let outside: (url: string) => Reply = () => ({ throws: true });
const outsideCalls: Array<{ url: string; headers: Record<string, string> }> = [];
const realFetch = globalThis.fetch;
const emptyBundled = mkdtempSync(path.join(tmpdir(), "mouse-faa-bundled-"));

before(() => {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
    outsideCalls.push({ url, headers });
    const r = outside(url);
    if (r.throws) throw new TypeError("fetch failed (no network in tests)");
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  __setFaaTestHooks({
    fetch: async (url) => {
      outsideCalls.push({ url, headers: {} });
      const r = outside(url);
      if (r.throws) throw new Error("no network in tests");
      return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json ?? {} };
    },
    bundledDir: emptyBundled,
  });
});
after(() => {
  globalThis.fetch = realFetch;
  __setFaaTestHooks(null);
  rmSync(emptyBundled, { recursive: true, force: true });
});

const square = (lng: number, lat: number, props: Record<string, unknown> = {}, d = 0.01) => ({
  type: "Feature",
  properties: props,
  geometry: { type: "Polygon", coordinates: [[[lng, lat], [lng + d, lat], [lng + d, lat + d], [lng, lat + d], [lng, lat]]] },
});

// ---- Flight logs, motor telemetry, sensor data ----

test("flight logs: stored with a position, listed, deleted by an admin only; viewers cannot write", async () => {
  const body = { droneId: "cov-drone-1", latitude: 29.7, longitude: -95.4, altitude: 12, armed: true };
  assert.equal((await h.call("POST", "/api/flight-logs", { role: "viewer", body })).status, 403);
  const made = await h.call("POST", "/api/flight-logs", { role: "operator", body });
  assert.equal(made.status, 200);
  assert.ok(made.json.id);
  const recent = await h.call("GET", "/api/flight-logs/recent?limit=5", { role: "operator" });
  assert.ok(recent.json.some((l: any) => l.id === made.json.id));
  // Deleting a record needs delete_records (admin), not just the flight recorder.
  assert.equal((await h.call("DELETE", `/api/flight-logs/${made.json.id}`, { role: "operator" })).status, 403);
  const del = await h.call("DELETE", `/api/flight-logs/${made.json.id}`, { role: "admin" });
  assert.deepEqual(del.json, { success: true });
  const after = await h.call("GET", "/api/flight-logs/recent?limit=1000", { role: "operator" });
  assert.equal(after.json.some((l: any) => l.id === made.json.id), false);
});

test("motor telemetry: motor numbers outside 1-8 are a 400; a valid frame is stored and listed", async () => {
  const bad = await h.call("POST", "/api/motor-telemetry", { role: "admin", body: { droneId: "d", motor9Rpm: 1000 } });
  assert.equal(bad.status, 400);
  const ok = await h.call("POST", "/api/motor-telemetry", { role: "admin", body: { droneId: "d", motor1Rpm: 1000, motor2Rpm: 1010, motor3Rpm: 990, motor4Rpm: 1005 } });
  assert.equal(ok.status, 200, ok.text);
  const recent = await h.call("GET", "/api/motor-telemetry/recent?limit=2", { role: "viewer" });
  assert.equal(recent.status, 200);
  assert.ok(recent.json.some((t: any) => t.id === ok.json.id));
});

test("sensor data: schema-checked, stored, and read back by sensor type", async () => {
  assert.equal((await h.call("POST", "/api/sensor-data", { role: "operator", body: { sensorId: "s1" } })).status, 400);
  const ok = await h.call("POST", "/api/sensor-data", { role: "operator", body: { sensorType: "lidar", sensorId: "s1", data: { range: 4.2 } } });
  assert.equal(ok.status, 200);
  await h.call("POST", "/api/sensor-data", { role: "operator", body: { sensorType: "sonar", sensorId: "s2", data: { range: 1 } } });
  const lidar = await h.call("GET", "/api/sensor-data/lidar?limit=10", { role: "viewer" });
  assert.equal(lidar.status, 200);
  assert.ok(lidar.json.length >= 1);
  assert.ok(lidar.json.every((d: any) => d.sensorType === "lidar"));
});

// ---- BME688 ----

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const offBoard = !process.env.DEVICE_ROLE && !existsSync("/sys/firmware/devicetree/base/model");

test("BME688 debug (paths, PATH, cwd) is for system_settings only; a viewer gets 403 and nothing runs", async () => {
  const n = calls.length;
  const viewer = await h.call("GET", "/api/bme688/debug", { role: "viewer" });
  assert.equal(viewer.status, 403);
  assert.equal(viewer.text.includes(process.cwd()), false);
  assert.equal(calls.slice(n).length, 0);

  onBridge((c) => (c.script === "bme688_monitor.py" ? { stdout: '{"ok":true}', stderr: "" } : undefined));
  const admin = await h.call("GET", "/api/bme688/debug", { role: "admin" });
  assert.equal(admin.status, 200);
  assert.equal(admin.json.exitCode, 0);
  assert.equal(admin.json.stdout, '{"ok":true}');
});

test("BME688 off the onboard computer: simulated data in development, 503 in production", { skip: !offBoard }, async () => {
  const sim = await h.call("GET", "/api/bme688/read", { role: "viewer" });
  assert.equal(sim.status, 200);
  assert.equal(sim.json.simulated, true);
  assert.equal(sim.json.health_risk_level, "SIMULATED");
  const st = await h.call("GET", "/api/bme688/status", { role: "viewer" });
  assert.deepEqual([st.json.sensorAvailable, st.json.platform], [false, "other"]);

  await withEnv({ NODE_ENV: "production" }, async () => {
    const read = await h.call("GET", "/api/bme688/read", { role: "viewer" });
    assert.equal(read.status, 503);
    assert.equal(read.json.simulated, false);
    assert.equal((await h.call("GET", "/api/bme688/status", { role: "viewer" })).status, 503);
  });
});

test("BME688 on the onboard computer: the script's answer, failure, bad output and a missing interpreter", async () => {
  await withEnv({ DEVICE_ROLE: "ONBOARD" }, async () => {
    let seen: SpawnCall | undefined;
    onBridge((c) => {
      if (c.script !== "bme688_monitor.py") return undefined;
      seen = c;
      return { stdout: c.args[1] === "read" ? { success: true, temperature_c: 21.5 } : { success: true, sensorAvailable: true } };
    });
    const read = await h.call("GET", "/api/bme688/read", { role: "viewer" });
    assert.deepEqual(read.json, { success: true, temperature_c: 21.5 });
    assert.deepEqual(seen!.args.slice(1), ["read", "--json"]);
    const st = await h.call("GET", "/api/bme688/status", { role: "viewer" });
    assert.deepEqual(st.json, { success: true, sensorAvailable: true, platform: "raspberry_pi" });

    onBridge((c) => (c.script === "bme688_monitor.py" ? { stderr: "I2C error", code: 1 } : undefined));
    const fail = await h.call("GET", "/api/bme688/read", { role: "viewer" });
    assert.equal(fail.status, 500);
    assert.equal(fail.json.details, "I2C error");

    onBridge((c) => (c.script === "bme688_monitor.py" ? { stdout: "not json" } : undefined));
    assert.equal((await h.call("GET", "/api/bme688/read", { role: "viewer" })).json.error, "Invalid sensor response");
    assert.equal((await h.call("GET", "/api/bme688/status", { role: "viewer" })).json.message, "BME688 sensor status check failed");

    onBridge((c) => (c.script === "bme688_monitor.py" ? { spawnError: "ENOENT" } : undefined));
    const noPy = await h.call("GET", "/api/bme688/read", { role: "viewer" });
    assert.equal(noPy.status, 500);
    assert.equal(noPy.json.simulated, false, "a missing interpreter is never reported as data");
    const noPySt = await h.call("GET", "/api/bme688/status", { role: "viewer" });
    assert.equal(noPySt.json.sensorAvailable, false);
  });
});

// ---- Telemetry streams (input checks only; starting one is tested in telemetryStream*.test.ts) ----

test("telemetry streams: missing fields 400, unknown drone 404, stopping an unknown stream is a no-op; viewers cannot start one", async () => {
  assert.equal((await h.call("POST", "/api/telemetry/streams", { role: "viewer", body: { droneId: "x", connectionString: "udp:127.0.0.1:14550" } })).status, 403);
  assert.equal((await h.call("POST", "/api/telemetry/streams", { role: "operator", body: { droneId: "x" } })).status, 400);
  const unknown = await h.call("POST", "/api/telemetry/streams", { role: "operator", body: { droneId: "no-such-drone", connectionString: "udp:127.0.0.1:14550" } });
  assert.equal(unknown.status, 404);
  const stop = await h.call("DELETE", "/api/telemetry/streams/no-such-drone", { role: "operator" });
  assert.deepEqual(stop.json, { success: true, stopped: false });
  const list = await h.call("GET", "/api/telemetry/streams", { role: "viewer" });
  assert.equal(list.json.success, true);
});

// ---- OpenAIP restricted airspace ----

test("restricted airspace: 503 without a key; with one the key goes in a header (not the URL), results are filtered and cached", async () => {
  await withEnv({ OPENAIP_API_KEY: undefined }, async () => {
    const r = await h.call("GET", "/api/airspace/restricted?lat=29.7&lng=-95.4", { role: "viewer" });
    assert.equal(r.status, 503);
    assert.equal(r.json.configured, false);
  });
  const key = `k-${Math.random().toString(36).slice(2)}`;
  await withEnv({ OPENAIP_API_KEY: key, OPENAIP_BASE_URL: "https://openaip.test/api/" }, async () => {
    assert.equal((await h.call("GET", "/api/airspace/restricted", { role: "viewer" })).status, 400);

    outside = () => ({
      json: {
        items: [
          { _id: "r1", name: "R-1234 Restricted", geometry: { type: "Polygon", coordinates: [[[-95.4, 29.7], [-95.3, 29.7], [-95.3, 29.8], [-95.4, 29.7]]] } },
          { _id: "c1", name: "Houston Class B", type: "CTR", geometry: { type: "Polygon", coordinates: [[[-95.4, 29.7], [-95.3, 29.7], [-95.3, 29.8]]] } },
          { _id: "p1", name: "Prohibited area", lat: 29.75, lng: -95.35, radius: 500 },
        ],
      },
    });
    const n = outsideCalls.length;
    const r = await h.call("GET", "/api/airspace/restricted?bbox=-95.5,29.6,-95.2,29.9", { role: "viewer" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.zones.map((z: any) => [z.id, z.type]), [["r1", "polygon"], ["p1", "circle"]]);
    const sent = outsideCalls.slice(n);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].url.startsWith("https://openaip.test/api/airspaces?"));
    assert.equal(sent[0].url.includes(key), false, "the API key never goes in the URL");
    assert.equal(sent[0].headers["x-openaip-api-key"], key);

    const again = await h.call("GET", "/api/airspace/restricted?bbox=-95.5,29.6,-95.2,29.9", { role: "viewer" });
    assert.deepEqual(again.json, r.json);
    assert.equal(outsideCalls.length, n + 1, "second answer came from the cache");

    outside = () => ({ status: 429, json: { error: "slow down" } });
    const limited = await h.call("GET", "/api/airspace/restricted?lat=10&lng=10&radiusMeters=5000", { role: "viewer" });
    assert.equal(limited.status, 429);
    assert.equal(limited.json.provider, "openaip");

    outside = () => ({ throws: true });
    const offline = await h.call("GET", "/api/airspace/restricted?lat=11&lng=11", { role: "viewer" });
    assert.equal(offline.status, 200);
    assert.equal(offline.json.offline, true);
    assert.deepEqual(offline.json.zones, []);
  });
});

// ---- FAA layers, static restrictions, TFRs ----

test("FAA layer: layer and bbox are checked; a live answer becomes a FeatureCollection; an outage says so", async () => {
  const badLayer = await h.call("GET", "/api/airspace/faa?layer=nope&bbox=-95.5,29.6,-95.2,29.9", { role: "viewer" });
  assert.equal(badLayer.status, 400);
  assert.equal((await h.call("GET", "/api/airspace/faa?layer=national", { role: "viewer" })).status, 400);
  assert.equal((await h.call("GET", "/api/airspace/faa?layer=national&bbox=-100,20,-90,30", { role: "viewer" })).status, 400);

  outside = (url) => (url.includes("DoD_Mar_13") ? { json: { type: "FeatureCollection", features: [square(-95.4, 29.7, { NAME: "Base" })] } } : { throws: true });
  const live = await h.call("GET", "/api/airspace/faa?layer=national&bbox=-95.5,29.6,-95.2,29.9", { role: "viewer" });
  assert.equal(live.status, 200);
  assert.equal(live.json.type, "FeatureCollection");
  assert.equal(live.json.source, "live");
  assert.equal(live.json.features.length, 1);

  outside = () => ({ throws: true });
  const down = await h.call("GET", "/api/airspace/faa?layer=pending&bbox=-95.5,29.6,-95.2,29.9", { role: "viewer" });
  assert.equal(down.status, 200);
  assert.equal(down.json.source, "unavailable");
  assert.ok(down.json.error);
});

test("static restrictions merge every FAA layer and TFRs into zones and report each source", async () => {
  assert.equal((await h.call("GET", "/api/airspace/static-restricted", { role: "viewer" })).status, 400);
  assert.equal((await h.call("GET", "/api/airspace/static-restricted?bbox=-110,20,-90,40", { role: "viewer" })).status, 400);
  outside = (url) => {
    if (url.includes("DoD_Mar_13")) return { json: { features: [square(-94.4, 30.7, { NAME: "Fort" })] } };
    if (url.includes("tfr")) return { throws: true };
    return { json: { features: [] } };
  };
  const r = await h.call("GET", "/api/airspace/static-restricted?bbox=-94.5,30.6,-94.2,30.9", { role: "viewer" });
  assert.equal(r.status, 200);
  assert.equal(r.json.provider, "faa");
  assert.ok(r.json.zones.some((z: any) => z.name.includes("Fort") && z.type === "polygon"));
  assert.equal(r.json.sources.length, 4);
  const tfr = r.json.sources.find((s: any) => s.layer === "tfr");
  assert.equal(tfr.source, "unavailable");
  assert.ok(tfr.error);
});

test("TFR route: an invalid bbox is a 400; lat/lng picks a box; no position returns all", async () => {
  assert.equal((await h.call("GET", "/api/airspace/tfr?bbox=1,2,3", { role: "viewer" })).status, 400);
  outside = () => ({ throws: true });
  const near = await h.call("GET", "/api/airspace/tfr?lat=29.7&lng=-95.4&radiusMiles=1000", { role: "viewer" });
  assert.equal(near.status, 200);
  assert.equal(near.json.provider, "faa_tfr");
  assert.ok(near.json.bbox, "radius is clamped and a box is built");
  assert.ok(near.json.bbox.maxLat - near.json.bbox.minLat < 7, "at most 200 miles");
  const all = await h.call("GET", "/api/airspace/tfr?lat=999&lng=0", { role: "viewer" });
  assert.equal(all.json.bbox, null);
});

// ---- Geocoding ----

test("geocode: q is required and encoded; provider results pass through; offline is an empty list", async () => {
  assert.equal((await h.call("GET", "/api/geocode", { role: "viewer" })).status, 400);
  outside = () => ({ json: [{ lat: "29.7", lon: "-95.4", display_name: "Houston" }] });
  const n = outsideCalls.length;
  const r = await h.call("GET", `/api/geocode?q=${encodeURIComponent("Rice & Main#1")}`, { role: "viewer" });
  assert.equal(r.status, 200);
  assert.equal(r.json[0].display_name, "Houston");
  const url = new URL(outsideCalls[n].url);
  assert.equal(url.hostname, "nominatim.openstreetmap.org");
  assert.equal(url.searchParams.get("q"), "Rice & Main#1");
  assert.equal(url.searchParams.get("limit"), "5");

  outside = () => ({ status: 503 });
  assert.equal((await h.call("GET", "/api/geocode?q=x", { role: "viewer" })).status, 500);
  outside = () => ({ throws: true });
  assert.deepEqual((await h.call("GET", "/api/geocode?q=x", { role: "viewer" })).json, []);
  assert.equal((await h.call("GET", "/api/geocode?q=x")).status, 401);
});

test("reverse geocode: lat/lon must be numbers in range and cannot add query parameters to the provider URL", async () => {
  outside = () => ({ json: { display_name: "Somewhere" } });
  const n = outsideCalls.length;
  for (const q of ["", "lat=29.7", "lat=abc&lon=1", "lat=91&lon=0", "lat=0&lon=181", `lat=${encodeURIComponent("29.7&format=xml&polygon_geojson=1")}&lon=-95.4`]) {
    const r = await h.call("GET", `/api/reverse-geocode?${q}`, { role: "viewer" });
    assert.equal(r.status, 400, q);
  }
  assert.equal(outsideCalls.length, n, "nothing was sent for a refused request");

  const ok = await h.call("GET", "/api/reverse-geocode?lat=29.7&lon=-95.4", { role: "viewer" });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.display_name, "Somewhere");
  const url = new URL(outsideCalls[n].url);
  assert.deepEqual([...url.searchParams.keys()].sort(), ["format", "lat", "lon"]);
  assert.equal(url.searchParams.get("format"), "json");

  outside = () => ({ status: 500 });
  assert.equal((await h.call("GET", "/api/reverse-geocode?lat=1&lon=1", { role: "viewer" })).status, 500);
});
