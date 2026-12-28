// Helpers for the FAA overlay panel (RegulatoryGeoJsonOverlay): which area to
// ask the server for, when to ask again, and safe popup text.

export type LatLng = [number, number];
export type Bbox = { minLng: number; minLat: number; maxLng: number; maxLat: number };

/** Box around a point (radius in metres), each side capped at maxSpanDeg. */
export function bboxForRange([lat, lng]: LatLng, radiusM: number, maxSpanDeg: number): Bbox {
  const half = maxSpanDeg / 2;
  const dLat = Math.min(half, radiusM / 111_320);
  const dLng = Math.min(half, radiusM / (111_320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180))));
  const r = (v: number) => Math.round(v * 1e4) / 1e4;
  return {
    minLat: r(Math.max(-90, lat - dLat)),
    maxLat: r(Math.min(90, lat + dLat)),
    minLng: r(Math.max(-180, lng - dLng)),
    maxLng: r(Math.min(180, lng + dLng)),
  };
}

export const bboxParam = (b: Bbox) => `${b.minLng},${b.minLat},${b.maxLng},${b.maxLat}`;

/** Ask again once the centre has moved a quarter of the way to the box edge. */
export function needsRefetch(loaded: Bbox | null, center: LatLng): boolean {
  if (!loaded) return true;
  const [lat, lng] = center;
  const qLat = (loaded.maxLat - loaded.minLat) / 4;
  const qLng = (loaded.maxLng - loaded.minLng) / 4;
  const midLat = (loaded.minLat + loaded.maxLat) / 2;
  const midLng = (loaded.minLng + loaded.maxLng) / 2;
  return Math.abs(lat - midLat) > qLat || Math.abs(lng - midLng) > qLng;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const present = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== "";

/** Popup HTML for one FAA feature. All feature text is escaped (it comes from a remote service). */
export function featurePopupHtml(props: Record<string, unknown>, layerLabel: string): string {
  const title =
    [props.Facility, props.Base, props.title, props.APT1_NAME, props.SITE_NAME, props.Name, props.NAME, props.Reason]
      .find(present) ?? layerLabel;
  const rows: Array<[string, unknown]> = [
    ["Layer", layerLabel],
    ["LAANC ceiling", present(props.CEILING) ? `${props.CEILING} ${props.UNIT ?? "ft"} AGL` : null],
    ["Airport", present(props.APT1_FAAID) ? `${props.APT1_NAME ?? ""} (${props.APT1_FAAID})` : null],
    ["Airspace class", props.AIRSPACE_1],
    ["Map effective", props.MAP_EFF],
    ["TFR type", props.type],
    ["NOTAM", props.notamId],
    ["Details", props.description],
    ["Floor", props.Floor],
    ["Ceiling", props.Ceiling],
    ["State", props.State ?? props.state],
    ["Proponent", props.Proponent],
    ["Reason", props.Reason],
  ];
  const body = rows
    .filter(([, v]) => present(v))
    .map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v)}`)
    .join("<br/>");
  const link = typeof props.detailUrl === "string" && /^https:\/\/tfr\.faa\.gov\//.test(props.detailUrl)
    ? `<br/><a href="${escapeHtml(props.detailUrl)}" target="_blank" rel="noopener noreferrer">FAA TFR details</a>`
    : "";
  return `<strong>${escapeHtml(title)}</strong>${body ? `<br/>${body}` : ""}${link}`;
}

export type LayerSource = "live" | "cache" | "bundled" | "unavailable";

export function sourceNote(source: LayerSource | undefined, fetchedAt: string | null | undefined): string {
  if (source === "cache") return `FAA unreachable: showing data from ${fetchedAt ? new Date(fetchedAt).toLocaleString() : "earlier"}`;
  if (source === "bundled") return "FAA unreachable: showing the bundled copy (may be out of date)";
  if (source === "unavailable") return "FAA unreachable and no saved copy: layer not shown";
  return "";
}
