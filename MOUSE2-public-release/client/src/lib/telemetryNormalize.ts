/**
 * Normalizes a WebSocket `telemetry` / `telemetry_recorded` payload (a flight-log
 * row with flat fields) into the `telemetry-update` shape the UI components read.
 *
 * Flight-log rows carry attitude as flat `roll` / `pitch` / `yaw` in degrees;
 * components (attitude display, stabilizers) read `attitude: { roll, pitch, yaw }`.
 * Before this mapping existed, every consumer of `attitude` saw nothing for a
 * real vehicle and fell back to 0 degrees.
 */
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function normalizeWsTelemetry(data: Record<string, any>): Record<string, any> {
  const roll = num(data.roll);
  const pitch = num(data.pitch);
  const yaw = num(data.yaw);
  const attitude =
    data.attitude && typeof data.attitude === "object"
      ? data.attitude
      : roll !== undefined && pitch !== undefined
        ? { roll, pitch, yaw: yaw ?? num(data.heading) ?? 0 }
        : undefined;
  return {
    ...data,
    position:
      data.position ||
      (typeof data.latitude === "number" && typeof data.longitude === "number"
        ? { lat: data.latitude, lng: data.longitude }
        : undefined),
    attitude,
    heading: data.heading ?? data.yaw ?? 0,
    groundSpeed: data.groundSpeed ?? data.speed ?? 0,
    source: "ws",
  };
}
