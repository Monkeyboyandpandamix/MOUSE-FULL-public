import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RemoteLinkCard } from "./RemoteLinkCard";
import { axeViolations } from "@/test/axe";

const { apiFetch, perms } = vi.hoisted(() => ({ apiFetch: vi.fn(), perms: { list: [] as string[] } }));
vi.mock("@/lib/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p) }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const device = (over: Record<string, unknown> = {}) => ({
  id: "0123456789abcdef",
  droneId: "7",
  droneName: "Hexa",
  name: "pi-hexa",
  localPort: 47100,
  connectionString: "tcp:127.0.0.1:47100",
  createdAt: "2026-12-07T10:00:00Z",
  lastConnectedAt: "2026-12-07T10:01:00Z",
  revokedAt: null,
  rotationPending: false,
  link: { connected: true, listening: true, listenError: null, remoteAddress: "203.0.113.5", connectedAt: "2026-12-07T10:01:00Z",
    lastVehicleHeartbeatAt: "2026-12-07T10:02:00Z", localClients: 2, lastDisconnectAt: null, lastDisconnectReason: null },
  ...over,
});

function serve(listing: any) {
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/drones") return [{ id: 7, name: "Hexa" }];
    if (path === "/api/remote-link/devices") return listing;
    if (path === "/api/remote-link/enrollments" && init?.method === "POST") {
      return { secretCode: "ABCDE-FGHJK-MNPQR-STVWX", enrollment: { id: "e1", droneId: "7", deviceName: "x", expiresAt: "2026-12-07T10:15:00Z", createdBy: "a" } };
    }
    if (path.endsWith("/revoke")) return { success: true };
    return {};
  });
}

beforeEach(() => {
  apiFetch.mockReset();
  perms.list = [];
});

describe("RemoteLinkCard", () => {
  it("needs System Settings and loads nothing without it", () => {
    render(<RemoteLinkCard />);
    expect(screen.getByText(/needs the System Settings permission/)).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("shows device status and creates a one-time code for the chosen drone", async () => {
    perms.list = ["system_settings"];
    serve({ devices: [device()], enrollments: [], wsPath: "/api/remote-link/ws", tlsPort: null });
    const user = userEvent.setup();
    const { container } = render(<RemoteLinkCard />);
    expect(await screen.findByText("Connected")).toBeInTheDocument();
    expect(screen.getByText(/from 203\.0\.113\.5/)).toBeInTheDocument();

    const create = screen.getByTestId("button-remote-link-create");
    expect(create).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("option", { name: "Hexa" })).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText("Drone"), "7");
    await user.type(screen.getByLabelText("Device name (optional)"), "pi-hexa");
    await user.click(create);
    expect(await screen.findByTestId("remote-link-code")).toHaveTextContent("ABCDE-FGHJK-MNPQR-STVWX");
    expect(screen.getByRole("status")).toHaveTextContent("shown only now");
    const post = apiFetch.mock.calls.find(([p, init]) => p === "/api/remote-link/enrollments" && init?.method === "POST")!;
    expect(JSON.parse(post[1].body)).toEqual({ droneId: "7", deviceName: "pi-hexa", ttlMinutes: 15 });
    expect(await axeViolations(container)).toEqual([]);
  });

  it("revokes only after a confirmation", async () => {
    perms.list = ["system_settings"];
    serve({ devices: [device()], enrollments: [], wsPath: "/api/remote-link/ws", tlsPort: null });
    const user = userEvent.setup();
    render(<RemoteLinkCard />);
    await user.click(await screen.findByRole("button", { name: "Revoke pi-hexa" }));
    expect(apiFetch.mock.calls.some(([p]) => String(p).endsWith("/revoke"))).toBe(false);
    await user.click(screen.getByRole("button", { name: "Revoke pi-hexa now" }));
    await waitFor(() => expect(apiFetch.mock.calls.some(([p, init]) => p === "/api/remote-link/devices/0123456789abcdef/revoke" && init?.method === "POST")).toBe(true));
  });

  it("marks revoked devices and port errors", async () => {
    perms.list = ["system_settings"];
    serve({
      devices: [device({ id: "1111111111111111", name: "old", revokedAt: "2026-12-07T11:00:00Z", link: null }),
        device({ id: "2222222222222222", name: "busy", link: { ...device().link, connected: false, listening: false, listenError: "port 47100 is already in use" } })],
      enrollments: [{ id: "e2", droneId: "7", deviceName: "pi", expiresAt: "2026-12-07T10:15:00Z", createdBy: "a" }],
      wsPath: "/api/remote-link/ws",
      tlsPort: null,
    });
    const { container } = render(<RemoteLinkCard />);
    expect(await screen.findByText("Revoked")).toBeInTheDocument();
    expect(screen.getByText("Port error")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke old" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel code for Hexa" })).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  const policy = (over: Record<string, boolean> = {}) => ({
    requireSigning: true, requireGcsFailsafe: true, shortCodes: true, updatedAt: null, updatedBy: null, ...over,
  });
  const restricted = {
    restricted: true,
    reasons: ["signing required: no per-drone MAVLink signing key for tcp:127.0.0.1:47100", "GCS failsafe required: FS_GCS_ENABLE is 0"],
    signing: { required: true, ok: false, reason: "no key" },
    gcsFailsafe: { required: true, state: "blocked", reason: "FS_GCS_ENABLE is 0", checkedAt: null },
    credential: { issuedAt: "2026-11-01T10:00:00Z", ageDays: 31, rotationRequired: true, expiresAt: "2026-12-08T10:00:00Z" },
  };

  it("shows the three protections, saves a change, and says why a drone is restricted", async () => {
    perms.list = ["system_settings"];
    serve({ devices: [device({ policy: restricted })], enrollments: [], wsPath: "/api/remote-link/ws", tlsPort: null, policy: policy() });
    const user = userEvent.setup();
    const { container } = render(<RemoteLinkCard />);
    const signing = await screen.findByRole("switch", { name: "Require MAVLink signing" });
    expect(signing).toBeChecked();
    expect(screen.getByRole("switch", { name: "Require the vehicle's GCS failsafe" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Short-lived codes and credentials" })).toBeChecked();
    expect(screen.getByText(/At least one must stay on/)).toBeInTheDocument();
    // Short codes: 5 minutes by default, at most 5.
    expect(screen.getByLabelText("Code valid for (minutes, 1-5)")).toHaveValue(5);

    // Why the drone is restricted.
    expect(screen.getByText("Connected, restricted")).toBeInTheDocument();
    const why = screen.getByTestId("remote-link-restricted-0123456789abcdef");
    expect(why).toHaveTextContent("setup and recovery commands only");
    expect(why).toHaveTextContent("FS_GCS_ENABLE is 0");
    expect(why).toHaveTextContent("no per-drone MAVLink signing key");
    expect(screen.getByText(/Credential is 31 days old/)).toBeInTheDocument();

    await user.click(signing);
    await waitFor(() =>
      expect(apiFetch.mock.calls.some(([p, init]) => p === "/api/remote-link/policy" && init?.method === "PUT" && JSON.parse(init.body).requireSigning === false)).toBe(true),
    );
    expect(await axeViolations(container)).toEqual([]);
  });

  it("the only protection that is on cannot be switched off; without short codes, codes may last 60 minutes", async () => {
    perms.list = ["system_settings"];
    serve({ devices: [], enrollments: [], wsPath: "/api/remote-link/ws", tlsPort: null, policy: policy({ requireSigning: false, shortCodes: false }) });
    render(<RemoteLinkCard />);
    const failsafe = await screen.findByRole("switch", { name: "Require the vehicle's GCS failsafe" });
    expect(failsafe).toBeChecked();
    expect(failsafe).toBeDisabled();
    expect(screen.getByText(/only protection on, so it cannot be turned off/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Require MAVLink signing" })).toBeEnabled();
    expect(screen.getByRole("switch", { name: "Require MAVLink signing" })).not.toBeChecked();
    expect(screen.getByLabelText("Code valid for (minutes, 1-60)")).toHaveValue(15);
  });
});
