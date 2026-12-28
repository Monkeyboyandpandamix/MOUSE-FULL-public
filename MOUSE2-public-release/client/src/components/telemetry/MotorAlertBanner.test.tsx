import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { dispatch, perms, api } = vi.hoisted(() => ({ dispatch: vi.fn(), perms: { list: [] as string[] }, api: vi.fn() }));
vi.mock("@/lib/commandService", () => ({ dispatchBackendCommand: (o: unknown) => dispatch(o) }));
vi.mock("@/lib/api", () => ({ apiFetch: (p: string, init?: unknown) => api(p, init) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { MotorAlertBanner } from "./MotorAlertBanner";

const fire = (detail: unknown) => act(() => void window.dispatchEvent(new CustomEvent("motor-alert", { detail })));
const alert = (action: string, motor = 2) => ({
  droneId: "d1",
  alert: { level: "critical", motor, source: "outputs", reason: `Motor ${motor} output is pinned`, recommendation: "advice", action, at: 1 },
});

beforeEach(() => {
  api.mockReset();
  api.mockResolvedValue({ success: true });
  dispatch.mockReset();
  dispatch.mockResolvedValue({ status: "acked" });
  perms.list = ["flight_control"];
});

describe("MotorAlertBanner", () => {
  it("shows nothing until the server sends an alert, and clears when it is withdrawn", () => {
    render(<MotorAlertBanner />);
    expect(screen.queryByRole("alert")).toBeNull();
    fire(alert("land_now"));
    expect(screen.getByRole("alert").textContent).toMatch(/Motor 2: failure suspected/);
    fire({ droneId: "d1", alert: null });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("never commands on its own; one click sends LAND through the normal command path", async () => {
    render(<MotorAlertBanner />);
    fire(alert("land_now"));
    expect(dispatch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Land now" }));
    expect(dispatch).toHaveBeenCalledWith({ commandType: "land", payload: {}, requireConnection: true });
  });

  it("offers no Land button without flight_control, or for advice-only alerts", () => {
    perms.list = [];
    const { unmount } = render(<MotorAlertBanner />);
    fire(alert("land_now"));
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    perms.list = ["flight_control"];
    render(<MotorAlertBanner />);
    fire(alert("inspect"));
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("MotorAlertBanner: server auto-LAND countdown (owner decision 2026-12-08)", () => {
  const autoland = (detail: unknown) => act(() => void window.dispatchEvent(new CustomEvent("motor-autoland", { detail })));

  it("shows the countdown ticking down and a Cancel button that calls the cancel route", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<MotorAlertBanner />);
      fire(alert("land_now"));
      autoland({ droneId: "d1", eventId: 7, phase: "countdown", remainingMs: 5000, mode: "AUTO" });
      expect(screen.getByTestId("motor-autoland-countdown").textContent).toMatch(/Auto-land in 5 s \(autopilot flying: AUTO\)/);
      act(() => void vi.advanceTimersByTime(2100));
      expect(screen.getByTestId("motor-autoland-countdown").textContent).toMatch(/Auto-land in 3 s/);
      await act(async () => {
        screen.getByRole("button", { name: "Cancel auto-land" }).click();
      });
      expect(api).toHaveBeenCalledWith("/api/motor-autoland/d1/cancel", { method: "POST", body: "{}" });
      expect(dispatch).not.toHaveBeenCalled();
      autoland({ droneId: "d1", eventId: 7, phase: "cancelled", by: "operator" });
      expect(screen.getByTestId("motor-autoland-outcome").textContent).toMatch(/cancelled by operator/);
      expect(screen.queryByRole("button", { name: "Cancel auto-land" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("no Cancel without flight_control; the outcome of a LAND or an alert-only decision is shown", () => {
    perms.list = [];
    render(<MotorAlertBanner />);
    fire(alert("land_now"));
    autoland({ droneId: "d1", eventId: 1, phase: "countdown", remainingMs: 5000, mode: "GUIDED" });
    expect(screen.queryByRole("button", { name: "Cancel auto-land" })).toBeNull();
    autoland({ droneId: "d1", eventId: 1, phase: "result", confirmed: true });
    expect(screen.getByTestId("motor-autoland-outcome").textContent).toMatch(/LAND accepted/);
    autoland({ droneId: "d1", eventId: 2, phase: "skipped", reason: "pilot or another mode in control (STABILIZE)" });
    expect(screen.getByTestId("motor-autoland-outcome").textContent).toMatch(/No auto-land \(pilot or another mode in control \(STABILIZE\)\)/);
    autoland({ droneId: "d1", eventId: 2, phase: "cleared" });
    expect(screen.queryByTestId("motor-autoland")).toBeNull();
  });

  it("a failed cancel tells the pilot to take over with the transmitter", async () => {
    const { toast } = await import("sonner");
    api.mockRejectedValue(new Error("Drone controlled by Other"));
    render(<MotorAlertBanner />);
    fire(alert("land_now"));
    autoland({ droneId: "d1", eventId: 3, phase: "countdown", remainingMs: 5000 });
    await userEvent.click(screen.getByRole("button", { name: "Cancel auto-land" }));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Drone controlled by Other.*transmitter/));
  });
});
