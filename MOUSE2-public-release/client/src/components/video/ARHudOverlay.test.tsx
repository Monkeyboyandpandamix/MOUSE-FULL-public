import { describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { TelemetryProvider } from "@/contexts/TelemetryContext";
import { ARHudOverlay } from "./ARHudOverlay";

describe("ARHudOverlay battery (UX-2)", () => {
  it("shows '--' until the battery is reported, then the reported values", () => {
    render(<TelemetryProvider><ARHudOverlay visible /></TelemetryProvider>);
    const bat = screen.queryByTestId("hud-battery");
    if (!bat) throw new Error("HUD battery not rendered; check ARHudOverlay props");
    expect(bat.textContent).toContain("BAT --");
    expect(bat.textContent).not.toMatch(/100%|16\.8V/);
    act(() => {
      window.dispatchEvent(new CustomEvent("telemetry-update", { detail: { batteryPercent: 64, batteryVoltage: 15.2 } }));
    });
    expect(screen.getByTestId("hud-battery").textContent).toContain("BAT 64% 15.2V");
  });
});
