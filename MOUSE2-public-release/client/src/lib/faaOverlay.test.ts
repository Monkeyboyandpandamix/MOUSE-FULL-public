import { describe, expect, it } from "vitest";
import { bboxForRange, bboxParam, escapeHtml, featurePopupHtml, needsRefetch, sourceNote } from "./faaOverlay";

describe("faaOverlay helpers", () => {
  it("boxes a range around a point and caps each side", () => {
    const b = bboxForRange([29.7, -95.4], 10_000, 4);
    expect(b.maxLat - b.minLat).toBeCloseTo(0.1797, 3);
    expect(b.minLat).toBeLessThan(29.7);
    expect(b.maxLng).toBeGreaterThan(-95.4);
    const capped = bboxForRange([29.7, -95.4], 5_000_000, 1);
    expect(capped.maxLat - capped.minLat).toBeCloseTo(1, 3);
    expect(capped.maxLng - capped.minLng).toBeCloseTo(1, 3);
    expect(bboxParam(capped)).toMatch(/^-95\.9,29\.2,-94\.9,30\.2$/);
  });

  it("clamps at the poles and the antimeridian", () => {
    const b = bboxForRange([89.9, 179.9], 100_000, 4);
    expect(b.maxLat).toBeLessThanOrEqual(90);
    expect(b.maxLng).toBeLessThanOrEqual(180);
  });

  it("refetches when nothing is loaded or the centre has moved a quarter of the box", () => {
    const b = bboxForRange([30, -95], 10_000, 4);
    expect(needsRefetch(null, [30, -95])).toBe(true);
    expect(needsRefetch(b, [30, -95])).toBe(false);
    expect(needsRefetch(b, [30 + (b.maxLat - b.minLat) / 3, -95])).toBe(true);
  });

  it("escapes every feature field and links only to tfr.faa.gov", () => {
    const html = featurePopupHtml(
      { NAME: "<img src=x onerror=alert(1)>", description: "a & \"b\"", detailUrl: "https://tfr.faa.gov/tfr3/?id=1" },
      "TFR",
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("a &amp; &quot;b&quot;");
    expect(html).toContain('href="https://tfr.faa.gov/tfr3/?id=1"');

    for (const bad of ["javascript:alert(1)", "https://evil.example/tfr.faa.gov/", "http://tfr.faa.gov/x"]) {
      expect(featurePopupHtml({ detailUrl: bad }, "TFR")).not.toContain("<a ");
    }
    expect(escapeHtml(null)).toBe("");
  });

  it("falls back to the layer label and skips empty rows", () => {
    expect(featurePopupHtml({ CEILING: "", State: " " }, "Facility map")).toBe("<strong>Facility map</strong><br/>Layer: Facility map");
  });

  it("says where data came from when the FAA is unreachable", () => {
    expect(sourceNote("live", null)).toBe("");
    expect(sourceNote(undefined, null)).toBe("");
    expect(sourceNote("bundled", null)).toMatch(/bundled copy/);
    expect(sourceNote("unavailable", null)).toMatch(/layer not shown/);
    expect(sourceNote("cache", null)).toMatch(/from earlier/);
  });
});
