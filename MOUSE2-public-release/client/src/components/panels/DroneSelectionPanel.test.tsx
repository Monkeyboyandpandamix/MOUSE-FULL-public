import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { toast, serial } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
  serial: { status: 200, body: {} as unknown },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: () => true, isAdmin: () => true, isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectDrone: vi.fn() }) }));
vi.mock("@/lib/api", () => ({
  dronesApi: { list: vi.fn(async () => []), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));

import { DroneSelectionPanel } from "./DroneSelectionPanel";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  if (String(input) === "/api/serial-ports") return json(serial.body, serial.status);
  return json({});
});

async function openAddDialog() {
  const user = userEvent.setup();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DroneSelectionPanel onDroneSelected={() => {}} />
    </QueryClientProvider>,
  );
  await user.click(await screen.findByTestId("button-add-drone"));
  return user;
}

beforeEach(() => {
  serial.status = 200;
  serial.body = { success: true, platform: "linux", ports: [], note: "" };
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  [toast, toast.success, toast.error, toast.info, toast.warning].forEach((f) => f.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DroneSelectionPanel serial scan", () => {
  it("lists the serial devices the server reports and uses the one picked", async () => {
    serial.body = {
      success: true,
      platform: "linux",
      ports: [
        { path: "/dev/ttyACM0", name: "ttyACM0" },
        { path: "/dev/ttyUSB0", name: "ttyUSB0" },
      ],
    };
    const user = await openAddDialog();
    await user.click(screen.getByRole("button", { name: "Scan for serial devices" }));

    const pick = await screen.findByRole("button", { name: "Use serial port /dev/ttyUSB0" });
    expect(screen.getByRole("button", { name: "Use serial port /dev/ttyACM0" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/serial-ports");
    // Nothing is filled in until the operator chooses, and nothing claims a flight controller was found.
    expect(screen.getByLabelText("Connection String")).toHaveValue("");
    expect(screen.getByTestId("serial-scan-result")).toHaveTextContent(/was not checked/);
    for (const f of [toast.success, toast.info]) {
      expect(f).not.toHaveBeenCalledWith(expect.stringMatching(/Flight Controller/i));
    }

    await user.click(pick);
    expect(screen.getByLabelText("Connection String")).toHaveValue("serial:/dev/ttyUSB0:57600");
  });

  it("says so when no serial device is present", async () => {
    const user = await openAddDialog();
    await user.click(screen.getByRole("button", { name: "Scan for serial devices" }));
    await waitFor(() => expect(screen.getByTestId("serial-scan-result")).toHaveTextContent(/No serial devices found/));
    expect(screen.queryByRole("button", { name: /^Use serial port/ })).toBeNull();
    expect(screen.getByLabelText("Connection String")).toHaveValue("");
  });

  it("reports a refused scan instead of inventing a port", async () => {
    serial.status = 403;
    serial.body = { success: false, error: "Insufficient permissions: system_settings required" };
    const user = await openAddDialog();
    await user.click(screen.getByRole("button", { name: "Scan for serial devices" }));
    await waitFor(() => expect(screen.getByTestId("serial-scan-result")).toHaveTextContent(/Scan failed: Insufficient permissions/));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Serial port scan failed/));
    expect(screen.getByLabelText("Connection String")).toHaveValue("");
  });
});
