import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// vi.mock calls are hoisted above the imports; vi.hoisted makes these available to them.
const { dispatchBackendCommand, perms, toast } = vi.hoisted(() => ({
  dispatchBackendCommand: vi.fn(),
  perms: { list: [] as string[] },
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/lib/commandService", () => ({
  dispatchBackendCommand: (...args: unknown[]) => dispatchBackendCommand(...args),
}));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p) }),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/components/navigation/FcNavStatusCard", () => ({ FcNavStatusCard: () => null }));

import { GpsDeniedNavPanel } from "./GpsDeniedNavPanel";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

beforeEach(() => {
  dispatchBackendCommand.mockReset();
  Object.values(toast).forEach((fn) => fn.mockReset());
  perms.list = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});

async function openNavigateTab() {
  const user = userEvent.setup();
  render(<GpsDeniedNavPanel />);
  await user.click(screen.getByRole("tab", { name: "Navigate" }));
  return user;
}

describe("GpsDeniedNavPanel backtrace", () => {
  it("dispatches the real backtrace command (not RTL) and reports the outcome", async () => {
    perms.list = ["flight_control"];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    let finish: (v: unknown) => void = () => {};
    dispatchBackendCommand.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const user = await openNavigateTab();

    await user.click(screen.getByRole("button", { name: /Start Backtrace/ }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(dispatchBackendCommand).toHaveBeenCalledTimes(1);
    expect(dispatchBackendCommand).toHaveBeenCalledWith({ commandType: "backtrace", timeoutMs: 60_000 });
    expect(screen.getByTestId("button-backtrace")).toBeDisabled();
    expect(screen.getByTestId("button-backtrace")).toHaveTextContent("Starting backtrace...");

    await act(async () => finish({ status: "acked", result: { ack: 0, downloadedItems: 5, uploadedItems: 4 } }));
    expect(toast.success).toHaveBeenCalledWith("Backtrace started: flying 4 waypoints in reverse (AUTO)");
    expect(screen.getByTestId("button-backtrace")).toBeEnabled();
  });

  it("shows the server's error when the backtrace fails", async () => {
    perms.list = ["flight_control"];
    vi.spyOn(window, "confirm").mockReturnValue(true);
    dispatchBackendCommand.mockRejectedValue(
      new Error("Backtrace requires at least 2 positioned navigation waypoints on the flight controller mission"),
    );
    const user = await openNavigateTab();

    await user.click(screen.getByRole("button", { name: /Start Backtrace/ }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Backtrace requires at least 2 positioned navigation waypoints on the flight controller mission",
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("sends nothing when the operator cancels the confirmation", async () => {
    perms.list = ["flight_control"];
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = await openNavigateTab();

    await user.click(screen.getByRole("button", { name: /Start Backtrace/ }));
    expect(dispatchBackendCommand).not.toHaveBeenCalled();
  });

  it("is disabled without the flight_control permission", async () => {
    await openNavigateTab();
    expect(screen.getByRole("button", { name: /Start Backtrace/ })).toBeDisabled();
    expect(screen.getByTestId("text-backtrace-permission")).toHaveTextContent("Backtrace needs the Flight Control permission.");
    expect(dispatchBackendCommand).not.toHaveBeenCalled();
  });
});

describe("GpsDeniedNavPanel guidance target", () => {
  it("says the target is on screen only and never sends a vehicle command", async () => {
    perms.list = ["flight_control"];
    const user = await openNavigateTab();
    expect(screen.getByTestId("text-guidance-target-note")).toHaveTextContent("It is not sent to the vehicle");
    expect(screen.queryByRole("button", { name: /^Navigate$/ })).toBeNull();

    const events: unknown[] = [];
    const onCommand = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener("ml-nav-command", onCommand);
    try {
      fireEvent.change(screen.getByLabelText("Target latitude"), { target: { value: "29.7174" } });
      fireEvent.change(screen.getByLabelText("Target longitude"), { target: { value: "-95.4018" } });
      await user.click(screen.getByRole("button", { name: /Show target on screen/ }));
    } finally {
      window.removeEventListener("ml-nav-command", onCommand);
    }

    expect(events).toEqual([
      { command: "set_nav_destination", destination: { lat: 29.7174, lng: -95.4018, alt: 30 } },
    ]);
    expect(toast.info).toHaveBeenCalledWith("Guidance target set on screen only. It is not sent to the vehicle.");
    expect(dispatchBackendCommand).not.toHaveBeenCalled();
  });

  it("rejects coordinates out of range", async () => {
    const user = await openNavigateTab();
    fireEvent.change(screen.getByLabelText("Target latitude"), { target: { value: "123" } });
    fireEvent.change(screen.getByLabelText("Target longitude"), { target: { value: "10" } });
    await user.click(screen.getByRole("button", { name: /Show target on screen/ }));
    expect(toast.error).toHaveBeenCalledWith("Enter a latitude between -90 and 90 and a longitude between -180 and 180");
  });
});
