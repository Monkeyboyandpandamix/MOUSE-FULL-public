import { describe, expect, it } from "vitest";
import { circleZoneError, parseOptionalNumber, zoneAltitudes } from "./geofenceInput";

describe("parseOptionalNumber", () => {
  it("treats blank as unset and keeps an explicit 0", () => {
    expect(parseOptionalNumber("")).toEqual({ ok: true, value: undefined });
    expect(parseOptionalNumber("  ")).toEqual({ ok: true, value: undefined });
    expect(parseOptionalNumber(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseOptionalNumber("0")).toEqual({ ok: true, value: 0 });
    expect(parseOptionalNumber("12.5")).toEqual({ ok: true, value: 12.5 });
  });
  it("rejects text and non-finite values", () => {
    expect(parseOptionalNumber("abc").ok).toBe(false);
    expect(parseOptionalNumber("Infinity").ok).toBe(false);
    expect(parseOptionalNumber(Number.NaN).ok).toBe(false);
  });
});

describe("zoneAltitudes", () => {
  it("keeps a 0 m floor rather than replacing it", () => {
    expect(zoneAltitudes("0", "120")).toEqual({ ok: true, minAltitude: 0, maxAltitude: 120 });
  });
  it("leaves cleared fields unset (no limit)", () => {
    expect(zoneAltitudes("", "")).toEqual({ ok: true, minAltitude: undefined, maxAltitude: undefined });
  });
  it("refuses a floor at or above the ceiling, a 0 m ceiling and a negative floor", () => {
    expect(zoneAltitudes("100", "50").error).toMatch(/below the maximum/);
    expect(zoneAltitudes("50", "50").error).toMatch(/below the maximum/);
    expect(zoneAltitudes("", "0").error).toMatch(/above 0/);
    expect(zoneAltitudes("-5", "").error).toMatch(/negative/);
    expect(zoneAltitudes("x", "").error).toMatch(/number/);
  });
});

describe("circleZoneError", () => {
  it("accepts a valid circle", () => {
    expect(circleZoneError(29.7, -95.4, 500)).toBeNull();
  });
  it("rejects a zero or negative radius and out-of-range coordinates", () => {
    expect(circleZoneError(29.7, -95.4, 0)).toMatch(/Radius/);
    expect(circleZoneError(29.7, -95.4, -10)).toMatch(/Radius/);
    expect(circleZoneError(91, 0, 100)).toMatch(/Latitude/);
    expect(circleZoneError(0, 181, 100)).toMatch(/Longitude/);
    expect(circleZoneError(Number.NaN, 0, 100)).toMatch(/center/);
  });
});
