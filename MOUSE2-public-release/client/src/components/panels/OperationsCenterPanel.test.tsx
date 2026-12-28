import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { perms, toastSuccess, toastError } = vi.hoisted(() => ({
  perms: { list: ["access_flight_recorder", "system_settings"] as string[] },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError, info: vi.fn(), warning: vi.fn() } }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p) }),
}));

import { OperationsCenterPanel } from "./OperationsCenterPanel";
import { axeViolations } from "@/test/axe";

type Call = { method: string; url: string; body: any };
let calls: Call[] = [];
let customers: any[] = [];

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  perms.list = ["access_flight_recorder", "system_settings"];
  toastSuccess.mockReset();
  toastError.mockReset();
  calls = [];
  customers = [
    { id: "c1", name: "Acme Survey", status: "vip", email: "ops@acme.test", phone: null, createdAt: "t", updatedAt: "t" },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url === "/api/ops/summary") return json({ customerCount: customers.length, activeAircraft: 0, readyBatteries: 0, dueMaintenance: 0, missionCount: 0, completedFlightSessions: 0, totalFlightHours: 0 });
      if (url === "/api/ops/customers" && method === "GET") return json(customers);
      if (url === "/api/ops/customers" && method === "POST") {
        const created = { id: "c2", status: "lead", createdAt: "t", updatedAt: "t", ...body };
        customers = [...customers, created];
        return json(created, 201);
      }
      if (url.startsWith("/api/ops/customers/") && method === "DELETE") {
        customers = customers.filter((c) => !url.endsWith(c.id));
        return json({ success: true });
      }
      if (url.startsWith("/api/ops/")) return json([]);
      if (url === "/api/ai/status") return json({ status: "disabled", provider: "ollama", enabled: false });
      if (url === "/api/settings/ai") return json([]);
      return json({ error: "unexpected" }, 404);
    }),
  );
});

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <OperationsCenterPanel />
    </QueryClientProvider>,
  );
}

describe("OperationsCenterPanel", () => {
  it("lists records and adds one through a labelled form, sending empty fields as null", async () => {
    const user = userEvent.setup();
    renderPanel();
    expect(await screen.findByText("Acme Survey")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Add customer" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Name *"), "Bayou Inspections");
    await user.type(within(dialog).getByLabelText("Phone"), "555-0100");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toMatchObject({ name: "Bayou Inspections", phone: "555-0100", email: null, status: "lead" });
    expect(await screen.findByText("Bayou Inspections")).toBeTruthy();
  });

  it("asks before deleting", async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText("Acme Survey");
    await user.click(screen.getByRole("button", { name: /Delete/ }));
    const confirm = await screen.findByRole("alertdialog");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/ops/customers/c1")).toBe(true));
  });

  it("is read-only without System Settings and never asks for the AI settings", async () => {
    perms.list = ["access_flight_recorder"];
    renderPanel();
    await screen.findByText("Acme Survey");
    expect(screen.queryByRole("button", { name: "Add customer" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
    expect(screen.queryByLabelText("Server URL")).toBeNull();
    expect(calls.some((c) => c.url === "/api/settings/ai")).toBe(false);
  });

  it("has no axe (WCAG A/AA) violations", async () => {
    const { container } = renderPanel();
    await screen.findByText("Acme Survey");
    expect(await axeViolations(container)).toEqual([]);
  });
});
