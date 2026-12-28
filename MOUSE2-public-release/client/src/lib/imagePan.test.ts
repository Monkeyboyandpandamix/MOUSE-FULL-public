import { describe, expect, it } from "vitest";
import { clampPan, maxPan, panWithKey } from "./imagePan";

describe("image pan", () => {
  it("allows no pan at 1x and (zoom - 1) * 100 px when zoomed", () => {
    expect(maxPan(1)).toBe(0);
    expect(maxPan(3)).toBe(200);
    expect(clampPan(500, 2)).toBe(100);
    expect(clampPan(-500, 2)).toBe(-100);
  });

  it("moves the view in the arrow's direction and stops at the edge", () => {
    expect(panWithKey({ x: 0, y: 0 }, 2, { dx: 10, dy: 0 })).toEqual({ x: -10, y: 0 });
    expect(panWithKey({ x: 0, y: 0 }, 2, { dx: 0, dy: -50 })).toEqual({ x: 0, y: 50 });
    expect(panWithKey({ x: -95, y: 0 }, 2, { dx: 50, dy: 0 })).toEqual({ x: -100, y: 0 });
  });

  it("recentres on Home and does nothing useful at 1x", () => {
    expect(panWithKey({ x: 40, y: -20 }, 2, "reset")).toEqual({ x: 0, y: 0 });
    expect(panWithKey({ x: 0, y: 0 }, 1, { dx: 10, dy: 0 })).toEqual({ x: 0, y: 0 });
  });
});
