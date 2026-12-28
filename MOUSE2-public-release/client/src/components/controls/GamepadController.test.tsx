/**
 * GamepadController: the app-wide gamepad loop (mounted on every tab in
 * pages/home.tsx). Edge-triggered buttons, per-action permissions (COV7-PAD),
 * emergency stop as ABORT, gripper toggle state, gimbal recenter, and
 * MANUAL_CONTROL from the sticks. Runs on fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

const { dispatch, perms, telemetry, toasts, drone } = vi.hoisted(() => ({
  dispatch: vi.fn(),
  perms: { list: [] as string[] },
  telemetry: { current: null as null | Record<string, unknown> },
  toasts: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  drone: { current: { id: "d1", connectionString: "udpout:192.168.1.5:14550" } as any },
}));
vi.mock("@/lib/commandService", () => ({ dispatchBackendCommand: (o: unknown) => dispatch(o) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/TelemetryContext", () => ({ useTelemetry: () => telemetry.current }));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: drone.current }) }));
vi.mock("sonner", () => ({ toast: toasts }));

import { GamepadController, GAMEPAD_ACTIVITY_EVENT } from "./GamepadController";

const sentTypes = () => dispatch.mock.calls.map((c) => (c[0] as any).commandType);
const pad = { id: "Test Pad", buttons: Array.from({ length: 17 }, () => ({ pressed: false })), axes: [0, 0, 0, 0, 0, 0, 0, 0] };
const fetchMock = vi.fn();

const tick = async (ms = 150) => {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
};
const press = (i: number, v = true) => {
  pad.buttons[i].pressed = v;
};
/** Press and release button i, one poll each. */
const tap = async (i: number) => {
  press(i);
  await tick();
  press(i, false);
  await tick();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  dispatch.mockReset();
  dispatch.mockResolvedValue({ status: "acked" });
  perms.list = [];
  telemetry.current = null;
  drone.current = { id: "d1", connectionString: "udpout:192.168.1.5:14550" };
  for (const t of Object.values(toasts)) t.mockReset();
  localStorage.clear();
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

describe("GamepadController: buttons", () => {
  it("fires arm once per press (edge-triggered) and reports pad activity", async () => {
    perms.list = ["arm_disarm"];
    const onActivity = vi.fn();
    window.addEventListener(GAMEPAD_ACTIVITY_EVENT, onActivity);
    render(<GamepadController />);
    press(9);
    await tick();
    await tick();
    await tick(); // held: still one command
    window.removeEventListener(GAMEPAD_ACTIVITY_EVENT, onActivity);
    expect(sentTypes()).toEqual(["arm"]);
    expect(onActivity).toHaveBeenCalled();
    expect(toasts.info).toHaveBeenCalledWith("Gamepad: arm acknowledged");
  });

  it("emergency stop sends ABORT (not a disarm the autopilot refuses in flight) on every press, and reports it", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    render(<GamepadController />);
    for (let i = 0; i < 3; i++) {
      press(8);
      await tick(140);
      press(8, false);
      await tick(140);
    }
    expect(sentTypes()).toEqual(["abort", "abort", "abort"]);
    expect(sentTypes()).not.toContain("disarm");
    expect(dispatch.mock.calls[0][0]).toMatchObject({ requireConnection: true });
    expect(toasts.warning).toHaveBeenCalledWith(expect.stringContaining("EMERGENCY STOP: abort acknowledged"), expect.anything());
  });

  it("a refused emergency stop is reported, never swallowed", async () => {
    perms.list = ["arm_disarm"];
    dispatch.mockRejectedValue(new Error("no link"));
    render(<GamepadController />);
    await tap(8);
    expect(sentTypes()).toEqual(["abort"]);
    expect(toasts.error).toHaveBeenCalledWith("EMERGENCY STOP failed: no link", expect.anything());
  });

  it("emergency stop needs arm_disarm; flight control alone sends no abort", async () => {
    perms.list = ["flight_control"];
    render(<GamepadController />);
    await tap(8);
    expect(sentTypes()).toEqual([]);
  });

  it("arm and RTL buttons need their permissions; flight modes need flight control", async () => {
    perms.list = ["arm_disarm"];
    render(<GamepadController />);
    press(3); // RTL
    press(12); // takeoff
    press(4); // loiter
    press(11); // gimbal recenter
    press(0); // gripper
    await tick();
    expect(sentTypes()).toEqual([]);
  });

  it("with flight control: RTL, takeoff, land and mode buttons dispatch the right commands", async () => {
    perms.list = ["flight_control"];
    render(<GamepadController />);
    for (const [i, expected] of [[3, "rtl"], [12, "takeoff"], [13, "land"], [4, "set_mode"], [6, "set_mode"], [7, "set_mode"]] as const) {
      await tap(i);
      expect(sentTypes().at(-1), String(i)).toBe(expected);
    }
    const modes = dispatch.mock.calls.filter((c) => (c[0] as any).commandType === "set_mode").map((c) => (c[0] as any).payload.mode);
    expect(modes).toEqual(["LOITER", "STABILIZE", "ALT_HOLD"]);
    expect(toasts.success).toHaveBeenCalledWith(expect.stringContaining("launch/home point"));
    press(9); // arm toggle without arm permission
    await tick();
    expect(sentTypes()).not.toContain("arm");
  });

  it("a refused mode change is reported, not swallowed", async () => {
    perms.list = ["flight_control"];
    dispatch.mockRejectedValue(new Error("Mode change refused"));
    render(<GamepadController />);
    await tap(4);
    expect(toasts.error).toHaveBeenCalledWith("Gamepad LOITER mode failed: Mode change refused");
  });

  it("a view-only user's pad sends nothing: no emergency stop, payload or gimbal commands (COV7-PAD)", async () => {
    perms.list = ["view_camera"];
    render(<GamepadController />);
    for (const i of [8, 0, 2, 5, 11, 9, 3]) await tap(i);
    expect(sentTypes()).toEqual([]);
  });

  it("a remapped button takes effect after gamepad-mapping-changed", async () => {
    perms.list = ["arm_disarm"];
    render(<GamepadController />);
    localStorage.setItem("mouse_gamepad_mapping", JSON.stringify({ emergency_stop: { kind: "button", index: 1 } }));
    act(() => {
      window.dispatchEvent(new CustomEvent("gamepad-mapping-changed"));
    });
    await tap(8); // old binding
    expect(sentTypes()).toEqual([]);
    await tap(1);
    expect(sentTypes()).toEqual(["abort"]);
  });

  it("a pad disabled in Settings sends nothing", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    localStorage.setItem("mouse_input_settings", JSON.stringify({ gamepadDevice: "none" }));
    render(<GamepadController />);
    press(8);
    press(9);
    await tick();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("GamepadController: payload and gimbal", () => {
  it("gripper toggle alternates open and close, flipping only after an ack", async () => {
    perms.list = ["flight_control"];
    render(<GamepadController />);
    await tap(0);
    await tap(0);
    dispatch.mockRejectedValueOnce(new Error("servo busy"));
    await tap(0); // refused: stays closed
    await tap(0);
    expect(sentTypes()).toEqual(["gripper_open", "gripper_close", "gripper_open", "gripper_open"]);
    expect(dispatch.mock.calls[0][0]).toMatchObject({ requireConnection: false });
    expect(toasts.error).toHaveBeenCalledWith("Gamepad gripper open failed: servo busy");
    expect(toasts.success).toHaveBeenCalledWith("Gamepad: gripper closed");
  });

  it("gripper toggle follows gripper commands acknowledged elsewhere", async () => {
    perms.list = ["flight_control"];
    render(<GamepadController />);
    act(() => {
      window.dispatchEvent(new CustomEvent("command-acked", { detail: { commandType: "gripper_open" } }));
    });
    await tap(0);
    expect(sentTypes()).toEqual(["gripper_close"]);
  });

  it("gimbal recenter sends gimbal pitch 0 yaw 0; old snapshot/record bindings send nothing", async () => {
    perms.list = ["flight_control"];
    // A mapping saved before snapshot/record were removed still loads.
    localStorage.setItem(
      "mouse_gamepad_mapping",
      JSON.stringify({ camera_snapshot: { kind: "button", index: 2 }, record_toggle: { kind: "button", index: 5 } }),
    );
    render(<GamepadController />);
    await tap(2);
    await tap(5);
    expect(sentTypes()).toEqual([]);
    await tap(11);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toMatchObject({ commandType: "gimbal", payload: { pitch: 0, yaw: 0 } });
    expect(toasts.info).toHaveBeenCalledWith("Gamepad: gimbal recentred");
  });
});

describe("GamepadController: sticks", () => {
  it("sticks send MANUAL_CONTROL only when armed, with pitch on x and roll on y", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    const { rerender } = render(<GamepadController />);
    pad.axes[0] = 0.5; // roll right
    pad.axes[1] = -0.5; // stick forward (pitch axis scale -1)
    await tick();
    expect(fetchMock).not.toHaveBeenCalled(); // disarmed
    telemetry.current = { armed: true };
    rerender(<GamepadController />);
    await tick();
    expect(fetchMock).toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/mavlink/manual-control");
    const body = JSON.parse((init as any).body);
    expect(body).toMatchObject({ connectionString: "udpout:192.168.1.5:14550", x: 200, y: 200, z: 500, r: 0, buttons: 0 });
  });

  it("follows the arm state reported by other components", async () => {
    perms.list = ["flight_control"];
    render(<GamepadController />);
    pad.axes[2] = 0.8;
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new CustomEvent("arm-state-changed", { detail: { armed: true } }));
    });
    await tick();
    expect(fetchMock).toHaveBeenCalled();
  });

  it("stick values inside the deadzone send nothing, and a corrupt high scale is clamped", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    localStorage.setItem("mouse_gamepad_mapping", JSON.stringify({ axis_roll: { kind: "axis", index: 0, scale: 9999 } }));
    render(<GamepadController />);
    pad.axes[0] = 0.03;
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    pad.axes[0] = 0.9;
    await tick();
    const body = JSON.parse((fetchMock.mock.calls[0][1] as any).body);
    expect(Math.abs(body.y)).toBeLessThanOrEqual(400);
  });

  it("warns once when the link only takes short manual-control bursts", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, persistent: false }) });
    render(<GamepadController />);
    pad.axes[2] = 0.8;
    await tick();
    await tick();
    await tick();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(toasts.warning).toHaveBeenCalledTimes(1);
  });

  it("a failing manual-control request is reported at most once per 10 s", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    fetchMock.mockRejectedValue(new Error("network down"));
    render(<GamepadController />);
    pad.axes[3] = -1;
    await tick();
    await tick();
    await tick();
    expect(toasts.error).toHaveBeenCalledTimes(1);
    expect(toasts.error).toHaveBeenCalledWith("Manual control connection failed");
  });
});
