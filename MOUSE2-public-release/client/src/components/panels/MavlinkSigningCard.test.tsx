import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MavlinkSigningCard } from "./MavlinkSigningCard";
import { axeViolations } from "@/test/axe";

const { apiFetch, perms } = vi.hoisted(() => ({ apiFetch: vi.fn(), perms: { list: [] as string[] } }));
vi.mock("@/lib/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p) }),
}));
const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));

const entry = (over: Record<string, unknown> = {}) => ({
  link: "tcp:127.0.0.1:5763",
  aliases: [],
  droneId: "7",
  hasKey: true,
  fingerprint: "0123456789abcdef",
  setAt: "2026-12-07T10:00:00Z",
  setBy: "admin",
  state: "ok",
  pendingFingerprint: null,
  pendingSince: null,
  lastError: null,
  ...over,
});

function serve(keys: unknown[]) {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/api/drones") return [
      { id: 7, name: "Hexa", connectionString: "tcp:127.0.0.1:5763" },
      { id: 8, name: "Quad", connectionString: "udp:192.168.4.1:14550" },
      { id: 9, name: "Offline" },
    ];
    if (path === "/api/mavlink/signing") return { success: true, error: null, global: { configured: false, fingerprint: null }, storeKeySource: "env", keys, busy: [] };
    return { success: true };
  });
}

beforeEach(() => {
  apiFetch.mockReset();
  toast.warning.mockReset();
  perms.list = [];
});

describe("MavlinkSigningCard", () => {
  it("needs System Settings and loads nothing without it", () => {
    render(<MavlinkSigningCard />);
    expect(screen.getByText(/needs the System Settings permission/)).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("shows key status and fingerprint per drone, and provisions for the chosen one", async () => {
    perms.list = ["system_settings"];
    serve([entry()]);
    const user = userEvent.setup();
    const { container } = render(<MavlinkSigningCard />);
    expect(await screen.findByText("Own key")).toBeInTheDocument();
    expect(screen.getByText("0123456789abcdef")).toBeInTheDocument();
    expect(screen.getByText("No own key")).toBeInTheDocument();
    expect(screen.queryByText(/Offline/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Provision a signing key for Quad" }));
    await waitFor(() => {
      const call = apiFetch.mock.calls.find(([p]) => p === "/api/mavlink/signing/provision");
      expect(call).toBeTruthy();
      expect(JSON.parse(call![1].body)).toEqual({ connectionString: "udp:192.168.4.1:14550", droneId: "8" });
    });
    expect(await axeViolations(container)).toEqual([]);
  });

  it("removes only after a confirmation; an unconfirmed change offers Verify only", async () => {
    perms.list = ["system_settings"];
    serve([entry(), entry({ link: "udpout:192.168.4.1:14550", droneId: "8", state: "unconfirmed", pendingFingerprint: "fedcba9876543210" })]);
    const user = userEvent.setup();
    const { container } = render(<MavlinkSigningCard />);
    await user.click(await screen.findByRole("button", { name: "Remove the signing key of Hexa" }));
    expect(apiFetch.mock.calls.some(([p]) => p === "/api/mavlink/signing/remove")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Turn signing off on Hexa" }));
    await waitFor(() => expect(apiFetch.mock.calls.some(([p]) => p === "/api/mavlink/signing/remove")).toBe(true));
    expect(screen.getByText("Unconfirmed change")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Verify which key Quad holds" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rotate the signing key of Quad" })).toBeNull();
    expect(await axeViolations(container)).toEqual([]);
  });

  it("warns when a rotation stopped follow or the supervisor, which do not restart by themselves", async () => {
    perms.list = ["system_settings"];
    serve([entry()]);
    const base = apiFetch.getMockImplementation()!;
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) =>
      path === "/api/mavlink/signing/rotate"
        ? { success: true, restartedBridges: { streams: [], manualControlClosed: 1, stoppedFollow: ["7"], stoppedSupervisor: [] } }
        : base(path, init),
    );
    const user = userEvent.setup();
    render(<MavlinkSigningCard />);
    await user.click(await screen.findByRole("button", { name: "Rotate the signing key of Hexa" }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/stopped follow on this drone/)));
  });
});
