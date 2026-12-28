import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));

import { MappingPanel, PriorMappingCaptures } from "./MappingPanel";
import { axeViolations } from "@/test/axe";

const status = (o: Record<string, unknown> = {}) => ({
  active: true,
  framesCaptured: 4,
  coveragePercent: 12,
  confidence: 30,
  distanceEstimate: 0,
  lastFrameAt: null,
  lastModelPath: null,
  lastModelGeneratedAt: null,
  ...o,
});

let current = status();
let reconstruct: () => Response = () => json({ success: true });
let media: unknown = [];
let modelReply: () => Response = () => json({ points: [] });
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method || "GET";
  if (url === "/api/mapping/3d/status") return json({ success: true, status: current });
  if (url === "/api/mapping/3d/reconstruct" && method === "POST") return reconstruct();
  if (url === "/api/mapping/3d/reset" && method === "POST") {
    current = status({ framesCaptured: 0, coveragePercent: 0, confidence: 0 });
    return json({ success: true });
  }
  if (url === "/api/media") return json(media);
  if (url === "/api/mapping/3d/model/latest") return modelReply();
  return json({ error: "unexpected" }, 500);
});
function json(body: unknown, statusCode = 200) {
  return new Response(JSON.stringify(body), { status: statusCode, headers: { "content-type": "application/json" } });
}
const calls = (url: string, method = "GET") => fetchMock.mock.calls.filter(([u, i]) => String(u) === url && (i?.method || "GET") === method);

beforeEach(() => {
  current = status();
  reconstruct = () => json({ success: true });
  media = [];
  modelReply = () => json({ points: [] });
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  Object.values(toast).forEach((f) => f.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("MappingPanel", () => {
  it("shows the server's capture status and refuses to reconstruct from too few frames", async () => {
    render(<MappingPanel />);
    await waitFor(() => expect(screen.getByTestId("mapping-frames")).toHaveTextContent("4"));
    expect(screen.getByTestId("mapping-coverage")).toHaveTextContent("12%");
    expect(screen.getByTestId("mapping-confidence")).toHaveTextContent("30%");
    expect(screen.getByRole("button", { name: "Generate 3D Map" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Download Model (JSON)" })).toBeNull();
  });

  it("generates a model once enough frames are captured and offers it", async () => {
    current = status({ framesCaptured: 12, coveragePercent: 80 });
    reconstruct = () => {
      current = status({ framesCaptured: 12, coveragePercent: 80, lastModelPath: "/data/mapping/model.ply" });
      return json({ success: true });
    };
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const createObjectURL = vi.fn(() => "blob:model");
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }); // jsdom has neither
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const user = userEvent.setup();
    render(<MappingPanel />);
    const gen = screen.getByRole("button", { name: "Generate 3D Map" });
    await waitFor(() => expect(gen).toBeEnabled());
    await user.click(gen);
    expect(calls("/api/mapping/3d/reconstruct", "POST")).toHaveLength(1);
    const ready = await screen.findByRole("button", { name: "Download Model (JSON)" });
    expect(toast.success).toHaveBeenCalled();
    await user.click(ready);
    // Fetched (so the session token goes with it) and saved as a file; no bare window.
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(calls("/api/mapping/3d/model/latest")).toHaveLength(1);
    expect(createObjectURL).toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("a refused model download says why", async () => {
    current = status({ framesCaptured: 12, lastModelPath: "/x.json" });
    modelReply = () => json({ success: false, error: "Latest model file is unavailable" }, 404);
    const user = userEvent.setup();
    render(<MappingPanel />);
    await user.click(await screen.findByRole("button", { name: "Download Model (JSON)" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Latest model file is unavailable"));
  });

  it("says the numbers come from detection frames, not photos", async () => {
    render(<MappingPanel />);
    expect(screen.getByText("3D Mapping (experimental)")).toBeInTheDocument();
    expect(screen.getByTestId("mapping-source-note")).toHaveTextContent("no photos");
    expect(screen.queryByText(/Production mapping pipeline/)).toBeNull();
  });

  it("shows why a reconstruction failed and lets the user try again", async () => {
    current = status({ framesCaptured: 12 });
    reconstruct = () => json({ success: false, error: "Not enough overlap between frames" }, 422);
    const user = userEvent.setup();
    render(<MappingPanel />);
    const gen = screen.getByRole("button", { name: "Generate 3D Map" });
    await waitFor(() => expect(gen).toBeEnabled());
    await user.click(gen);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Not enough overlap between frames"));
    expect(gen).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Model Ready" })).toBeNull();
  });

  it("Reset clears the capture on the server and shows the new status", async () => {
    current = status({ framesCaptured: 15, coveragePercent: 60 });
    const user = userEvent.setup();
    render(<MappingPanel />);
    await waitFor(() => expect(screen.getByTestId("mapping-frames")).toHaveTextContent("15"));
    await user.click(screen.getByRole("button", { name: "Reset Capture" }));
    expect(calls("/api/mapping/3d/reset", "POST")).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId("mapping-frames")).toHaveTextContent("0"));
    expect(screen.getByRole("button", { name: "Generate 3D Map" })).toBeDisabled();
  });

  it("polls the status every 2.5 s while shown and stops when closed", async () => {
    vi.useFakeTimers();
    const { unmount } = render(<MappingPanel />);
    await act(async () => {});
    expect(calls("/api/mapping/3d/status")).toHaveLength(1);
    current = status({ framesCaptured: 9 });
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(calls("/api/mapping/3d/status")).toHaveLength(2);
    expect(screen.getByTestId("mapping-frames")).toHaveTextContent("9");
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(calls("/api/mapping/3d/status")).toHaveLength(2);
  });

  it("has no axe (WCAG A/AA) violations with a model ready", async () => {
    current = status({ framesCaptured: 20, lastModelPath: "/x.ply" });
    const { container } = render(<MappingPanel />);
    await screen.findByRole("button", { name: "Download Model (JSON)" });
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe("PriorMappingCaptures", () => {
  it("shows only photos, at most 24, with their images", async () => {
    media = [
      { id: "v1", type: "video", filename: "clip.mp4", mimeType: "video/mp4" },
      { id: "p1", type: "photo", filename: "a.jpg", storagePath: "media/a.jpg" },
      { id: "p2", type: "binary", filename: "b.png", mimeType: "image/png", storagePath: "https://cdn.example.test/b.png" },
      { id: "p3", type: "photo", filename: "c.jpg", storagePath: null },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `x${i}`, type: "photo", filename: `x${i}.jpg` })),
    ];
    render(<PriorMappingCaptures />);
    expect(await screen.findByText("Prior Captures (24)")).toBeInTheDocument();
    expect(screen.queryByTestId("mapping-capture-v1")).toBeNull();
    expect(screen.getByRole("img", { name: "a.jpg" })).toHaveAttribute("src", "/media/a.jpg");
    expect(screen.getByRole("img", { name: "b.png" })).toHaveAttribute("src", "https://cdn.example.test/b.png");
    expect(screen.getByTestId("mapping-capture-p3")).toHaveTextContent("c.jpg");
  });

  it("shows the empty state when the media list cannot be read", async () => {
    media = { error: "Insufficient permissions" };
    const { container } = render(<PriorMappingCaptures />);
    expect(await screen.findByText(/No captures yet/)).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });
});
