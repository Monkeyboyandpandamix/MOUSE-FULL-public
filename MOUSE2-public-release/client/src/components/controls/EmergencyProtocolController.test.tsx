/**
 * Client-side failsafe: while the vehicle is armed, a telemetry gap over 5 s
 * or a low/critical battery makes the GCS send LAND or RTL, at most once per
 * 12 s. Runs on fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/lib/commandService", () => ({ dispatchBackendCommand: (o: unknown) => dispatch(o) }));

import { EmergencyProtocolController, gpsFixUsable } from "./EmergencyProtocolController";

const errors: any[] = [];
const onError = (e: Event) => errors.push((e as CustomEvent).detail);
const fire = (name: string, detail: unknown) => act(() => { window.dispatchEvent(new CustomEvent(name, { detail })); });
const telemetry = (d: Record<string, unknown> = {}) => fire("telemetry-update", { batteryPercent: 80, gpsStatus: "3d_fix", ...d });
const advance = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
const sent = () => dispatch.mock.calls.map((c) => (c[0] as any).commandType);

/** Advance `seconds`, sending a telemetry update each second so the link stays fresh. */
async function fly(seconds: number, d: Record<string, unknown> = {}) {
  for (let i = 0; i < seconds; i++) {
    telemetry(d);
    await advance(1000);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  dispatch.mockReset().mockResolvedValue({ status: "acked" });
  errors.length = 0;
  window.addEventListener("system-error", onError);
});
afterEach(() => {
  window.removeEventListener("system-error", onError);
  vi.useRealTimers();
});

describe("EmergencyProtocolController", () => {
  it("does nothing while disarmed, even with no telemetry and an empty battery", async () => {
    render(<EmergencyProtocolController />);
    telemetry({ batteryPercent: 2 });
    await advance(30_000);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does nothing while armed with fresh telemetry and a healthy battery", async () => {
    render(<EmergencyProtocolController />);
    telemetry();
    fire("arm-state-changed", { armed: true });
    await fly(20);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("lands after 5 s without telemetry, then waits out the 12 s cooldown", async () => {
    render(<EmergencyProtocolController />);
    telemetry();
    fire("arm-state-changed", { armed: true });
    await advance(5000);
    expect(dispatch).not.toHaveBeenCalled();
    await advance(1000);
    expect(sent()).toEqual(["land"]);
    expect(dispatch.mock.calls[0][0]).toMatchObject({ timeoutMs: 15000 });
    expect(errors.map((e) => e.title)).toEqual(["Telemetry Link Lost"]);
    await advance(11_000);
    expect(sent()).toEqual(["land"]);
    await advance(1000);
    expect(sent()).toEqual(["land", "land"]);
  });

  it("disarming stops the failsafe", async () => {
    render(<EmergencyProtocolController />);
    telemetry();
    fire("arm-state-changed", { armed: true });
    fire("arm-state-changed", { armed: false });
    await advance(20_000);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("low battery with a GPS fix returns to launch and warns", async () => {
    render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    await fly(2, { batteryPercent: 15 });
    expect(sent()).toEqual(["rtl"]);
    expect(errors[0]).toMatchObject({ type: "warning", title: "Low Battery Failsafe" });
    expect(errors[0].message).toContain("15%");
  });

  it("low battery without a GPS fix lands instead", async () => {
    render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    await fly(2, { batteryPercent: 15, gpsStatus: "no_fix" });
    expect(sent()).toEqual(["land"]);
  });

  it("real-vehicle telemetry: a numeric 3D fix allows RTL, a 2D or no fix lands (COV7-FS-GPS)", async () => {
    const { unmount } = render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    await fly(2, { batteryPercent: 15, gpsStatus: undefined, gpsFixType: 3 });
    expect(sent()).toEqual(["rtl"]);
    unmount();

    for (const fix of [2, 0]) {
      dispatch.mockClear();
      const r = render(<EmergencyProtocolController />);
      fire("arm-state-changed", { armed: true });
      await fly(2, { batteryPercent: 15, gpsStatus: undefined, gpsFixType: fix });
      expect(sent()).toEqual(["land"]);
      r.unmount();
    }
  });

  it("selecting another drone forgets the last drone's armed state and battery", async () => {
    render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    telemetry({ batteryPercent: 15 });
    fire("drone-selected", { id: "other" });
    await fly(2, { batteryPercent: undefined });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("gpsFixUsable keeps the last answer when telemetry says nothing about GPS", () => {
    expect(gpsFixUsable({ batteryPercent: 50 })).toBeUndefined();
    expect(gpsFixUsable({ gpsFixType: 6 })).toBe(true);
    expect(gpsFixUsable({ gpsFixType: "3" })).toBe(true);
    expect(gpsFixUsable({ gpsFixType: 1 })).toBe(false);
    expect(gpsFixUsable({ gpsStatus: "2d_fix", gpsFixType: 0 })).toBe(true);
  });

  it("critical battery lands in a detected clear zone, else RTL with GPS, else lands", async () => {
    const { unmount } = render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    fire("landing-zone-update", { safe: true, clearScore: 0.9, roadRisk: "low" });
    await fly(2, { batteryPercent: 8 });
    expect(sent()).toEqual(["land"]);
    expect(errors[0]).toMatchObject({ type: "critical", title: "Critical Battery" });
    unmount();

    dispatch.mockClear();
    const second = render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    fire("landing-zone-update", { safe: true, clearScore: 0.9, roadRisk: "high" }); // road nearby: not a landing spot
    await fly(2, { batteryPercent: 8 });
    expect(sent()).toEqual(["rtl"]);
    second.unmount();

    dispatch.mockClear();
    render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    await fly(2, { batteryPercent: 8, gpsStatus: "none" });
    expect(sent()).toEqual(["land"]);
  });

  it("battery readings are clamped to 0-100 and a missing reading keeps the last one", async () => {
    render(<EmergencyProtocolController />);
    fire("arm-state-changed", { armed: true });
    telemetry({ batteryPercent: 250 });
    await fly(3, { batteryPercent: undefined });
    expect(dispatch).not.toHaveBeenCalled();
    await fly(2, { batteryPercent: -40 });
    expect(sent()).toEqual(["rtl"]);
    expect(errors.at(-1)?.title).not.toBe("Low Battery Failsafe"); // 0 % is critical, not low
  });

  it("a failed emergency command is raised as a critical system error", async () => {
    dispatch.mockRejectedValue(new Error("no vehicle link"));
    render(<EmergencyProtocolController />);
    telemetry();
    fire("arm-state-changed", { armed: true });
    await advance(6000);
    await act(async () => { await Promise.resolve(); });
    const failed = errors.find((e) => e.title === "Emergency Command Failed");
    expect(failed).toMatchObject({ type: "critical", message: "no vehicle link" });
  });

  it("stops listening after unmount", async () => {
    const { unmount } = render(<EmergencyProtocolController />);
    telemetry();
    fire("arm-state-changed", { armed: true });
    unmount();
    await advance(20_000);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
