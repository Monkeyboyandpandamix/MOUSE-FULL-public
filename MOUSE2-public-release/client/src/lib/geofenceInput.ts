/**
 * Form-field parsing for the Geofencing panel.
 *
 * A geofence altitude must mean exactly what the operator typed: a blank field
 * is "no limit" (undefined), an explicit 0 stays 0, and a value that is not a
 * number is an error. Earlier the panel used `parseFloat(x) || 120`, which
 * turned an explicit 0 m floor into 120, and stored NaN for a cleared edit
 * field, which JSON-encodes as null.
 */

export type OptionalNumber = { ok: true; value: number | undefined } | { ok: false };

/** "" → undefined; "12.5" → 12.5; "abc" / "Infinity" → not ok. */
export function parseOptionalNumber(raw: string | number | null | undefined): OptionalNumber {
  if (raw == null) return { ok: true, value: undefined };
  if (typeof raw === "number") return Number.isFinite(raw) ? { ok: true, value: raw } : { ok: false };
  const text = raw.trim();
  if (text === "") return { ok: true, value: undefined };
  const n = Number(text);
  return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
}

export interface ZoneAltitudes {
  minAltitude?: number;
  maxAltitude?: number;
}

/** Validates the min/max altitude pair. Returns an error message or the values. */
export function zoneAltitudes(minRaw: string | number | null | undefined, maxRaw: string | number | null | undefined):
  { ok: false; error: string } | (ZoneAltitudes & { ok: true; error?: undefined }) {
  const min = parseOptionalNumber(minRaw);
  const max = parseOptionalNumber(maxRaw);
  if (!min.ok) return { ok: false, error: "Minimum altitude must be a number" };
  if (!max.ok) return { ok: false, error: "Maximum altitude must be a number" };
  if (min.value != null && min.value < 0) return { ok: false, error: "Minimum altitude cannot be negative" };
  if (max.value != null && max.value <= 0) return { ok: false, error: "Maximum altitude must be above 0 m" };
  if (min.value != null && max.value != null && min.value >= max.value) {
    return { ok: false, error: "Minimum altitude must be below the maximum altitude" };
  }
  return { ok: true, minAltitude: min.value, maxAltitude: max.value };
}

/** Validates a circle zone's centre and radius. */
export function circleZoneError(lat: number, lng: number, radius: number): string | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return "Please set a center point";
  if (lat < -90 || lat > 90) return "Latitude must be between -90 and 90";
  if (lng < -180 || lng > 180) return "Longitude must be between -180 and 180";
  if (!Number.isFinite(radius) || radius <= 0) return "Radius must be greater than 0 m";
  return null;
}
