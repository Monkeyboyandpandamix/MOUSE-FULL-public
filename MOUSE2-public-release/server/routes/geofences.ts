// Per-drone geofence zones (GEOFENCE-SYNC).
//
// The server-side geofence enforcer (server/services/geofenceEnforcer.ts) and
// AI follow read the zones from the drone record (`geofenceData`,
// `geofenceEnabled`). The Geofencing panel used to keep zones only in the
// browser's localStorage, so nothing an operator drew was ever enforced by the
// server. These routes let the panel read and save the zones of one drone.
import type { Express } from "express";
import { z, ZodError } from "zod";
import { storage } from "../storage";
import { logCloudErr, syncCloudDocument } from "../cloudSync";
import { requestSession } from "./middleware";
import type { RouteDeps } from "./deps";

export const MAX_GEOFENCE_ZONES = 50;
export const MAX_GEOFENCE_POINTS = 500;

const latLng = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});

const altitude = z.coerce.number().min(-1000).max(20000);

export const geofenceZoneSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    name: z.string().trim().min(1).max(120),
    type: z.enum(["circle", "custom", "polygon"]),
    enabled: z.boolean().default(true),
    action: z.enum(["rtl", "land", "hover", "warn"]).default("rtl"),
    kind: z.enum(["inclusion", "exclusion"]).default("inclusion"),
    center: latLng.optional(),
    radius: z.coerce.number().positive().max(200_000).optional(),
    points: z.array(latLng).max(MAX_GEOFENCE_POINTS).optional(),
    minAltitude: altitude.optional(),
    maxAltitude: altitude.optional(),
  })
  .superRefine((zone, ctx) => {
    if (zone.type === "circle") {
      if (!zone.center) ctx.addIssue({ code: "custom", message: `${zone.name}: a circle needs a center`, path: ["center"] });
      if (!zone.radius) ctx.addIssue({ code: "custom", message: `${zone.name}: a circle needs a radius`, path: ["radius"] });
    } else if (!zone.points || zone.points.length < 3) {
      ctx.addIssue({ code: "custom", message: `${zone.name}: a polygon needs at least 3 points`, path: ["points"] });
    }
    if (zone.minAltitude != null && zone.maxAltitude != null && zone.minAltitude >= zone.maxAltitude) {
      ctx.addIssue({ code: "custom", message: `${zone.name}: minimum altitude must be below maximum`, path: ["minAltitude"] });
    }
  });

const putBodySchema = z.object({
  zones: z.array(geofenceZoneSchema).max(MAX_GEOFENCE_ZONES),
  /** Defaults to "any zone enabled". */
  enabled: z.boolean().optional(),
});

export type GeofenceZone = z.infer<typeof geofenceZoneSchema>;

/** Zones as stored on a drone record; anything malformed is dropped rather than trusted. */
export function storedZones(raw: unknown): GeofenceZone[] {
  if (!Array.isArray(raw)) return [];
  const out: GeofenceZone[] = [];
  for (const item of raw) {
    const parsed = geofenceZoneSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function registerGeofenceRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/geofences/:droneId", async (req, res) => {
    try {
      const drone: any = await storage.getDrone(String(req.params.droneId));
      if (!drone) return res.status(404).json({ success: false, error: "Drone not found" });
      const zones = storedZones(drone.geofenceData);
      return res.json({
        success: true,
        droneId: drone.id,
        enabled: drone.geofenceEnabled === true,
        zones,
        updatedAt: drone.updatedAt ?? null,
      });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Failed to read geofence" });
    }
  });

  app.put("/api/geofences/:droneId", async (req, res) => {
    try {
      const body = putBodySchema.parse(req.body ?? {});
      const ids = new Set<string>();
      for (const z of body.zones) {
        if (ids.has(z.id)) return res.status(400).json({ success: false, error: `Duplicate zone id: ${z.id}` });
        ids.add(z.id);
      }
      const enabled = body.enabled ?? body.zones.some((z) => z.enabled);
      const drone: any = await storage.updateDrone(String(req.params.droneId), {
        geofenceData: body.zones,
        geofenceEnabled: enabled,
      } as any);
      if (!drone) return res.status(404).json({ success: false, error: "Drone not found" });
      deps.broadcast("drone_updated", drone);
      deps.broadcast("geofence_updated", { droneId: drone.id, enabled, zoneCount: body.zones.length });
      void syncCloudDocument("drones", drone.id, drone, { session: requestSession(req) }).catch(logCloudErr);
      return res.json({ success: true, droneId: drone.id, enabled, zones: body.zones });
    } catch (error: any) {
      if (error instanceof ZodError) {
        const first = error.issues[0];
        return res.status(400).json({ success: false, error: first?.message || "Invalid geofence", issues: error.issues });
      }
      return res.status(500).json({ success: false, error: error?.message || "Failed to save geofence" });
    }
  });
}
