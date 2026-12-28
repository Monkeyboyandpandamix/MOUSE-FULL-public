import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toast, app, follow } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  app: { selectedDrone: { id: "d1", connectionString: "tcp:10.0.0.5:5760" } as { id: string; connectionString: string } | null },
  follow: { status: null as null | { running: boolean } },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: app.selectedDrone }) }));
vi.mock("@/lib/followApi", () => ({ useFollowStatus: () => follow.status, followStateLabel: () => "" }));
// The detector is not under test and needs WebGL.
vi.mock("@tensorflow/tfjs", () => ({ ready: vi.fn(), setBackend: vi.fn() }));
vi.mock("@tensorflow-models/coco-ssd", () => ({ load: vi.fn(() => Promise.reject(new Error("no webgl in tests"))) }));
vi.mock("./ARHudOverlay", () => ({ ARHudOverlay: () => null }));

import { VideoFeed } from "./VideoFeed";
import { axeViolations } from "@/test/axe";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

type Settings = Record<string, unknown>;
let stored: Settings = {};
let getStatus = 200;
let gimbalReply: () => Response = () => json({ success: true });
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method || "GET";
  if (url.startsWith("/api/camera-settings") && method === "GET") return getStatus === 200 ? json(stored) : json({ error: "boom" }, getStatus);
  if (url.startsWith("/api/camera-settings") && method === "PATCH") return json({ ...stored, ...JSON.parse(String(init!.body)) });
  if (url === "/api/mavlink/command") return gimbalReply();
  return json({});
});
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const calls = (pattern: RegExp, method = "GET") => fetchMock.mock.calls.filter(([u, i]) => pattern.test(String(u)) && (i?.method || "GET") === method);
const bodyOf = (c: unknown[]) => JSON.parse(String((c[1] as RequestInit).body));
const gimbalCalls = () => calls(/^\/api\/mavlink\/command$/, "POST").map((c) => bodyOf(c));

beforeEach(() => {
  stored = { activeCamera: "gimbal", model: "Siyi A8", resolution: "4K", thermalResolution: "640x512", lens: "4mm", streamUrl: "", streamEnabled: false, gimbalPitch: -45, gimbalYaw: 0 };
  getStatus = 200;
  gimbalReply = () => json({ success: true });
  app.selectedDrone = { id: "d1", connectionString: "tcp:10.0.0.5:5760" };
  follow.status = null;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  localStorage.clear();
  Object.values(toast).forEach((f) => f.mockReset());
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function renderLoaded() {
  const user = userEvent.setup();
  const view = render(<VideoFeed />);
  await waitFor(() => expect(calls(/^\/api\/camera-settings/)).toHaveLength(1));
  return { user, ...view };
}

describe("VideoFeed (camera panel)", () => {
  it("loads the selected drone's camera settings", async () => {
    stored.activeCamera = "thermal";
    await renderLoaded();
    expect(String(calls(/^\/api\/camera-settings/)[0][0])).toBe("/api/camera-settings?droneId=d1");
    expect(await screen.findByText(/THERMAL 640x512/)).toBeInTheDocument();
  });

  it("tilts the gimbal through the server with the drone's link, in 10 degree steps", async () => {
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-gimbal-up"));
    await user.click(screen.getByTestId("button-gimbal-up"));
    await user.click(screen.getByTestId("button-gimbal-left"));
    expect(gimbalCalls()).toEqual([
      { connectionString: "tcp:10.0.0.5:5760", command: "gimbal_control", params: { pitch: -35, yaw: 0 } },
      { connectionString: "tcp:10.0.0.5:5760", command: "gimbal_control", params: { pitch: -25, yaw: 0 } },
      { connectionString: "tcp:10.0.0.5:5760", command: "gimbal_control", params: { pitch: -25, yaw: -15 } },
    ]);
  });

  it("keeps the gimbal within +30/-90 pitch", async () => {
    stored.gimbalPitch = 25;
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-gimbal-up"));
    await user.click(screen.getByTestId("button-gimbal-up"));
    expect(gimbalCalls().map((b) => b.params.pitch)).toEqual([30, 30]);
  });

  it("a refused gimbal command is reported and the panel keeps the old angle", async () => {
    gimbalReply = () => json({ success: false, error: "Drone controlled by Pilot B. Command lease expires in 60s." }, 409);
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-gimbal-down"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Drone controlled by Pilot B/)));
    gimbalReply = () => json({ success: true });
    await user.click(screen.getByTestId("button-gimbal-down"));
    expect(gimbalCalls().map((b) => b.params.pitch)).toEqual([-55, -55]);
  });

  it("without a drone link no gimbal command is sent", async () => {
    app.selectedDrone = { id: "d1", connectionString: "" };
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-gimbal-center"));
    expect(toast.error).toHaveBeenCalledWith("No active drone connection configured");
    expect(gimbalCalls()).toHaveLength(0);
  });

  it("saving an RTSP URL switches to the stream and stores it for the drone", async () => {
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-camera-settings"));
    await user.type(await screen.findByTestId("input-stream-url"), "rtsp://192.0.2.10:8554/live");
    await user.click(screen.getByTestId("button-save-stream"));
    expect(await screen.findByText(/RTSP STREAM/)).toBeInTheDocument();
    await waitFor(() =>
      expect(calls(/^\/api\/camera-settings/, "PATCH").map(bodyOf)).toContainEqual(
        expect.objectContaining({ droneId: "d1", activeCamera: "stream", streamUrl: "rtsp://192.0.2.10:8554/live", streamEnabled: true, model: "Siyi A8" }),
      ),
    );
  });

  it("after a failed settings read, a camera change does not overwrite the stored settings (CAM-SETTINGS-CLOBBER)", async () => {
    getStatus = 500;
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-switch-cam"));
    expect(await screen.findByText(/THERMAL 384x288/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 400)); // past the 250 ms save debounce
    expect(calls(/^\/api\/camera-settings/, "PATCH")).toHaveLength(0);
  });

  it("hides and shows again", async () => {
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-hide-feed"));
    expect(screen.queryByTestId("button-gimbal-up")).toBeNull();
    await user.click(screen.getByTestId("button-show-camera"));
    expect(screen.getByTestId("button-gimbal-up")).toBeInTheDocument();
  });

  it("has no axe (WCAG A/AA) violations", async () => {
    const { container } = await renderLoaded();
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe("VideoFeed laptop camera", () => {
  function fakeStream() {
    const track = { stop: vi.fn() };
    return { track, stream: { getTracks: () => [track] } as unknown as MediaStream };
  }
  let getUserMedia: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    getUserMedia = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  });
  const video = () => document.querySelector("video") as (HTMLVideoElement & { srcObject: unknown }) | null;

  it("releases the camera when the panel unmounts (switching tab)", async () => {
    const { track, stream } = fakeStream();
    getUserMedia.mockResolvedValue(stream);
    const { user, unmount } = await renderLoaded();
    await user.click(screen.getByTestId("button-laptop-cam"));
    await waitFor(() => expect(video()?.srcObject).toBe(stream));
    unmount();
    expect(track.stop).toHaveBeenCalled();
  });

  it("switching to another camera stops the stream; one that arrives after switching is stopped too", async () => {
    const first = fakeStream();
    getUserMedia.mockResolvedValueOnce(first.stream);
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-laptop-cam"));
    await waitFor(() => expect(video()?.srcObject).toBe(first.stream));
    await user.click(screen.getByTestId("button-switch-cam"));
    expect(first.track.stop).toHaveBeenCalled();

    // Permission prompt still open when the operator switches away.
    const late = fakeStream();
    let grant: (s: MediaStream) => void = () => {};
    getUserMedia.mockReturnValueOnce(new Promise<MediaStream>((r) => { grant = r; }));
    await user.click(screen.getByTestId("button-laptop-cam"));
    await user.click(screen.getByTestId("button-switch-cam"));
    grant(late.stream);
    await waitFor(() => expect(late.track.stop).toHaveBeenCalled());
    expect(video()).toBeNull();
  });

  it("the video shows the stream again after Hide / Show", async () => {
    const { stream } = fakeStream();
    getUserMedia.mockResolvedValue(stream);
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-laptop-cam"));
    await waitFor(() => expect(video()?.srcObject).toBe(stream));
    await user.click(screen.getByTestId("button-hide-feed"));
    await user.click(screen.getByTestId("button-show-camera"));
    expect(video()).not.toBeNull();
    expect(video()!.srcObject).toBe(stream);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("choosing the laptop camera is never saved as the drone's shared camera", async () => {
    getUserMedia.mockResolvedValue(fakeStream().stream);
    const { user } = await renderLoaded();
    await user.click(screen.getByTestId("button-laptop-cam"));
    await new Promise((r) => setTimeout(r, 400)); // past the 250 ms save debounce
    for (const body of calls(/^\/api\/camera-settings/, "PATCH").map(bodyOf)) {
      expect(body.activeCamera).not.toBe("webcam");
    }
  });

  it("a stored 'webcam' choice (older versions) does not turn this browser's camera on", async () => {
    stored.activeCamera = "webcam";
    await renderLoaded();
    expect(await screen.findByText(/Siyi A8 \(no video feed\)/)).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("says LIVE only for a real picture: NO FEED while waiting, DEMO over the stock image", async () => {
    getUserMedia.mockResolvedValue(fakeStream().stream);
    const { user } = await renderLoaded();
    const status = () => screen.getByTestId("text-feed-status");
    expect(status()).toHaveTextContent("NO FEED");
    expect(screen.getByText(/no video feed/)).toBeInTheDocument();
    await user.click(screen.getByTestId("button-show-demo"));
    expect(status()).toHaveTextContent("DEMO");
    expect(screen.getByText(/Demo image — not a live feed/)).toBeInTheDocument();
    await user.click(screen.getByTestId("button-laptop-cam"));
    await waitFor(() => expect(status()).toHaveTextContent("LIVE"));
  });
});
