import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TelemetryStreamStatus } from "@/lib/telemetryStreamStatus";
import { ServerGeofenceFeedCard } from "./ServerGeofenceFeedCard";
import { axeViolations } from "@/test/axe";

// vi.mock calls are hoisted above the imports; vi.hoisted makes these available to them.
const { apiFetch, perms } = vi.hoisted(() => ({ apiFetch: vi.fn(), perms: { list: [] as string[] } }));
vi.mock("@/lib/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p) }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const drone = { id: 7, name: "Alpha", connectionString: "udpout:192.168.1.20:14550" };
const stream = (over: Partial<TelemetryStreamStatus> = {}): TelemetryStreamStatus => ({
  droneId: "7", connectionString: "udpin:0.0.0.0:14551", running: true, startedAt: Date.now(),
  lastRowAt: Date.now(), rows: 42, restarts: 0, lastError: null, ...over,
});

/** Answers GET /api/telemetry/streams with `streams`; records everything else. */
function serve(streams: () => TelemetryStreamStatus[]) {
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/telemetry/streams" && !init?.method) return { streams: streams() };
    return { success: true };
  });
}
const writes = () => apiFetch.mock.calls.filter(([, init]) => init?.method);

beforeEach(() => {
  apiFetch.mockReset();
  perms.list = [];
});

describe("ServerGeofenceFeedCard", () => {
  it("renders nothing without a drone", () => {
    serve(() => []);
    const { container } = render(<ServerGeofenceFeedCard drone={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a viewer the feed state but no controls", async () => {
    serve(() => [stream()]);
    render(<ServerGeofenceFeedCard drone={drone} />);
    expect(await screen.findByRole("status")).toHaveTextContent("Live: 42 positions received");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByLabelText("Telemetry link")).toBeDisabled();
    expect(screen.getByText(/needs the Flight Control permission/)).toBeInTheDocument();
  });

  it("starts the feed with the trimmed link the operator typed", async () => {
    perms.list = ["flight_control"];
    let running: TelemetryStreamStatus[] = [];
    serve(() => running);
    const user = userEvent.setup();
    render(<ServerGeofenceFeedCard drone={drone} />);

    expect(await screen.findByRole("status")).toHaveTextContent(/^Off/);
    const startButton = screen.getByRole("button", { name: "Start feed" });
    expect(startButton).toBeDisabled();

    await user.type(screen.getByLabelText("Telemetry link"), "  udpin:0.0.0.0:14551 ");
    apiFetch.mockImplementationOnce(async () => {
      running = [stream({ lastRowAt: null, rows: 0 })];
      return { success: true };
    });
    await user.click(startButton);

    expect(writes()).toEqual([
      ["/api/telemetry/streams", expect.objectContaining({ method: "POST", body: JSON.stringify({ droneId: "7", connectionString: "udpin:0.0.0.0:14551" }) })],
    ]);
    expect(await screen.findByRole("button", { name: "Stop feed" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent("Connecting…");
    expect(screen.getByLabelText("Telemetry link")).toBeDisabled();
  });

  it("stops the feed for this drone only", async () => {
    perms.list = ["flight_control"];
    serve(() => [stream({ droneId: "other" }), stream({ restarts: 2 })]);
    const user = userEvent.setup();
    render(<ServerGeofenceFeedCard drone={drone} />);
    await user.click(await screen.findByRole("button", { name: "Stop feed" }));
    expect(writes()).toEqual([["/api/telemetry/streams/7", expect.objectContaining({ method: "DELETE" })]]);
    expect(screen.getByText("Reconnected 2 time(s).")).toBeInTheDocument();
  });

  it("shows a stale feed as a warning, not live", async () => {
    serve(() => [stream({ lastRowAt: Date.now() - 10_000 })]);
    render(<ServerGeofenceFeedCard drone={drone} />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/^Stale: last position 10 s ago/));
  });

  it("has no axe (WCAG A/AA) violations", async () => {
    serve(() => [stream()]);
    const { container } = render(<ServerGeofenceFeedCard drone={drone} />);
    await screen.findByRole("status");
    expect(await axeViolations(container)).toEqual([]);
  });
});
