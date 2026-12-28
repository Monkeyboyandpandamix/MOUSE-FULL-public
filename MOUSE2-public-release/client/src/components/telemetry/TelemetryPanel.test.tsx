import { beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

vi.mock("@/hooks/useBME688", () => ({ useBME688Read: () => ({ data: undefined, isLoading: false }) }));
vi.mock("./MotorAlertBanner", () => ({ MotorAlertBanner: () => null }));

import { TelemetryProvider } from "@/contexts/TelemetryContext";
import { TelemetryPanel, compassPoint, readHomePosition } from "./TelemetryPanel";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

const telemetry = (detail: Record<string, unknown>) =>
  act(() => {
    window.dispatchEvent(new CustomEvent("telemetry-update", { detail }));
  });
const missionUpdated = (detail: Record<string, unknown>) =>
  act(() => {
    window.dispatchEvent(new CustomEvent("mission-updated", { detail }));
  });
const renderPanel = () => render(<TelemetryProvider><TelemetryPanel /></TelemetryProvider>);

describe("TelemetryPanel placeholders (UX-2)", () => {
  it("shows '--' for battery and position until the vehicle reports them", () => {
    renderPanel();
    expect(screen.getByTestId("text-battery").textContent).toBe("--");
    expect(screen.getByTestId("text-position-lat").textContent).toBe("--");
    expect(screen.getByTestId("text-position-lng").textContent).toBe("--");

    telemetry({ batteryPercent: 72, batteryVoltage: 15.4, position: { lat: 29.717, lng: -95.402 } });
    expect(screen.getByTestId("text-battery").textContent).toBe("72% (15.4V)");
    expect(screen.getByTestId("text-position-lat").textContent).toBe("29.717000°");
    expect(screen.getByTestId("text-position-lng").textContent).toBe("-95.402000°");
  });
});

describe("compassPoint", () => {
  it("names the 16 compass points", () => {
    const expected = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    expected.forEach((label, i) => expect(compassPoint(i * 22.5)).toBe(label));
  });

  it("rounds to the nearest point and wraps headings outside 0-360", () => {
    expect(compassPoint(359)).toBe("N");
    expect(compassPoint(10)).toBe("N");
    expect(compassPoint(12)).toBe("NNE");
    expect(compassPoint(92)).toBe("E");
    expect(compassPoint(-45)).toBe("NW");
    expect(compassPoint(720 + 180)).toBe("S");
  });

  it("is '—' when the heading is unknown", () => {
    expect(compassPoint(null)).toBe("—");
    expect(compassPoint(undefined)).toBe("—");
    expect(compassPoint(Number.NaN)).toBe("—");
    expect(compassPoint(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("readHomePosition", () => {
  it("reads a nested or flat home and rejects missing, 0,0 and out-of-range values", () => {
    expect(readHomePosition({ home: { lat: 29.7, lng: -95.4 } })).toEqual({ lat: 29.7, lng: -95.4 });
    expect(readHomePosition({ homeLatitude: 29.7, homeLongitude: -95.4 })).toEqual({ lat: 29.7, lng: -95.4 });
    expect(readHomePosition({ latitude: 29.7, longitude: -95.4 })).toBeNull();
    expect(readHomePosition({ home: { lat: 0, lng: 0 } })).toBeNull();
    expect(readHomePosition({ home: { lat: 91, lng: 0 } })).toBeNull();
    expect(readHomePosition({ home: { lat: null, lng: -95.4 } })).toBeNull();
    expect(readHomePosition(null)).toBeNull();
  });
});

describe("TelemetryPanel navigation rows", () => {
  it("shows '—' with a reason for heading, distance to home and next waypoint before the vehicle reports them", () => {
    renderPanel();
    const heading = screen.getByTestId("text-heading");
    const dist = screen.getByTestId("text-dist-home");
    const next = screen.getByTestId("text-next-waypoint");
    expect(heading.textContent).toBe("—");
    expect(heading).toHaveAttribute("title", "Heading not reported by the vehicle");
    expect(dist.textContent).toBe("—");
    expect(dist).toHaveAttribute("title", "Home position not reported by the vehicle");
    expect(next.textContent).toBe("—");
    expect(next).toHaveAttribute("title", "Current mission item not reported for this vehicle");
  });

  it("labels the reported heading with its compass point", () => {
    renderPanel();
    telemetry({ heading: 92.4 });
    expect(screen.getByTestId("text-heading").textContent).toBe("E 92°");
    telemetry({ heading: 359.7 });
    expect(screen.getByTestId("text-heading").textContent).toBe("N 0°");
    telemetry({ heading: 315 });
    expect(screen.getByTestId("text-heading").textContent).toBe("NW 315°");
  });

  it("keeps distance to home unknown when only a position is reported (no made-up home)", () => {
    renderPanel();
    telemetry({ droneId: "7", position: { lat: 29.726, lng: -95.402 } });
    const dist = screen.getByTestId("text-dist-home");
    expect(dist.textContent).toBe("—");
    expect(dist).toHaveAttribute("title", "Home position not reported by the vehicle");
  });

  it("measures distance from the home the vehicle reports, for that vehicle only", () => {
    renderPanel();
    // 0.009 degrees of latitude is about 1001 m.
    telemetry({ droneId: "7", home: { lat: 29.717, lng: -95.402 }, position: { lat: 29.726, lng: -95.402 } });
    expect(screen.getByTestId("text-dist-home").textContent).toBe("1001m");
    // Later rows without home keep it for the same drone.
    telemetry({ droneId: "7", position: { lat: 29.717, lng: -95.402 } });
    expect(screen.getByTestId("text-dist-home").textContent).toBe("0m");
    // Another drone's telemetry never uses drone 7's home.
    telemetry({ droneId: "8", position: { lat: 29.726, lng: -95.402 } });
    expect(screen.getByTestId("text-dist-home").textContent).toBe("—");
  });

  it("shows the current mission item only for the drone the telemetry is from", () => {
    renderPanel();
    telemetry({ droneId: "7", position: { lat: 29.717, lng: -95.402 } });
    const next = () => screen.getByTestId("text-next-waypoint").textContent;

    // A run that names no drone cannot be attributed: still unknown.
    missionUpdated({ status: "running", currentWaypointIndex: 2, waypointCount: 7, droneId: null });
    expect(next()).toBe("—");
    // Another drone's run.
    missionUpdated({ status: "running", currentWaypointIndex: 2, waypointCount: 7, droneId: "8" });
    expect(next()).toBe("—");

    missionUpdated({ status: "running", currentWaypointIndex: 2, waypointCount: 7, droneId: "7" });
    expect(next()).toBe("#3 of 7");
    expect(screen.getByTestId("text-next-waypoint")).toHaveAttribute(
      "title",
      "Mission item the flight controller reports as current",
    );

    missionUpdated({ status: "completed", currentWaypointIndex: 6, waypointCount: 7, droneId: "7" });
    expect(next()).toBe("—");
  });
});
