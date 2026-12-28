// Live FAA airspace data from the FAA's public services (no API key):
//  - UAS Facility Map and the National Security UAS Flight Restriction layers,
//    from the FAA UAS Data Delivery System (ArcGIS FeatureServers on
//    services6.arcgis.com, the same data the FAA publishes at
//    udds-faa.opendata.arcgis.com), queried by bounding box as GeoJSON;
//  - Temporary Flight Restrictions from tfr.faa.gov (GeoServer WFS shapes,
//    kept only when the NOTAM is on the FAA's current TFR list).
//
// The hosts are fixed here; nothing from a request is used to build a host or
// path (no SSRF). When a live query fails, the last good answer for that area
// is used (up to 24 h old), then the copy bundled in client/public/airspace
// (security layers only). Every answer says which of these it came from.
//
// These maps are advisory: the FAA states they are not real-time and are not
// an authorization to fly.

import { readFile } from "fs/promises";
import path from "path";

export type Bbox = { minLng: number; minLat: number; maxLng: number; maxLat: number };
export type GeoFeature = { type: "Feature"; id?: string | number; geometry: any; properties: Record<string, unknown> };
export type FaaSource = "live" | "cache" | "bundled" | "unavailable";
export type FaaLayerResult = {
  layer: string;
  label: string;
  source: FaaSource;
  fetchedAt: string | null;
  features: GeoFeature[];
  truncated: boolean;
  error?: string;
};

const ARCGIS_BASE = "https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services";
const TFR_WFS_URL =
  "https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC&outputFormat=application/json&srsname=EPSG:4326";
const TFR_LIST_URL = "https://tfr.faa.gov/tfrapi/exportTfrList";

export const FAA_LAYERS = {
  facility: {
    service: "FAA_UAS_FacilityMap_Data",
    label: "UAS Facility Map (LAANC ceilings)",
    pageSize: 2000,
    // 30-arc-second grid cells: keep requests to about a county.
    maxSpanDeg: 1,
    bundledFile: null as string | null,
  },
  national: {
    service: "DoD_Mar_13",
    label: "National Security UAS Flight Restriction",
    pageSize: 1000,
    maxSpanDeg: 4,
    bundledFile: "National_Security_UAS_Flight_Restrictions.geojson",
  },
  part_time: {
    service: "Part_Time_National_Security_UAS_Flight_Restrictions",
    label: "Part-Time National Security UAS Flight Restriction",
    pageSize: 1000,
    maxSpanDeg: 4,
    bundledFile: "Part_Time_National_Security_UAS_Flight_Restrictions.geojson",
  },
  pending: {
    service: "UAS_NSR_Pending",
    label: "Pending National Security UAS Flight Restriction",
    pageSize: 1000,
    maxSpanDeg: 4,
    bundledFile: "Pending_National_Security_UAS_Flight_Restrictions.geojson",
  },
  recreational: {
    service: "Recreational_Flyer_Fixed_Sites",
    label: "Recreational Flyer Fixed Site",
    pageSize: 1000,
    maxSpanDeg: 4,
    bundledFile: null as string | null,
  },
} as const;
export type FaaLayerId = keyof typeof FAA_LAYERS;
export const isFaaLayerId = (v: unknown): v is FaaLayerId => typeof v === "string" && Object.prototype.hasOwnProperty.call(FAA_LAYERS, v);

const FRESH_MS = 15 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;
const TFR_FRESH_MS = 5 * 60 * 1000;
const MAX_PAGES = 10;
const MAX_CACHE_ENTRIES = 200;
const FETCH_TIMEOUT_MS = 12_000;
const HEADERS = { Accept: "application/json", "User-Agent": "MOUSE-GCS/1.0 (ground control station)" };

type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
let fetchImpl: FetchLike = (url, init) => fetch(url, init) as any;
let nowImpl = () => Date.now();
let bundledDir = () => path.resolve(process.cwd(), "client", "public", "airspace");

const layerCache = new Map<string, { at: number; features: GeoFeature[]; truncated: boolean }>();
const bundledCache = new Map<string, GeoFeature[]>();
let tfrCache: { at: number; features: GeoFeature[]; listChecked: boolean } | null = null;

/** Test seam: replace the network, the clock and the bundled-data folder. */
export function __setFaaTestHooks(h: { fetch?: FetchLike; now?: () => number; bundledDir?: string } | null) {
  fetchImpl = h?.fetch ?? ((url, init) => fetch(url, init) as any);
  nowImpl = h?.now ?? (() => Date.now());
  const dir = h?.bundledDir;
  bundledDir = dir ? () => dir : () => path.resolve(process.cwd(), "client", "public", "airspace");
  layerCache.clear();
  bundledCache.clear();
  tfrCache = null;
}

/** Parses "minLng,minLat,maxLng,maxLat"; null unless finite, in range and ordered. */
export function parseBbox(text: unknown): Bbox | null {
  const parts = String(text ?? "").split(",").map((s) => s.trim());
  if (parts.length !== 4 || parts.some((p) => p === "")) return null;
  const [minLng, minLat, maxLng, maxLat] = parts.map(Number);
  if (![minLng, minLat, maxLng, maxLat].every(Number.isFinite)) return null;
  if (minLng < -180 || maxLng > 180 || minLat < -90 || maxLat > 90) return null;
  if (minLng >= maxLng || minLat >= maxLat) return null;
  return { minLng, minLat, maxLng, maxLat };
}

/** A box around a point, radius in metres (for callers that have a centre). */
export function bboxAround(lat: number, lng: number, radiusM: number): Bbox {
  const dLat = radiusM / 111_320;
  const dLng = radiusM / (111_320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
  return {
    minLat: Math.max(-90, lat - dLat),
    maxLat: Math.min(90, lat + dLat),
    minLng: Math.max(-180, lng - dLng),
    maxLng: Math.min(180, lng + dLng),
  };
}

export function bboxTooLarge(layer: FaaLayerId, b: Bbox): boolean {
  const max = FAA_LAYERS[layer].maxSpanDeg;
  return b.maxLng - b.minLng > max || b.maxLat - b.minLat > max;
}

function featureBbox(geometry: any): Bbox | null {
  let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
  const walk = (c: any) => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number" && typeof c[1] === "number") {
      if (!Number.isFinite(c[0]) || !Number.isFinite(c[1])) return;
      minLng = Math.min(minLng, c[0]); maxLng = Math.max(maxLng, c[0]);
      minLat = Math.min(minLat, c[1]); maxLat = Math.max(maxLat, c[1]);
      return;
    }
    for (const x of c) walk(x);
  };
  walk(geometry?.coordinates);
  return Number.isFinite(minLng) ? { minLng, minLat, maxLng, maxLat } : null;
}

export function featuresInBbox(features: GeoFeature[], b: Bbox): GeoFeature[] {
  return features.filter((f) => {
    const fb = featureBbox(f.geometry);
    return !!fb && fb.minLng <= b.maxLng && fb.maxLng >= b.minLng && fb.minLat <= b.maxLat && fb.maxLat >= b.minLat;
  });
}

const cacheKey = (layer: string, b: Bbox) =>
  `${layer}:${b.minLng.toFixed(3)},${b.minLat.toFixed(3)},${b.maxLng.toFixed(3)},${b.maxLat.toFixed(3)}`;

function remember(key: string, features: GeoFeature[], truncated: boolean) {
  layerCache.delete(key);
  layerCache.set(key, { at: nowImpl(), features, truncated });
  while (layerCache.size > MAX_CACHE_ENTRIES) layerCache.delete(layerCache.keys().next().value as string);
}

async function getJson(url: string): Promise<any> {
  const resp = await fetchImpl(url, { headers: HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const body = await resp.json();
  // ArcGIS reports query errors as HTTP 200 with an "error" object.
  if (body && typeof body === "object" && body.error) {
    throw new Error(`service error: ${String(body.error?.message || body.error?.code || "unknown")}`);
  }
  return body;
}

function asFeatures(body: any): GeoFeature[] {
  const list = Array.isArray(body?.features) ? body.features : [];
  return list.filter((f: any) => f && f.geometry && typeof f.geometry === "object") as GeoFeature[];
}

async function queryArcgis(layer: FaaLayerId, b: Bbox): Promise<{ features: GeoFeature[]; truncated: boolean }> {
  const cfg = FAA_LAYERS[layer];
  const out: GeoFeature[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      where: "1=1",
      geometry: `${b.minLng},${b.minLat},${b.maxLng},${b.maxLat}`,
      geometryType: "esriGeometryEnvelope",
      inSR: "4326",
      outSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
      outFields: "*",
      returnGeometry: "true",
      resultOffset: String(page * cfg.pageSize),
      resultRecordCount: String(cfg.pageSize),
      f: "geojson",
    });
    const body = await getJson(`${ARCGIS_BASE}/${cfg.service}/FeatureServer/0/query?${params}`);
    const features = asFeatures(body);
    out.push(...features);
    const more = body?.exceededTransferLimit === true || body?.properties?.exceededTransferLimit === true;
    if (!more || features.length === 0) return { features: out, truncated: false };
  }
  return { features: out, truncated: true };
}

async function bundledFeatures(layer: FaaLayerId): Promise<GeoFeature[] | null> {
  const file = FAA_LAYERS[layer].bundledFile;
  if (!file) return null;
  const hit = bundledCache.get(layer);
  if (hit) return hit;
  try {
    const raw = JSON.parse(await readFile(path.join(bundledDir(), file), "utf-8"));
    const features = asFeatures(raw);
    bundledCache.set(layer, features);
    return features;
  } catch {
    return null;
  }
}

/** One FAA layer inside a box: live, else the last good answer, else the bundled copy. */
export async function getFaaLayer(layer: FaaLayerId, b: Bbox): Promise<FaaLayerResult> {
  const label = FAA_LAYERS[layer].label;
  const key = cacheKey(layer, b);
  const cached = layerCache.get(key);
  const now = nowImpl();
  if (cached && now - cached.at < FRESH_MS) {
    return { layer, label, source: "live", fetchedAt: new Date(cached.at).toISOString(), features: cached.features, truncated: cached.truncated };
  }
  try {
    const { features, truncated } = await queryArcgis(layer, b);
    remember(key, features, truncated);
    return { layer, label, source: "live", fetchedAt: new Date(nowImpl()).toISOString(), features, truncated };
  } catch (err: any) {
    const error = String(err?.message || err);
    if (cached && now - cached.at < STALE_MS) {
      return { layer, label, source: "cache", fetchedAt: new Date(cached.at).toISOString(), features: cached.features, truncated: cached.truncated, error };
    }
    const bundled = await bundledFeatures(layer);
    if (bundled) {
      return { layer, label, source: "bundled", fetchedAt: null, features: featuresInBbox(bundled, b), truncated: false, error };
    }
    return { layer, label, source: "unavailable", fetchedAt: null, features: [], truncated: false, error };
  }
}

const notamIdOf = (key: unknown) => String(key ?? "").split("-")[0].trim();

async function loadTfrs(): Promise<{ features: GeoFeature[]; listChecked: boolean }> {
  const shapes = asFeatures(await getJson(TFR_WFS_URL));
  let active: Map<string, any> | null = null;
  try {
    const list = await getJson(TFR_LIST_URL);
    if (Array.isArray(list)) active = new Map(list.map((t: any) => [String(t?.notam_id ?? "").trim(), t]));
  } catch {
    active = null;
  }
  const features: GeoFeature[] = [];
  for (const f of shapes) {
    const props = f.properties || {};
    const id = notamIdOf(props.NOTAM_KEY);
    const listed = active?.get(id);
    // With the current list, drop shapes of TFRs no longer on it. Without the
    // list, keep every shape: showing an expired TFR is the safe mistake.
    if (active && !listed) continue;
    features.push({
      type: "Feature",
      id: String(props.NOTAM_KEY ?? id),
      geometry: f.geometry,
      properties: {
        notamId: id,
        title: props.TITLE ?? null,
        type: listed?.type ?? props.LEGAL ?? null,
        state: props.STATE ?? listed?.state ?? null,
        facility: props.CNS_LOCATION_ID ?? listed?.facility ?? null,
        description: listed?.description ?? props.TITLE ?? null,
        lastModified: props.LAST_MODIFICATION_DATETIME ?? null,
        detailUrl: id ? `https://tfr.faa.gov/tfr3/?page=detail_${id.replace("/", "_")}` : null,
      },
    });
  }
  return { features, listChecked: active !== null };
}

export type TfrResult = FaaLayerResult & { activeListChecked: boolean };

/** Active TFR shapes inside a box (all of them when no box is given). */
export async function getTfrs(b: Bbox | null): Promise<TfrResult> {
  const label = "Temporary Flight Restriction";
  const now = nowImpl();
  const pick = (features: GeoFeature[]) => (b ? featuresInBbox(features, b) : features);
  if (tfrCache && now - tfrCache.at < TFR_FRESH_MS) {
    return { layer: "tfr", label, source: "live", fetchedAt: new Date(tfrCache.at).toISOString(), features: pick(tfrCache.features), truncated: false, activeListChecked: tfrCache.listChecked };
  }
  try {
    const { features, listChecked } = await loadTfrs();
    tfrCache = { at: nowImpl(), features, listChecked };
    return { layer: "tfr", label, source: "live", fetchedAt: new Date(tfrCache.at).toISOString(), features: pick(features), truncated: false, activeListChecked: listChecked };
  } catch (err: any) {
    const error = String(err?.message || err);
    if (tfrCache && now - tfrCache.at < STALE_MS) {
      return { layer: "tfr", label, source: "cache", fetchedAt: new Date(tfrCache.at).toISOString(), features: pick(tfrCache.features), truncated: false, activeListChecked: tfrCache.listChecked, error };
    }
    return { layer: "tfr", label, source: "unavailable", fetchedAt: null, features: [], truncated: false, activeListChecked: false, error };
  }
}

/** True while a part-time restriction is active (no window given = treat as active). */
export function partTimeActive(props: Record<string, unknown>, at: Date): boolean {
  const t = (v: unknown) => {
    if (v === null || v === undefined || v === "") return null;
    const d = new Date(typeof v === "number" ? v : String(v));
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const start = t(props.ACTIVETIME) || t(props.activeTime) || t(props.ALERTTIME) || t(props.alertTime);
  const end = t(props.ENDTIME) || t(props.endTime);
  return (!start || start <= at) && (!end || end >= at);
}
