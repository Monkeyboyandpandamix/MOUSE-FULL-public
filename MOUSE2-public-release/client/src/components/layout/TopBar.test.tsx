import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

const { app, perms, dispatch } = vi.hoisted(() => ({
  app: { selectedDrone: { id: "d1", callsign: "Q1", name: "Quad", status: "online", connectionString: "tcp:10.0.0.5:5760" } as any },
  perms: { denied: [] as string[] },
  dispatch: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock("@/contexts/AppStateContext", () => ({
  useAppState: () => ({
    session: { isLoggedIn: true, user: { id: "1", username: "admin", fullName: "Admin", role: "admin" } },
    selectedDrone: app.selectedDrone,
    clearSession: vi.fn(),
    selectDrone: vi.fn(),
  }),
}));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => !perms.denied.includes(p), isLoggedIn: true, getRole: () => "admin" }),
}));
vi.mock("@/lib/commandService", () => ({ dispatchBackendCommand: (o: unknown) => dispatch(o) }));

import { TopBar } from "./TopBar";
import { installRadixShims } from "@/test/radixShims";
import { TooltipProvider } from "@/components/ui/tooltip";

beforeAll(installRadixShims);

class FakeWs {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  send() {}
  close() {}
}

beforeEach(() => {
  perms.denied = [];
  dispatch.mockReset().mockResolvedValue({ status: "acked" });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  vi.stubGlobal("WebSocket", FakeWs as any);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const telemetry = (detail: Record<string, unknown>) =>
  act(() => {
    window.dispatchEvent(new CustomEvent("telemetry-update", { detail }));
  });
const mode = () => screen.getByTestId("badge-flight-mode");
const critical = () => screen.getByTestId("status-critical-announcer");

describe("TopBar vehicle status", () => {
  it("shows the reported flight mode, not a fixed one, and '--' before any telemetry", async () => {
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    expect(within(mode()).getByText("--")).toBeInTheDocument();
    expect(mode()).toHaveAttribute("aria-label", "Flight mode: unknown");
    telemetry({ droneId: "d1", flightMode: "LOITER", armed: false, gpsSatellites: 12, batteryPercent: 80 });
    expect(within(mode()).getByText("LOITER")).toBeInTheDocument();
    expect(screen.getByTestId("status-system-announcer")).toHaveTextContent("System ready");
  });

  it("does not count unreported equipment (RC RSSI, lidar) as faults", () => {
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    telemetry({ droneId: "d1", flightMode: "GUIDED", armed: false, gpsSatellites: 10, batteryPercent: 60 });
    expect(screen.getByTestId("status-system-announcer")).toHaveTextContent(/^System ready$/);
  });

  it("ignores another drone's telemetry", () => {
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    telemetry({ droneId: "other", flightMode: "RTL", armed: true, gpsSatellites: 10, batteryPercent: 60 });
    expect(within(mode()).getByText("--")).toBeInTheDocument();
  });

  it("reports telemetry lost after 5 s of silence and announces it assertively, with arming and mode changes", async () => {
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    telemetry({ droneId: "d1", flightMode: "STABILIZE", armed: false, gpsSatellites: 10, batteryPercent: 60 });
    telemetry({ droneId: "d1", flightMode: "STABILIZE", armed: true, gpsSatellites: 10, batteryPercent: 60 });
    expect(critical()).toHaveTextContent("Armed");
    telemetry({ droneId: "d1", flightMode: "AUTO", armed: true, gpsSatellites: 10, batteryPercent: 60 });
    expect(critical()).toHaveTextContent("Mode AUTO");
    expect(critical()).toHaveAttribute("aria-live", "assertive");
    for (let i = 0; i < 7; i++) {
      act(() => {
        vi.advanceTimersByTime(1000);
      });
    }
    expect(critical()).toHaveTextContent("Telemetry lost");
    expect(within(mode()).getByText("--")).toBeInTheDocument();
    expect(screen.getByTestId("status-system-announcer")).toHaveTextContent("Check system: Telemetry lost");
  });

  it("labels unknown readouts as not reported instead of '--%'", () => {
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    expect(screen.getByTestId("text-topbar-battery")).toHaveTextContent(/^--$/);
    expect(screen.getByRole("img", { name: "Drone battery: not reported" })).toBeInTheDocument();
    telemetry({ droneId: "d1", flightMode: "LOITER", armed: false, gpsSatellites: 12, batteryPercent: 80 });
    expect(screen.getByTestId("text-topbar-battery")).toHaveTextContent("80%");
    expect(screen.getByRole("img", { name: "Drone battery: 80 percent" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "GPS satellites: 12" })).toBeInTheDocument();
  });
});

describe("TopBar SOS (emergency LAND)", () => {
  const sos = () => screen.getByTestId("button-emergency-land") as HTMLButtonElement;

  it("is disabled for a user without flight_control, says why, and sends nothing", () => {
    perms.denied = ["flight_control"];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    expect(sos().disabled).toBe(true);
    expect(sos()).toHaveAccessibleName("SOS: emergency land (needs flight control permission)");
    expect(sos().parentElement).toHaveAttribute("title", expect.stringContaining("needs the flight control permission"));
    fireEvent.click(sos());
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("with flight_control, asks for confirmation and then sends LAND", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    expect(sos().disabled).toBe(false);
    expect(sos()).toHaveAccessibleName("SOS: emergency land");
    // React's async act() never settles under this file's fake setInterval, so
    // click inside a sync act() and wait with vitest's own (real-timer) waitFor.
    act(() => {
      fireEvent.click(sos());
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ commandType: "land" }));
    await vi.waitFor(() => expect(sos().disabled).toBe(false));
  });

  it("sends nothing when the confirmation is cancelled", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    act(() => {
      fireEvent.click(sos());
    });
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("TopBar session revocation", () => {
  const sockets: FakeWs[] = [];
  class TrackedWs extends FakeWs {
    constructor() {
      super();
      sockets.push(this);
    }
  }

  function storeSession() {
    localStorage.setItem("mouse_gcs_session_token", "tok");
    localStorage.setItem("mouse_gcs_session", JSON.stringify({ user: { id: "1", username: "admin" }, isLoggedIn: true }));
  }

  function stubSessionCheck(status: number) {
    const check = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/api/auth/session"
        ? new Response("{}", { status })
        : new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", check);
    return check;
  }

  beforeEach(() => {
    sockets.length = 0;
    vi.stubGlobal("WebSocket", TrackedWs as any);
    localStorage.clear();
  });

  it("auth_revoked rechecks the session over HTTP and logs out when the server refuses it", async () => {
    storeSession();
    const check = stubSessionCheck(401);
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    act(() => {
      sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type: "auth_revoked", data: { error: "Session ended" } }) });
    });
    await vi.waitFor(() => expect(localStorage.getItem("mouse_gcs_session_token")).toBeNull());
    expect(check.mock.calls.some(([u]) => String(u) === "/api/auth/session")).toBe(true);
  });

  it("a 1008 close whose recheck the server accepts keeps the session", async () => {
    storeSession();
    const check = stubSessionCheck(200);
    render(<TooltipProvider><TopBar /></TooltipProvider>);
    act(() => {
      (sockets.at(-1)!.onclose as unknown as (e: { code: number }) => void)({ code: 1008 });
    });
    await vi.waitFor(() => expect(check.mock.calls.some(([u]) => String(u) === "/api/auth/session")).toBe(true));
    expect(localStorage.getItem("mouse_gcs_session_token")).toBe("tok");
  });
});
