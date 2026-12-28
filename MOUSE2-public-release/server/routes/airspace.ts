// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import {
  airspaceCache,
  AirspaceZone,
  safeNumber,
  buildBoundingBoxFromCenter,
  parseBboxParam,
  normalizeStaticGeoJsonToZones,
  normalizeRestrictedZonesFromProvider,
} from "./shared";
import type { RouteDeps } from "./deps";
import {
  FAA_LAYERS,
  isFaaLayerId,
  parseBbox,
  bboxAround,
  bboxTooLarge,
  getFaaLayer,
  getTfrs,
  partTimeActive,
} from "../services/faaAirspace";

/** Most areas kept at once. Each map view or vehicle position is its own key. */
const AIRSPACE_CACHE_MAX = 200;

/**
 * Caches one area's answer for 2 minutes. Expired areas are dropped on every
 * write and the oldest go first past AIRSPACE_CACHE_MAX: entries used to be
 * kept forever, one per bounding box ever asked for (S9).
 */
function rememberAirspace(key: string, payload: unknown): void {
  const now = Date.now();
  airspaceCache.forEach((v, k) => {
    if (v.expiresAt <= now) airspaceCache.delete(k);
  });
  airspaceCache.delete(key);
  airspaceCache.set(key, { payload, expiresAt: now + 2 * 60 * 1000 });
  while (airspaceCache.size > AIRSPACE_CACHE_MAX) {
    const oldest = airspaceCache.keys().next().value;
    if (oldest === undefined) break;
    airspaceCache.delete(oldest);
  }
}

export function registerAirspaceRoutes(app: Express, deps: RouteDeps): void {
  // Geocoding API (proxy for Nominatim with proper headers)
  app.get("/api/airspace/restricted", async (req, res) => {
    try {
      const apiKey = process.env.OPENAIP_API_KEY;
      const apiBase = (process.env.OPENAIP_BASE_URL || "https://api.core.openaip.net/api").replace(/\/+$/, "");

      if (!apiKey) {
        return res.status(503).json({
          provider: "openaip",
          configured: false,
          zones: [],
          message: "OPENAIP_API_KEY is not configured",
        });
      }

      const bboxRaw = String(req.query.bbox || "").trim();
      const lat = safeNumber(req.query.lat);
      const lng = safeNumber(req.query.lng);
      const radiusMeters = Math.max(1000, Math.min(200000, safeNumber(req.query.radiusMeters) ?? 30000));

      let bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number } | null = parseBboxParam(bboxRaw);
      if (!bbox && lat != null && lng != null) {
        bbox = buildBoundingBoxFromCenter(lat, lng, radiusMeters);
      }
      if (!bbox) {
        return res.status(400).json({
          error: "Provide either bbox=minLng,minLat,maxLng,maxLat or lat/lng query params",
        });
      }

      const cacheKey = `${bbox.minLng.toFixed(4)},${bbox.minLat.toFixed(4)},${bbox.maxLng.toFixed(4)},${bbox.maxLat.toFixed(4)}`;
      const cached = airspaceCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return res.json(cached.payload);
      }

      const providerUrl = new URL(`${apiBase}/airspaces`);
      providerUrl.searchParams.set("bbox", `${bbox.minLng},${bbox.minLat},${bbox.maxLng},${bbox.maxLat}`);
      providerUrl.searchParams.set("limit", "250");

      let providerResp: Response;
      try {
        providerResp = await fetch(providerUrl.toString(), {
          headers: {
            "Accept": "application/json",
            "User-Agent": "MOUSE-GCS/1.0 (Ground Control Station)",
            "x-openaip-api-key": apiKey,
            "apiKey": apiKey,
          },
          signal: AbortSignal.timeout(8000),
        });
      } catch (networkErr) {
        // Offline / network-denied — return empty zones so client can operate
        console.warn("[airspace] Provider unreachable (offline):", (networkErr as Error)?.message);
        return res.json({
          provider: "openaip",
          configured: true,
          offline: true,
          bbox: bbox!,
          zones: [],
          message: "Airspace data unavailable offline; using local/cached zones only",
        });
      }

      if (!providerResp.ok) {
        const body = await providerResp.text();
        return res.status(providerResp.status).json({
          error: "Failed to fetch restricted airspace",
          provider: "openaip",
          status: providerResp.status,
          details: body.slice(0, 300),
        });
      }

      const raw = await providerResp.json();
      const zones = normalizeRestrictedZonesFromProvider(raw);

      const payload = {
        provider: "openaip",
        configured: true,
        bbox,
        zones,
        fetchedAt: new Date().toISOString(),
      };
      rememberAirspace(cacheKey, payload);

      res.json(payload);
    } catch (error) {
      console.error("Restricted airspace fetch error:", error);
      res.status(500).json({ error: "Failed to fetch restricted airspace" });
    }
  });

  // Live FAA layers (server/services/faaAirspace.ts): ?layer=<id>&bbox=minLng,minLat,maxLng,maxLat
  app.get("/api/airspace/faa", async (req, res) => {
    const layer = String(req.query.layer || "");
    if (!isFaaLayerId(layer)) {
      return res.status(400).json({ error: `layer must be one of: ${Object.keys(FAA_LAYERS).join(", ")}` });
    }
    const bbox = parseBbox(req.query.bbox);
    if (!bbox) return res.status(400).json({ error: "bbox=minLng,minLat,maxLng,maxLat is required" });
    if (bboxTooLarge(layer, bbox)) {
      return res.status(400).json({ error: `bbox is too large for ${layer}: at most ${FAA_LAYERS[layer].maxSpanDeg} degrees per side` });
    }
    const result = await getFaaLayer(layer, bbox);
    res.json({ type: "FeatureCollection", ...result, bbox });
  });

  // Every FAA restriction in an area as zones, for the mission planner: national-security,
  // pending, part-time (active now) and TFRs.
  app.get("/api/airspace/static-restricted", async (req, res) => {
    const bbox = parseBbox(req.query.bbox);
    if (!bbox) return res.status(400).json({ error: "bbox=minLng,minLat,maxLng,maxLat is required" });
    if (bboxTooLarge("national", bbox)) {
      return res.status(400).json({ error: `bbox is too large: at most ${FAA_LAYERS.national.maxSpanDeg} degrees per side` });
    }
    const [national, pending, partTime, tfr] = await Promise.all([
      getFaaLayer("national", bbox),
      getFaaLayer("pending", bbox),
      getFaaLayer("part_time", bbox),
      getTfrs(bbox),
    ]);
    const now = new Date();
    const partTimeActiveNow = partTime.features.filter((f) => partTimeActive((f.properties || {}) as Record<string, unknown>, now));
    const zones: AirspaceZone[] = [
      ...normalizeStaticGeoJsonToZones({ features: national.features }, national.label),
      ...normalizeStaticGeoJsonToZones({ features: pending.features }, pending.label),
      ...normalizeStaticGeoJsonToZones({ features: partTimeActiveNow }, `${partTime.label} (active)`),
      ...normalizeStaticGeoJsonToZones({ features: tfr.features }, "TFR"),
    ];
    const layers = [national, pending, partTime, tfr];
    res.json({
      provider: "faa",
      configured: true,
      bbox,
      zones,
      sources: layers.map((l) => ({ layer: l.layer, source: l.source, fetchedAt: l.fetchedAt, error: l.error ?? null })),
      fetchedAt: new Date().toISOString(),
    });
  });

  // Active TFRs: ?bbox=... or ?lat=&lng=&radiusMiles= (default 50, 5-200).
  app.get("/api/airspace/tfr", async (req, res) => {
    let bbox = req.query.bbox !== undefined ? parseBbox(req.query.bbox) : null;
    if (req.query.bbox !== undefined && !bbox) return res.status(400).json({ error: "bbox=minLng,minLat,maxLng,maxLat is invalid" });
    if (!bbox) {
      const lat = safeNumber(req.query.lat);
      const lng = safeNumber(req.query.lng);
      if (lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        const radiusMiles = Math.max(5, Math.min(200, safeNumber(req.query.radiusMiles) ?? 50));
        bbox = bboxAround(lat, lng, radiusMiles * 1609.344);
      }
    }
    const result = await getTfrs(bbox);
    const zones = normalizeStaticGeoJsonToZones({ features: result.features }, "TFR");
    res.json({ type: "FeatureCollection", provider: "faa_tfr", ...result, zones, count: result.features.length, bbox });
  });

  app.get("/api/airspace/sources", (_req, res) => {
    const openaipConfigured = Boolean(process.env.OPENAIP_API_KEY);
    res.json({
      sources: [
        {
          id: "faa",
          name: "FAA UAS Data Delivery System (live)",
          type: "live",
          configured: true,
          requiresApiKey: false,
          description:
            "UAS Facility Map (LAANC ceilings), National Security, Part-Time and Pending UAS Flight Restrictions and Recreational Flyer Fixed Sites, queried live by area from the FAA's public ArcGIS services. Falls back to the last good answer, then to the bundled copy of the security layers.",
          endpoint: "/api/airspace/faa?layer=<id>&bbox=minLng,minLat,maxLng,maxLat",
          layers: Object.entries(FAA_LAYERS).map(([id, l]) => ({ id, label: l.label, maxSpanDeg: l.maxSpanDeg, bundled: Boolean(l.bundledFile) })),
        },
        {
          id: "faa_tfr",
          name: "FAA Temporary Flight Restrictions (TFR)",
          type: "live",
          configured: true,
          requiresApiKey: false,
          description: "Active TFR shapes from tfr.faa.gov (WFS), checked against the FAA's current TFR list. Refreshed every 5 minutes. No API key.",
          endpoint: "/api/airspace/tfr",
        },
        {
          id: "openaip",
          name: "OpenAIP Airspace Data",
          type: "live",
          configured: openaipConfigured,
          requiresApiKey: true,
          description: "International airspace data including restricted zones, CTR, TMA, etc. Requires free API key from openaip.net.",
          signupUrl: "https://www.openaip.net/users/sign_up",
          envVar: "OPENAIP_API_KEY",
        },
      ],
    });
  });

  // Geocoding API (proxy for Nominatim with proper headers)
  app.get("/api/geocode", async (req, res) => {
    try {
      const query = req.query.q as string;
      if (!query) {
        return res.status(400).json({ error: "Query parameter 'q' is required" });
      }

      let response: Response;
      try {
        response = await fetch(
          `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=5`,
          {
            headers: {
              'User-Agent': 'MOUSE-GCS/1.0 (Ground Control Station)',
              'Accept': 'application/json',
            },
            signal: AbortSignal.timeout(5000),
          }
        );
      } catch (networkErr) {
        // Offline / network-denied — return empty so client can continue
        console.warn("[geocode] Nominatim unreachable (offline):", (networkErr as Error)?.message);
        return res.json([]);
      }

      if (!response.ok) {
        throw new Error(`Nominatim returned ${response.status}`);
      }

      const results = await response.json();
      res.json(results);
    } catch (error) {
      console.error("Geocoding error:", error);
      res.status(500).json({ error: "Failed to geocode address" });
    }
  });

  // Reverse Geocoding API
  app.get("/api/reverse-geocode", async (req, res) => {
    try {
      // Numbers in range only: the values used to be pasted into the provider
      // URL as given, so "1&format=xml&..." added query parameters of its own.
      const lat = safeNumber(req.query.lat);
      const lon = safeNumber(req.query.lon);

      if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return res.status(400).json({ error: "lat and lon parameters are required" });
      }

      const response = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lon))}`,
        {
          headers: {
            'User-Agent': 'MOUSE-GCS/1.0 (Ground Control Station)',
            'Accept': 'application/json',
          },
        }
      );

      if (!response.ok) {
        throw new Error(`Nominatim returned ${response.status}`);
      }

      const result = await response.json();
      res.json(result);
    } catch (error) {
      console.error("Reverse geocoding error:", error);
      res.status(500).json({ error: "Failed to reverse geocode" });
    }
  });
}
