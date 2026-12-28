import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

const { toast } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: () => true, isLoggedIn: true, getRole: () => "admin" }),
}));
vi.mock("@/lib/commandService", () => ({ dispatchBackendCommand: vi.fn() }));

import { TerminalCommandsPanel } from "./TerminalCommandsPanel";

let catalogReply: () => Response;
const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
  if ((init?.method || "GET") === "PUT") return new Response(JSON.stringify({ success: true }), { status: 200 });
  return catalogReply();
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const catalogPuts = () => fetchMock.mock.calls.filter(([, i]) => i?.method === "PUT");

beforeEach(() => {
  fetchMock.mockClear();
  Object.values(toast).forEach((f) => typeof f === "function" && "mockReset" in f && f.mockReset());
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("TerminalCommandsPanel catalog load", () => {
  it("a server error shows the built-ins but never writes them over the saved catalog", async () => {
    catalogReply = () => json({ error: "Internal error" }, 500);
    render(<TerminalCommandsPanel />);
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/Could not load the saved command catalog/)));
    expect(catalogPuts()).toHaveLength(0);
    expect(screen.getAllByText(/ARM/i).length).toBeGreaterThan(0);
  });

  it("an empty saved catalog is seeded with the built-ins", async () => {
    catalogReply = () => json({ success: true, commands: [] });
    render(<TerminalCommandsPanel />);
    await waitFor(() => expect(catalogPuts()).toHaveLength(1));
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
