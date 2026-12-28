/**
 * ControlDeck: command lease, flight sessions, RTL/gripper/widgets and the pad
 * status badge. The gamepad commands themselves are sent by GamepadController
 * (see GamepadController.test.tsx); the deck must not send any of its own.
 * Complements ControlDeck.test.tsx with the same mocks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { dispatch, perms, telemetry, lease, sessions, toasts, drone } = vi.hoisted(() => ({
  dispatch: vi.fn(),
  perms: { list: [] as string[] },
  telemetry: { current: null as null | Record<string, unknown> },
  lease: { value: { hasLease: true, lease: null } as any, fail: false },
  sessions: {
    start: vi.fn(),
    end: vi.fn(),
    getActive: vi.fn(),
  },
  toasts: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  drone: { current: { id: "d1", connectionString: "udpout:192.168.1.5:14550" } as any },
}));
vi.mock("@/lib/commandService", () => ({ dispatchBackendCommand: (o: unknown) => dispatch(o) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/TelemetryContext", () => ({ useTelemetry: () => telemetry.current }));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: drone.current }) }));
vi.mock("@/lib/api", () => ({
  flightSessionsApi: {
    start: (...a: unknown[]) => sessions.start(...a),
    end: (...a: unknown[]) => sessions.end(...a),
    getActive: (...a: unknown[]) => sessions.getActive(...a),
  },
  commandsApi: { getLease: vi.fn(async () => { if (lease.fail) throw new Error("offline"); return lease.value; }) },
}));
vi.mock("@/lib/queryClient", () => ({ queryClient: { invalidateQueries: vi.fn() } }));
vi.mock("sonner", () => ({ toast: toasts }));

import { ControlDeck } from "./ControlDeck";

const btn = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
const sentTypes = () => dispatch.mock.calls.map((c) => (c[0] as any).commandType);

beforeEach(() => {
  dispatch.mockReset();
  dispatch.mockResolvedValue({ status: "acked" });
  perms.list = [];
  telemetry.current = null;
  lease.value = { hasLease: true, lease: null };
  lease.fail = false;
  drone.current = { id: "d1", connectionString: "udpout:192.168.1.5:14550" };
  sessions.start.mockReset().mockResolvedValue({ success: true, session: { id: "s-1" } });
  sessions.end.mockReset().mockResolvedValue({ success: true });
  sessions.getActive.mockReset().mockResolvedValue({});
  for (const t of Object.values(toasts)) t.mockReset();
  localStorage.clear();
});

describe("ControlDeck: command lease", () => {
  it("another user's lease blocks arm, takeoff and RTL but never ABORT", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    lease.value = { hasLease: false, lease: { heldBy: "bob", acquiredAt: 0, expiresInMs: 60000 } };
    render(<ControlDeck />);
    expect(await screen.findByText(/Controlled by bob/)).toBeInTheDocument();
    for (const id of ["button-arm-toggle", "button-takeoff", "button-rtl"]) expect(btn(id).disabled, id).toBe(true);
    expect(btn("button-abort").disabled).toBe(false);
    expect(btn("button-land").disabled).toBe(false);
  });

  it("holding the lease yourself, or a failed lease lookup, does not block controls", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    lease.value = { hasLease: true, lease: { heldBy: "me", acquiredAt: 0, expiresInMs: 60000 } };
    const { unmount } = render(<ControlDeck />);
    await waitFor(() => expect(btn("button-arm-toggle").disabled).toBe(false));
    expect(screen.queryByText(/Controlled by/)).toBeNull();
    unmount();
    lease.fail = true;
    render(<ControlDeck />);
    await waitFor(() => expect(btn("button-arm-toggle").disabled).toBe(false));
  });
});

describe("ControlDeck: commands and flight sessions", () => {
  it("takeoff starts a flight recording and landing ends it with the session id", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true, altitude: 12, position: { lat: 29.7, lng: -95.4 } };
    render(<ControlDeck />);
    await userEvent.click(btn("button-takeoff"));
    await waitFor(() => expect(sessions.start).toHaveBeenCalledWith("d1"));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ commandType: "takeoff", requireConnection: true }));
    expect(await screen.findByText("REC")).toBeInTheDocument();
    await userEvent.click(btn("button-land"));
    await waitFor(() => expect(sessions.end).toHaveBeenCalled());
    expect(sessions.end.mock.calls[0][0]).toMatchObject({ sessionId: "s-1", droneId: "d1" });
    await waitFor(() => expect(screen.queryByText("REC")).toBeNull());
  });

  it("a refused takeoff starts no recording and reports the error", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    dispatch.mockRejectedValue(new Error("Vehicle did not accept takeoff: DENIED"));
    render(<ControlDeck />);
    await userEvent.click(btn("button-takeoff"));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Vehicle did not accept takeoff: DENIED"));
    expect(sessions.start).not.toHaveBeenCalled();
  });

  it("an active session found on mount shows the recording indicator", async () => {
    perms.list = ["flight_control"];
    sessions.getActive.mockResolvedValue({ session: { id: "s-9", startTime: new Date().toISOString() } });
    render(<ControlDeck />);
    expect(await screen.findByText("REC")).toBeInTheDocument();
  });

  it("a failed arm keeps the displayed state and shows the error", async () => {
    perms.list = ["arm_disarm"];
    dispatch.mockRejectedValue(new Error("PreArm: GPS not healthy"));
    render(<ControlDeck />);
    await userEvent.click(btn("button-arm-toggle"));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("PreArm: GPS not healthy"));
    expect(btn("button-arm-toggle").textContent).toMatch(/^ARM$|ARM/);
    expect(btn("button-arm-toggle").textContent).not.toMatch(/DISARM/);
  });

  it("RTL needs an armed vehicle, not a Settings base, and says it returns to the launch point", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    const { unmount } = render(<ControlDeck />);
    expect(btn("button-rtl").disabled).toBe(true); // not armed
    unmount();
    telemetry.current = { armed: true };
    // A base saved in Settings is never sent to the vehicle: RTL must not claim to fly there.
    localStorage.setItem("mouse_base_location", JSON.stringify({ lat: 29.7, lng: -95.4, name: "Base" }));
    render(<ControlDeck />);
    await waitFor(() => expect(btn("button-rtl").disabled).toBe(false));
    expect(btn("button-rtl")).toHaveAccessibleName("RTL: return to launch point");
    expect(btn("button-rtl").title).not.toMatch(/Base/);
    await userEvent.click(btn("button-rtl"));
    await waitFor(() => expect(sentTypes()).toEqual(["rtl"]));
    expect(toasts.success).toHaveBeenCalledWith(expect.stringContaining("launch/home point"));
    expect(toasts.success).not.toHaveBeenCalledWith(expect.stringContaining("Base"));
  });

  it("RTL works with no base configured in Settings", async () => {
    perms.list = ["flight_control"];
    telemetry.current = { armed: true };
    render(<ControlDeck />);
    await waitFor(() => expect(btn("button-rtl").disabled).toBe(false));
    await userEvent.click(btn("button-rtl"));
    await waitFor(() => expect(sentTypes()).toEqual(["rtl"]));
  });

  it("backtrace and abort report failures", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    dispatch.mockRejectedValue(new Error("no link"));
    render(<ControlDeck />);
    await userEvent.click(btn("button-backtrace"));
    await userEvent.click(btn("button-abort"));
    await waitFor(() => expect(sentTypes()).toEqual(["backtrace", "abort"]));
    expect(toasts.error).toHaveBeenCalledTimes(2);
  });

  it("gripper needs no vehicle connection and only flips after an ack", async () => {
    perms.list = ["flight_control"];
    render(<ControlDeck />);
    await userEvent.click(btn("button-gripper"));
    await waitFor(() => expect(btn("button-gripper").textContent).toMatch(/RELEASE/));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ commandType: "gripper_open", requireConnection: false }));
    dispatch.mockRejectedValueOnce(new Error("servo busy"));
    await userEvent.click(btn("button-gripper"));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("servo busy"));
    expect(btn("button-gripper").textContent).toMatch(/RELEASE/);
  });

  it("follows gripper commands acknowledged elsewhere (the gamepad, the payload panel)", async () => {
    perms.list = ["flight_control"];
    render(<ControlDeck />);
    expect(btn("button-gripper").textContent).toMatch(/GRAB/);
    act(() => {
      window.dispatchEvent(new CustomEvent("command-acked", { detail: { commandType: "gripper_open" } }));
    });
    expect(btn("button-gripper").textContent).toMatch(/RELEASE/);
    act(() => {
      window.dispatchEvent(new CustomEvent("command-acked", { detail: { commandType: "gripper_close" } }));
    });
    expect(btn("button-gripper").textContent).toMatch(/GRAB/);
  });

  it("custom widgets for this page run their terminal command; display widgets do nothing", async () => {
    perms.list = ["flight_control"];
    localStorage.setItem("mouse_gui_widgets", JSON.stringify([
      { id: "w1", name: "Ping", type: "button", targetPage: "map", command: "status" },
      { id: "w2", name: "Volt", type: "display", targetPage: "map", displayValue: "12.4" },
      { id: "w3", name: "Other", type: "button", targetPage: "video", command: "x" },
    ]));
    render(<ControlDeck activeTab="map" />);
    expect(screen.getByTestId("widget-display-w2").textContent).toContain("12.4");
    expect(screen.queryByTestId("widget-button-w3")).toBeNull();
    await userEvent.click(screen.getByTestId("widget-button-w1"));
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ commandType: "terminal", payload: { command: "status" }, requireConnection: false }));
    act(() => {
      window.dispatchEvent(new CustomEvent("gui-config-changed", { detail: { widgets: [] } }));
    });
    expect(screen.queryByTestId("widget-button-w1")).toBeNull();
  });
});

describe("ControlDeck: pad status badge", () => {
  const pad = { id: "Test Pad", buttons: Array.from({ length: 17 }, () => ({ pressed: false })), axes: [0, 0, 0, 0, 0, 0, 0, 0] };
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    pad.buttons.forEach((b) => (b.pressed = false));
    pad.axes.fill(0);
    Object.defineProperty(navigator, "getGamepads", { value: () => [pad], configurable: true });
    localStorage.setItem("mouse_input_settings", JSON.stringify({ gamepadDevice: "auto", joystickDeadzone: "5" }));
    fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ success: true, persistent: true }) });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const tick = async (ms = 150) => {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  };

  it("does not read the pad itself: GamepadController does, on every tab (no double firing)", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    render(<ControlDeck />);
    for (const i of [0, 3, 8, 9, 11, 12]) pad.buttons[i].pressed = true;
    pad.axes[0] = 0.8;
    await tick();
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows 'Pad: ready', then 'Pad: live' while GamepadController reports input", async () => {
    perms.list = ["arm_disarm"];
    render(<ControlDeck />);
    expect(screen.getByTestId("badge-gamepad-status").textContent).toMatch(/Pad: ready/);
    act(() => {
      window.dispatchEvent(new CustomEvent("gamepad-activity"));
    });
    expect(screen.getByTestId("badge-gamepad-status").textContent).toMatch(/Pad: live/);
    await tick(700);
    expect(screen.getByTestId("badge-gamepad-status").textContent).toMatch(/Pad: ready/);
  });

  it("shows 'Pad: idle' for a pad disabled in Settings", () => {
    perms.list = ["arm_disarm", "flight_control"];
    localStorage.setItem("mouse_input_settings", JSON.stringify({ gamepadDevice: "none" }));
    render(<ControlDeck />);
    expect(screen.getByTestId("badge-gamepad-status").textContent).toMatch(/Pad: idle/);
  });
});
