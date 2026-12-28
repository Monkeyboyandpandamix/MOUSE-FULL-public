/**
 * GEOFENCE-SYNC: geofence zones belong to a drone and are kept on the server
 * (`GET/PUT /api/geofences/:droneId`), where the server-side enforcer and AI
 * follow read them. They used to live only in this browser's localStorage,
 * so nothing drawn in the Geofencing panel was ever enforced by the server.
 *
 * `mouse_geofence_zones` is still written as a mirror of the selected drone's
 * zones, because the map overlays and no-fly checks (useNoFlyZones) read it.
 */

export const GEOFENCE_ZONES_KEY = "mouse_geofence_zones";
const LEGACY_KEY = "mouse_geofence_zones_legacy";
const MIGRATED_KEY = "mouse_geofence_zones_migrated";

export interface DroneGeofenceZone {
  id: string;
  name: string;
  type: "circle" | "custom" | "polygon";
  enabled: boolean;
  action: "rtl" | "land" | "hover" | "warn";
  kind?: "inclusion" | "exclusion";
  center?: { lat: number; lng: number };
  radius?: number;
  points?: { lat: number; lng: number }[];
  maxAltitude?: number;
  minAltitude?: number;
}

export interface DroneGeofence {
  droneId: string;
  enabled: boolean;
  zones: DroneGeofenceZone[];
}

function parseZones(raw: string | null): DroneGeofenceZone[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function readMirroredZones(): DroneGeofenceZone[] {
  if (typeof localStorage === "undefined") return [];
  return parseZones(localStorage.getItem(GEOFENCE_ZONES_KEY));
}

export function writeMirroredZones(zones: DroneGeofenceZone[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(GEOFENCE_ZONES_KEY, JSON.stringify(zones));
  } catch {}
  window.dispatchEvent(new CustomEvent("geofence-updated"));
}

/**
 * The placeholder zone older versions created for every new browser: a 500 m
 * RTL keep-in circle around a fixed point in North Carolina. It describes no
 * real site and must never be offered for upload or enforcement.
 */
export function isPlaceholderZone(z: Partial<DroneGeofenceZone> | null | undefined): boolean {
  if (!z || z.id !== "home_zone" || z.type !== "circle" || !z.center) return false;
  return Math.abs(z.center.lat - 36.0957) < 1e-6 && Math.abs(z.center.lng - -79.4378) < 1e-6;
}

/**
 * Zones an older version kept only in this browser. Captured once, before the
 * mirror overwrites them, so the operator can save them to a drone.
 */
export function legacyLocalZones(): DroneGeofenceZone[] {
  if (typeof localStorage === "undefined") return [];
  if (!localStorage.getItem(MIGRATED_KEY)) {
    const zones = parseZones(localStorage.getItem(GEOFENCE_ZONES_KEY)).filter((z) => !isPlaceholderZone(z));
    try {
      if (zones.length) localStorage.setItem(LEGACY_KEY, JSON.stringify(zones));
      localStorage.setItem(MIGRATED_KEY, new Date().toISOString());
    } catch {}
  }
  return parseZones(localStorage.getItem(LEGACY_KEY));
}

export function clearLegacyLocalZones(): void {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {}
}

async function readError(res: Response): Promise<string> {
  const body = await res.json().catch(() => ({}));
  return (body as { error?: string })?.error || `${res.status} ${res.statusText}`.trim();
}

export async function fetchDroneGeofence(droneId: string): Promise<DroneGeofence> {
  const res = await fetch(`/api/geofences/${encodeURIComponent(droneId)}`, { credentials: "include" });
  if (!res.ok) throw new Error(await readError(res));
  const body = await res.json();
  return {
    droneId: String(body?.droneId ?? droneId),
    enabled: body?.enabled === true,
    zones: Array.isArray(body?.zones) ? body.zones : [],
  };
}

export async function saveDroneGeofence(droneId: string, zones: DroneGeofenceZone[]): Promise<DroneGeofence> {
  const res = await fetch(`/api/geofences/${encodeURIComponent(droneId)}`, {
    method: "PUT",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ zones }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const body = await res.json();
  return {
    droneId: String(body?.droneId ?? droneId),
    enabled: body?.enabled === true,
    zones: Array.isArray(body?.zones) ? body.zones : zones,
  };
}

/** Enabled keep-in zones: the only kind the vehicle's own fence can hold. */
export function uploadableFenceZones(zones: DroneGeofenceZone[]): DroneGeofenceZone[] {
  return zones.filter((z) => z.enabled !== false && (z.kind ?? "inclusion") !== "exclusion");
}
