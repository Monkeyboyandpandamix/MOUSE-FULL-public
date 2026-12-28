import { describe, expect, it } from "vitest";
import { buildFollowStartBody, followIsHovering, followStateLabel } from "./followApi";

describe("follow state wording", () => {
  it("says the vehicle hovers looking for a lost target", () => {
    for (const s of ["target_lost", "searching"]) {
      expect(followStateLabel(s, "occluded").text).toBe("Target lost — hovering, looking for it");
      expect(followIsHovering(s)).toBe(true);
    }
    expect(followStateLabel("target_lost", "video_lost").text).toMatch(/Video lost/);
    expect(followIsHovering("following")).toBe(false);
    expect(followIsHovering("stopped")).toBe(false);
  });

  it("passes the hover lost action through", () => {
    const body = buildFollowStartBody({ mode: "companion", cameraSource: "0", targetClass: "person", standoffM: 12, lostAction: "hover" });
    expect(body.lostAction).toBe("hover");
  });
});
