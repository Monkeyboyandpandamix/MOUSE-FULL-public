import { describe, expect, it } from "vitest";
import { formatHudTelemetry } from "./hudTelemetry";
import { MAP_TILES, mapTileSource } from "./mapTiles";

describe("formatHudTelemetry (UX-2)", () => {
  it("shows dashes when nothing is reported", () => {
    expect(formatHudTelemetry(null)).toEqual({ alt: "--", spd: "--", hdg: "--" });
    expect(formatHudTelemetry({ altitude: NaN, groundSpeed: "8", heading: undefined })).toEqual({ alt: "--", spd: "--", hdg: "--" });
  });
  it("uses reported values, preferring relative altitude (AGL)", () => {
    expect(formatHudTelemetry({ altitude: 512.34, relativeAltitude: 42.31, groundSpeed: 8.24, heading: 247.4 })).toEqual({ alt: "42.3m AGL", spd: "8.2 m/s", hdg: "247°" });
    expect(formatHudTelemetry({ altitude: 30, speed: 2, yaw: -90 })).toEqual({ alt: "30.0m", spd: "2.0 m/s", hdg: "270°" });
    expect(formatHudTelemetry({ heading: 359.6 }).hdg).toBe("0°");
  });
});

describe("map tiles (UX-2)", () => {
  it("never uses the CARTO basemap, which now needs an API key", () => {
    for (const t of Object.values(MAP_TILES)) expect(t.url).not.toMatch(/cartocdn/);
  });
  it("maps styles to keyless sources, dark by default", () => {
    expect(mapTileSource(undefined)).toBe(MAP_TILES.dark);
    expect(mapTileSource("dark").className).toBe("map-tiles-dark");
    expect(mapTileSource("standard")).toBe(MAP_TILES.street);
    expect(mapTileSource("satellite")).toBe(MAP_TILES.satellite);
  });
});
