import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  __setFaaTestHooks,
  bboxTooLarge,
  featuresInBbox,
  getFaaLayer,
  getTfrs,
  parseBbox,
  partTimeActive,
  type GeoFeature,
} from "../../server/services/faaAirspace";

const box = (minLng: number, minLat: number, maxLng: number, maxLat: number) => ({ minLng, minLat, maxLng, maxLat });
const square = (lng: number, lat: number, d = 0.01): GeoFeature => ({
  type: "Feature",
  geometry: { type: "Polygon", coordinates: [[[lng, lat], [lng + d, lat], [lng + d, lat + d], [lng, lat + d], [lng, lat]]] },
  properties: { OBJECTID: `${lng},${lat}` },
});
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

let clock = 1_000_000;
let calls: string[] = [];
let responder: (url: string) => any = () => { throw new Error("no network in tests"); };
const bundled = mkdtempSync(path.join(tmpdir(), "faa-bundled-"));
writeFileSync(
  path.join(bundled, "National_Security_UAS_Flight_Restrictions.geojson"),
  JSON.stringify({ type: "FeatureCollection", features: [square(-95.4, 29.7), square(10, 10)] }),
);

beforeEach(() => {
  clock = 1_000_000;
  calls = [];
  responder = () => { throw new Error("no network in tests"); };
  __setFaaTestHooks({
    fetch: async (url) => { calls.push(url); return responder(url); },
    now: () => clock,
    bundledDir: bundled,
  });
});

test("parseBbox accepts only finite, ordered, in-range boxes", () => {
  assert.deepEqual(parseBbox("-95.5,29.6,-95.2,29.9"), box(-95.5, 29.6, -95.2, 29.9));
  for (const bad of ["", "1,2,3", "a,b,c,d", "-95,29,-96,30", "0,91,1,92", "-181,0,0,1", "1,1,1,2", ",1,2,3", "NaN,1,2,3"]) {
    assert.equal(parseBbox(bad), null, bad);
  }
});

test("the Facility Map is limited to small areas, security layers to larger ones", () => {
  assert.equal(bboxTooLarge("facility", box(-96, 29, -94.5, 30)), true);
  assert.equal(bboxTooLarge("facility", box(-95.5, 29.6, -95.2, 29.9)), false);
  assert.equal(bboxTooLarge("national", box(-96, 29, -94.5, 30)), false);
});

test("queries the FAA FeatureServer by envelope and follows pages", async () => {
  responder = (url) => {
    const offset = Number(new URL(url).searchParams.get("resultOffset"));
    return offset === 0
      ? ok({ type: "FeatureCollection", features: [square(-95.4, 29.7)], properties: { exceededTransferLimit: true } })
      : ok({ type: "FeatureCollection", features: [square(-95.3, 29.7)] });
  };
  const r = await getFaaLayer("facility", box(-95.5, 29.6, -95.2, 29.9));
  assert.equal(r.source, "live");
  assert.equal(r.features.length, 2);
  assert.equal(r.truncated, false);
  assert.equal(calls.length, 2);
  const u = new URL(calls[0]);
  assert.equal(u.host, "services6.arcgis.com");
  assert.match(u.pathname, /FAA_UAS_FacilityMap_Data\/FeatureServer\/0\/query$/);
  assert.equal(u.searchParams.get("geometry"), "-95.5,29.6,-95.2,29.9");
  assert.equal(u.searchParams.get("geometryType"), "esriGeometryEnvelope");
  assert.equal(u.searchParams.get("inSR"), "4326");
  assert.equal(u.searchParams.get("f"), "geojson");
});

test("an ArcGIS error reply (HTTP 200 with error) is a failure, not an empty map", async () => {
  responder = () => ok({ error: { code: 400, message: "Invalid query" } });
  const r = await getFaaLayer("facility", box(-95.5, 29.6, -95.2, 29.9));
  assert.equal(r.source, "unavailable");
  assert.match(String(r.error), /Invalid query/);
});

test("answers are cached for 15 minutes, then the last good answer covers an outage for 24 h", async () => {
  const b = box(-95.5, 29.6, -95.2, 29.9);
  responder = () => ok({ features: [square(-95.4, 29.7)] });
  assert.equal((await getFaaLayer("national", b)).source, "live");
  clock += 5 * 60 * 1000;
  assert.equal((await getFaaLayer("national", b)).source, "live");
  assert.equal(calls.length, 1, "served from cache within 15 min");

  responder = () => ({ ok: false, status: 503, json: async () => ({}) });
  clock += 20 * 60 * 1000;
  const stale = await getFaaLayer("national", b);
  assert.equal(stale.source, "cache");
  assert.equal(stale.features.length, 1);
  assert.match(String(stale.error), /503/);
});

test("with no network and no cache, security layers fall back to the bundled copy (filtered to the box)", async () => {
  const r = await getFaaLayer("national", box(-95.5, 29.6, -95.2, 29.9));
  assert.equal(r.source, "bundled");
  assert.equal(r.features.length, 1);
  const none = await getFaaLayer("facility", box(-95.5, 29.6, -95.2, 29.9));
  assert.equal(none.source, "unavailable", "the Facility Map has no bundled copy");
});

test("TFR shapes are kept only while their NOTAM is on the FAA's current list", async () => {
  responder = (url) => {
    if (url.includes("geoserver")) {
      return ok({
        features: [
          { ...square(-97.2, 26.1), properties: { NOTAM_KEY: "6/1403-1-FDC-F", TITLE: "MIDDLEBURG, VA", LEGAL: "VIP" } },
          { ...square(-97.1, 26.0), properties: { NOTAM_KEY: "5/6914-1-FDC-F", TITLE: "Expired", LEGAL: "SECURITY" } },
        ],
      });
    }
    return ok([{ notam_id: "6/1403", type: "VIP", state: "VA", description: "Middleburg" }]);
  };
  const r = await getTfrs(null);
  assert.equal(r.source, "live");
  assert.equal(r.activeListChecked, true);
  assert.deepEqual(r.features.map((f) => f.properties.notamId), ["6/1403"]);
  assert.equal(r.features[0].properties.type, "VIP");
});

test("without the TFR list every shape is kept (an expired TFR shown is the safe mistake)", async () => {
  responder = (url) => {
    if (url.includes("geoserver")) return ok({ features: [{ ...square(-97.2, 26.1), properties: { NOTAM_KEY: "5/6914-1-FDC-F" } }] });
    throw new Error("list down");
  };
  const r = await getTfrs(null);
  assert.equal(r.activeListChecked, false);
  assert.equal(r.features.length, 1);
});

test("TFRs are filtered to the requested box", async () => {
  responder = (url) =>
    url.includes("geoserver")
      ? ok({ features: [{ ...square(-97.2, 26.1), properties: { NOTAM_KEY: "1/1-1" } }, { ...square(10, 10), properties: { NOTAM_KEY: "1/2-1" } }] })
      : ok([{ notam_id: "1/1" }, { notam_id: "1/2" }]);
  const r = await getTfrs(box(-98, 25, -96, 27));
  assert.deepEqual(r.features.map((f) => f.properties.notamId), ["1/1"]);
});

test("featuresInBbox handles MultiPolygons and skips features without coordinates", () => {
  const multi: GeoFeature = {
    type: "Feature",
    geometry: { type: "MultiPolygon", coordinates: [[[[50, 50], [51, 50], [51, 51], [50, 50]]], [[[-95.4, 29.7], [-95.39, 29.7], [-95.39, 29.71], [-95.4, 29.7]]]] },
    properties: {},
  };
  const empty: GeoFeature = { type: "Feature", geometry: { type: "Polygon", coordinates: [] }, properties: {} };
  assert.equal(featuresInBbox([multi, empty], box(-95.5, 29.6, -95.2, 29.9)).length, 1);
});

test("part-time restrictions are active only inside their window", () => {
  const at = new Date("2026-12-07T12:00:00Z");
  assert.equal(partTimeActive({ ACTIVETIME: "2026-12-07T10:00:00Z", ENDTIME: "2026-12-07T14:00:00Z" }, at), true);
  assert.equal(partTimeActive({ ACTIVETIME: "2026-12-07T13:00:00Z", ENDTIME: "2026-12-07T14:00:00Z" }, at), false);
  assert.equal(partTimeActive({ ENDTIME: "2026-12-07T11:00:00Z" }, at), false);
  assert.equal(partTimeActive({ ACTIVETIME: Date.parse("2026-12-07T10:00:00Z") }, at), true, "epoch milliseconds (ArcGIS dates)");
  assert.equal(partTimeActive({}, at), true, "no window: treat as active");
});
