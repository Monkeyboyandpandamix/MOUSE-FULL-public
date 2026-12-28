import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toast, perms, app } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  perms: { list: ["automation_scripts"] as string[] },
  app: { selectedDrone: { id: "d1", connectionString: "tcp:10.0.0.5:5760" } as { id: string; connectionString: string } | null },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p) }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: app.selectedDrone }) }));

import { AutomationPanel } from "./AutomationPanel";
import { axeViolations } from "@/test/axe";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

type Recipe = { id: string; name: string; description?: string; trigger: string; code: string; enabled: boolean; lastRun?: string | null };
const recipe = (o: Partial<Recipe> = {}): Recipe => ({ id: "r1", name: "Return home", description: "RTL", trigger: "manual", code: "rtl", enabled: false, lastRun: null, ...o });

let recipes: Recipe[] = [];
/** Per-request overrides: return a Response to answer that request differently. */
let override: (url: string, init?: RequestInit) => Response | undefined = () => undefined;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const o = override(url, init);
  if (o) return o;
  const method = init?.method || "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (url === "/api/automation/scripts" && method === "GET") return json({ success: true, scripts: recipes });
  if (url === "/api/automation/scripts" && method === "POST") return json({ success: true, script: { id: "new1", ...body } });
  if (url === "/api/automation/scripts/execute") return json({ success: true, run: { id: "run1", commandId: "c1" } });
  const m = /^\/api\/automation\/scripts\/([^/]+)$/.exec(url);
  if (m && method === "PATCH") {
    const cur = recipes.find((r) => r.id === m[1]) ?? recipe({ id: m[1] });
    return json({ success: true, script: { ...cur, ...body } });
  }
  if (m && method === "DELETE") return json({ success: true });
  return json({ error: "unexpected" }, 500);
});
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const callsTo = (pattern: RegExp, method?: string) =>
  fetchMock.mock.calls.filter(([u, i]) => pattern.test(String(u)) && (!method || (i?.method || "GET") === method));
const bodyOf = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body));

beforeEach(() => {
  recipes = [recipe()];
  override = () => undefined;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  perms.list = ["automation_scripts"];
  app.selectedDrone = { id: "d1", connectionString: "tcp:10.0.0.5:5760" };
  Object.values(toast).forEach((f) => f.mockReset());
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function renderLoaded() {
  const user = userEvent.setup();
  const view = render(<AutomationPanel />);
  await screen.findByTestId(`card-script-${recipes[0]?.id ?? "none"}`).catch(() => undefined);
  return { user, ...view };
}

describe("AutomationPanel", () => {
  it("shows Access Restricted and loads nothing without automation_scripts", () => {
    perms.list = [];
    render(<AutomationPanel />);
    expect(screen.getByText("Access Restricted")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("button-new-script")).toBeNull();
  });

  it("lists the server's recipes", async () => {
    recipes = [recipe(), recipe({ id: "r2", name: "Low battery land", trigger: "battery_low", code: "land", enabled: true })];
    await renderLoaded();
    expect(screen.getByTestId("card-script-r1")).toHaveTextContent("Return home");
    expect(screen.getByTestId("card-script-r2")).toHaveTextContent("battery low");
    expect(screen.getByRole("switch", { name: "Enable Low battery land" })).toBeChecked();
  });

  it("Run sends the recipe and the selected drone's link to the server, then shows the run", async () => {
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("card-script-r1"));
    expect(screen.getByText("Never run")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Run Now" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"Return home" completed'));
    const [call] = callsTo(/\/execute$/, "POST");
    expect(bodyOf(call)).toMatchObject({ scriptId: "r1", code: "rtl", trigger: "manual", reason: "Manual run", connectionString: "tcp:10.0.0.5:5760" });
    expect(await screen.findByText(/^Last run:/)).toBeInTheDocument();
  });

  it("does not send a recipe the backend cannot execute", async () => {
    recipes = [recipe({ code: "camera.capture()", trigger: "manual" })];
    const { user } = await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Run Return home" }));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/cannot run yet/));
    expect(callsTo(/\/execute$/)).toHaveLength(0);
  });

  it("reports the server's refusal (e.g. another user's command lease) and records no run", async () => {
    override = (url) => (url.endsWith("/execute") ? json({ success: false, error: "Drone controlled by Pilot B. Command lease expires in 90s." }, 409) : undefined);
    const { user } = await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Run Return home" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Drone controlled by Pilot B/)));
    expect(toast.success).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("card-script-r1"));
    expect(screen.getByText("Never run")).toBeInTheDocument();
  });

  it("toggling a recipe saves it, and a failed save puts the switch back", async () => {
    const { user } = await renderLoaded();
    const sw = screen.getByRole("switch", { name: "Enable Return home" });
    await user.click(sw);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Script enabled"));
    const [patch] = callsTo(/\/scripts\/r1$/, "PATCH");
    expect(bodyOf(patch)).toEqual({ enabled: true });
    expect(sw).toBeChecked();

    override = (url, init) => (init?.method === "PATCH" ? json({ error: "Insufficient permissions" }, 403) : undefined);
    await user.click(sw);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Insufficient permissions"));
    await waitFor(() => expect(sw).toBeChecked());
  });

  it("deletes only on the second click", async () => {
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-delete-script-r1"));
    expect(callsTo(/\/scripts\/r1$/, "DELETE")).toHaveLength(0);
    expect(screen.getByTestId("button-delete-script-r1")).toHaveAttribute("title", "Click again to confirm delete");
    await user.click(screen.getByTestId("button-delete-script-r1"));
    await waitFor(() => expect(screen.queryByTestId("card-script-r1")).toBeNull());
    expect(callsTo(/\/scripts\/r1$/, "DELETE")).toHaveLength(1);
  });

  it("New creates a disabled manual recipe on the server and opens it for editing", async () => {
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-new-script"));
    expect(await screen.findByTestId("input-script-name")).toHaveValue("New Recipe");
    const [post] = callsTo(/\/api\/automation\/scripts$/, "POST");
    expect(bodyOf(post)).toMatchObject({ trigger: "manual", enabled: false });
  });

  it("saving refuses unsupported code and sends supported edits", async () => {
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("card-script-r1"));
    await user.click(screen.getByTestId("button-edit-script"));
    const code = screen.getByTestId("textarea-script-code");
    await user.clear(code);
    await user.type(code, "fetch('http://evil')");
    await user.click(screen.getByTestId("button-save-script"));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/backend-supported actions/));
    expect(callsTo(/\/scripts\/r1$/, "PATCH")).toHaveLength(0);

    await user.clear(code);
    await user.type(code, "takeoff(15)");
    const name = screen.getByTestId("input-script-name");
    await user.clear(name);
    await user.type(name, "Hop");
    await user.click(screen.getByTestId("button-save-script"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Script saved"));
    const [patch] = callsTo(/\/scripts\/r1$/, "PATCH");
    expect(bodyOf(patch)).toMatchObject({ name: "Hop", code: "takeoff(15)", trigger: "manual" });
    expect(screen.getByRole("heading", { name: "Hop" })).toBeInTheDocument();
  });

  it("runs only enabled recipes for a low-battery event, at most once per 15 s", async () => {
    recipes = [
      recipe({ id: "on", name: "Low batt RTL", trigger: "battery_low", code: "rtl", enabled: true }),
      recipe({ id: "off", name: "Disabled", trigger: "battery_low", code: "land", enabled: false }),
      recipe({ id: "gps", name: "GPS lost", trigger: "gps_lost", code: "land", enabled: true }),
    ];
    await renderLoaded();
    const telemetry = (detail: unknown) => act(() => { window.dispatchEvent(new CustomEvent("telemetry-update", { detail })); });
    await telemetry({ batteryPercent: 55 });
    expect(callsTo(/\/execute$/)).toHaveLength(0);
    await telemetry({ batteryPercent: 18 });
    await telemetry({ batteryPercent: 17 });
    await waitFor(() => expect(callsTo(/\/execute$/)).toHaveLength(1));
    const run = bodyOf(callsTo(/\/execute$/)[0]);
    expect(run).toMatchObject({ scriptId: "on", trigger: "battery_low", connectionString: "tcp:10.0.0.5:5760" });
    expect(run.reason).toMatch(/Battery low \(18%\)/);
  });

  it("has no axe (WCAG A/AA) violations with a recipe open", async () => {
    const { user, container } = await renderLoaded();
    await user.click(within(screen.getByTestId("card-script-r1")).getByRole("button", { name: "Return home" }));
    expect(await axeViolations(container)).toEqual([]);
  });
});
