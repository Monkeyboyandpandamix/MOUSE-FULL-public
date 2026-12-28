import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// vi.mock calls are hoisted above the imports; vi.hoisted makes these available to them.
const { dispatch, perms, telemetry, lease } = vi.hoisted(() => ({
  dispatch: vi.fn(),
  perms: { list: [] as string[] },
  telemetry: { current: null as null | { armed?: boolean } },
  lease: { heldBy: null as string | null },
}));
vi.mock("@/lib/commandService", () => ({ dispatchBackendCommand: (o: unknown) => dispatch(o) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/TelemetryContext", () => ({ useTelemetry: () => telemetry.current }));
vi.mock("@/contexts/AppStateContext", () => ({
  useAppState: () => ({ selectedDrone: { id: "d1", connectionString: "udpout:192.168.1.5:14550" } }),
}));
vi.mock("@/lib/api", () => ({
  flightSessionsApi: { start: vi.fn(async () => ({})), end: vi.fn(async () => ({})), getActive: vi.fn(async () => ({})) },
  commandsApi: { getLease: vi.fn(async () => ({ lease: lease.heldBy ? { holder: lease.heldBy, holderName: lease.heldBy } : null })) },
}));
vi.mock("@/lib/queryClient", () => ({ queryClient: { invalidateQueries: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

import { ControlDeck } from "./ControlDeck";
import { axeViolations } from "@/test/axe";

const btn = (id: string) => screen.getByTestId(id) as HTMLButtonElement;

beforeEach(() => {
  dispatch.mockReset();
  dispatch.mockResolvedValue({ status: "acked" });
  perms.list = [];
  telemetry.current = null;
  lease.heldBy = null;
  localStorage.clear();
});

describe("ControlDeck", () => {
  it("shows a viewer no flight controls at all", () => {
    render(<ControlDeck />);
    expect(screen.getByText(/View-Only Mode/)).toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("an arm/disarm-only user can arm and abort but cannot fly", () => {
    perms.list = ["arm_disarm"];
    telemetry.current = { armed: true };
    render(<ControlDeck />);
    expect(btn("button-arm-toggle").disabled).toBe(false);
    // The server checks arm_disarm for abort, not flight_control.
    expect(btn("button-abort").disabled).toBe(false);
    for (const id of ["button-takeoff", "button-land", "button-rtl"]) expect(btn(id).disabled, id).toBe(true);
  });

  it("a flight-control-only user cannot abort (the server would refuse it with 403)", async () => {
    perms.list = ["flight_control"];
    telemetry.current = { armed: true };
    render(<ControlDeck />);
    await waitFor(() => expect(btn("button-land").disabled).toBe(false));
    expect(btn("button-abort").disabled).toBe(true);
    expect(btn("button-abort")).toHaveAttribute("title", "Abort needs the arm/disarm permission");
    await userEvent.click(btn("button-abort"));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps ABORT available on a vehicle not known to be armed, and sends it", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    render(<ControlDeck />);
    expect(btn("button-takeoff").disabled).toBe(true);
    expect(btn("button-abort").disabled).toBe(false);
    await userEvent.click(btn("button-abort"));
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ commandType: "abort", requireConnection: true })));
  });

  it("enables takeoff and landing only once telemetry says armed", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    telemetry.current = { armed: true };
    render(<ControlDeck />);
    await waitFor(() => expect(btn("button-takeoff").disabled).toBe(false));
    expect(btn("button-land").disabled).toBe(false);
    await userEvent.click(btn("button-land"));
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ commandType: "land" })));
  });

  it("ARM sends arm, and does not claim the vehicle armed before telemetry says so", async () => {
    perms.list = ["arm_disarm"];
    render(<ControlDeck />);
    await userEvent.click(btn("button-arm-toggle"));
    await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ commandType: "arm" })));
    expect(btn("button-arm-toggle").textContent).toMatch(/ARM/);
    expect(btn("button-arm-toggle").textContent).not.toMatch(/DISARM/);
  });

  it("follows the arm state reported by other components", async () => {
    perms.list = ["arm_disarm", "flight_control"];
    render(<ControlDeck />);
    window.dispatchEvent(new CustomEvent("arm-state-changed", { detail: { armed: true } }));
    await waitFor(() => expect(btn("button-arm-toggle").textContent).toMatch(/DISARM/));
  });

  it("has no axe (WCAG A/AA) violations with full flight permissions", async () => {
    perms.list = ["arm_disarm", "flight_control", "abort_mission"];
    telemetry.current = { armed: true };
    const { container } = render(<ControlDeck />);
    expect(await axeViolations(container)).toEqual([]);
  });
});
