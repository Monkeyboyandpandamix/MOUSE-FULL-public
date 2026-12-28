import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LostLinkCard } from "./LostLinkCard";
import { axeViolations } from "@/test/axe";

const { apiFetch, perms } = vi.hoisted(() => ({ apiFetch: vi.fn(), perms: { list: [] as string[] } }));
vi.mock("@/lib/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p) }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const drone = { id: 3, connectionString: "tcp:10.0.0.5:5760" };
const status = (configured: boolean) => ({
  autopilot: "ardupilot",
  vehicle: "copter",
  configured,
  mismatches: configured ? [] : ["FS_GCS_ENABLE", "FS_OPTIONS"],
  plan: { summary: "On loss of the ground link for 5 s: retrace the flown path home.", notes: ["note one"], retraceSupported: true },
  heartbeatNote: "Keep the telemetry stream running.",
});

beforeEach(() => {
  apiFetch.mockReset();
  perms.list = [];
});

describe("LostLinkCard", () => {
  it("warns when the vehicle ignores this server's heartbeats", async () => {
    apiFetch.mockResolvedValue({
      ...status(false),
      mismatches: [],
      gcsHeartbeat: { accepted: false, warning: "The vehicle treats only system ID 254 as its ground station (MAV_GCS_SYSID)." },
    });
    const user = userEvent.setup();
    render(<LostLinkCard drone={drone} />);
    await user.click(screen.getByRole("button", { name: "Check vehicle" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Vehicle ignores this server's heartbeats");
    expect(screen.getByRole("alert")).toHaveTextContent("system ID 254");
  });

  it("shows a plane's return path and PX4 warnings", async () => {
    apiFetch.mockResolvedValueOnce({
      ...status(false),
      vehicle: "plane",
      mismatches: ["return path (mission)"],
      retraceRoute: { method: "plane-return-path", ready: false, waypoints: 0, error: "The vehicle's mission has no return path: apply again" },
      warnings: [],
    });
    const user = userEvent.setup();
    render(<LostLinkCard drone={drone} />);
    await user.click(screen.getByRole("button", { name: "Check vehicle" }));
    expect(await screen.findByTestId("lost-link-retrace-route")).toHaveTextContent("no return path");
    expect(screen.getByRole("status")).toHaveTextContent("Vehicle differs: return path (mission)");

    apiFetch.mockResolvedValueOnce({
      ...status(true),
      autopilot: "px4",
      retraceRoute: { method: "px4-mission-reverse", positionItems: 3, note: "Return flies the mission backwards." },
      warnings: ["COM_DLL_EXCEPT is 1: PX4 ignores a lost ground link in Mission modes."],
    });
    await user.click(screen.getByRole("button", { name: "Check vehicle" }));
    await waitFor(() => expect(screen.getByTestId("lost-link-retrace-route")).toHaveTextContent("backwards"));
    expect(screen.getByRole("alert")).toHaveTextContent("COM_DLL_EXCEPT");
  });

  it("renders nothing without a drone", () => {
    const { container } = render(<LostLinkCard drone={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("lets a viewer check the vehicle but not apply", async () => {
    apiFetch.mockResolvedValue(status(false));
    const user = userEvent.setup();
    render(<LostLinkCard drone={drone} />);
    expect(screen.queryByTestId("button-lost-link-apply")).toBeNull();
    expect(screen.getByText(/needs the System Settings permission/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Check vehicle" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Vehicle differs: FS_GCS_ENABLE, FS_OPTIONS");
    const [url] = apiFetch.mock.calls[0];
    const q = new URL(url, "http://x").searchParams;
    expect(q.get("connectionString")).toBe(drone.connectionString);
    expect(q.get("action")).toBe("retrace_then_rtl");
    expect(q.get("pilotHasRc")).toBe("false");
  });

  it("applies the chosen action and re-checks", async () => {
    perms.list = ["system_settings"];
    apiFetch.mockImplementation(async (_path: string, init?: RequestInit) =>
      init?.method === "POST" ? { summary: "land" } : status(true));
    const user = userEvent.setup();
    render(<LostLinkCard drone={drone} />);

    const land = screen.getByRole("button", { name: "Land" });
    await user.click(land);
    expect(land).toHaveAttribute("aria-pressed", "true");
    const timeout = screen.getByLabelText(/Seconds without the ground station/);
    await user.clear(timeout);
    await user.type(timeout, "10");
    await user.click(screen.getByLabelText(/Do the same when the RC link is lost/));
    await user.click(screen.getByTestId("button-lost-link-apply"));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Vehicle is set up this way"));
    const post = apiFetch.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(post[0]).toBe("/api/mavlink/failsafe/lost-link");
    expect(JSON.parse(post[1].body)).toEqual({
      connectionString: drone.connectionString, action: "land", gcsTimeoutS: 10, rcLoss: false, pilotHasRc: false,
    });
  });

  it("disables both buttons when the drone has no connection", () => {
    perms.list = ["system_settings"];
    render(<LostLinkCard drone={{ id: 4, connectionString: "" }} />);
    expect(screen.getByRole("button", { name: "Check vehicle" })).toBeDisabled();
    expect(screen.getByTestId("button-lost-link-apply")).toBeDisabled();
    expect(screen.getByText("This drone has no connection set.")).toBeInTheDocument();
  });

  it("has no axe violations", async () => {
    perms.list = ["system_settings"];
    apiFetch.mockResolvedValue(status(true));
    const user = userEvent.setup();
    const { container } = render(<LostLinkCard drone={drone} />);
    await user.click(screen.getByRole("button", { name: "Check vehicle" }));
    await screen.findByRole("status");
    expect(await axeViolations(container)).toEqual([]);
  });
});
