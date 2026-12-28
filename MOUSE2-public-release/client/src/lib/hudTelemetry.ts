/**
 * UX-2: format the camera HUD's altitude, speed and heading from reported telemetry.
 * Anything not reported (or not a finite number) is shown as "--", never a made-up value.
 */
export interface HudTelemetryText {
  alt: string;
  spd: string;
  hdg: string;
}

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function formatHudTelemetry(t: Record<string, unknown> | null | undefined): HudTelemetryText {
  if (!t) return { alt: "--", spd: "--", hdg: "--" };
  const rel = finite(t.relativeAltitude);
  const alt = rel ?? finite(t.altitude);
  const spd = finite(t.groundSpeed) ?? finite(t.speed);
  const hdgRaw = finite(t.heading) ?? finite(t.yaw);
  const hdg = hdgRaw == null ? null : ((Math.round(hdgRaw) % 360) + 360) % 360;
  return {
    alt: alt == null ? "--" : `${alt.toFixed(1)}m${rel != null ? " AGL" : ""}`,
    spd: spd == null ? "--" : `${spd.toFixed(1)} m/s`,
    hdg: hdg == null ? "--" : `${hdg}°`,
  };
}
