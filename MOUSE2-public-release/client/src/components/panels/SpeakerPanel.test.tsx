import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toast } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => p === "broadcast_audio", isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: { id: "d1" } }) }));

import { SpeakerPanel } from "./SpeakerPanel";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

const IDLE_STATE = {
  deviceType: "gpio",
  volume: 80,
  live: { active: false, startedAt: null },
  droneMic: { enabled: false, listening: false, volume: 70 },
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  const url = String(input);
  if (url === "/api/audio/status") return json({ success: true, state: IDLE_STATE });
  if (url === "/api/audio/output/devices") return json({ success: true, devices: [] });
  if (url === "/api/audio/live/start") return json({ success: true, live: { active: true, source: "operator-mic", startedAt: "t" } });
  return json({ success: true });
});
const calls = (url: string) => fetchMock.mock.calls.filter(([u]) => String(u) === url);
const getUserMedia = vi.fn();

function fakeStream() {
  const track = { stop: vi.fn() };
  return { stream: { getTracks: () => [track] } as unknown as MediaStream, track };
}

async function renderPanel() {
  const user = userEvent.setup();
  const view = render(<SpeakerPanel isControllerMode micRoutedToDrone={false} />);
  // Let the mount-time status and device reads settle first.
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Found 0 audio devices"));
  return { user, view };
}

beforeEach(() => {
  fetchMock.mockClear();
  getUserMedia.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => [],
    onvoiceschanged: null,
    cancel: vi.fn(),
    resume: vi.fn(),
    speak: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  Object.defineProperty(window.navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  [toast, toast.success, toast.error, toast.info, toast.warning].forEach((f) => f.mockReset());
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SpeakerPanel teardown", () => {
  it("leaving the panel mid-broadcast stops the server's live session and leaves the talk session", async () => {
    const { stream, track } = fakeStream();
    getUserMedia.mockResolvedValue(stream);
    const { user, view } = await renderPanel();

    await user.click(screen.getByRole("button", { name: "Start recording" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Live broadcast started - speak into microphone"));
    expect(calls("/api/audio/live/start")).toHaveLength(1);
    expect(calls("/api/audio/session/join")).toHaveLength(1);

    view.unmount();

    const stop = calls("/api/audio/live/stop");
    expect(stop).toHaveLength(1);
    expect(stop[0][1]).toMatchObject({ method: "POST", keepalive: true });
    const leave = calls("/api/audio/session/leave");
    expect(leave).toHaveLength(1);
    expect(leave[0][1]).toMatchObject({ method: "POST", keepalive: true });
    expect(JSON.parse(String(leave[0][1]?.body))).toEqual({ droneId: "d1" });
    expect(track.stop).toHaveBeenCalled();
  });

  it("leaving the panel without broadcasting does not stop anyone's live session", async () => {
    const { view } = await renderPanel();
    view.unmount();
    expect(calls("/api/audio/live/stop")).toHaveLength(0);
    expect(calls("/api/audio/session/leave")).toHaveLength(0);
  });

  it("a start still waiting on the microphone prompt does not go live after the panel is gone", async () => {
    const { stream, track } = fakeStream();
    let grant: (s: MediaStream) => void = () => {};
    getUserMedia.mockImplementation(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
    const { user, view } = await renderPanel();

    await user.click(screen.getByRole("button", { name: "Start recording" }));
    view.unmount();
    grant(stream);

    await waitFor(() => expect(track.stop).toHaveBeenCalled());
    expect(calls("/api/audio/live/start")).toHaveLength(0);
    expect(calls("/api/audio/session/join")).toHaveLength(0);
  });

  it("the Stop button still stops and leaves through the normal path", async () => {
    const { stream } = fakeStream();
    getUserMedia.mockResolvedValue(stream);
    const { user, view } = await renderPanel();

    await user.click(screen.getByRole("button", { name: "Start recording" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Live broadcast started - speak into microphone"));
    await user.click(await screen.findByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(calls("/api/audio/session/leave")).toHaveLength(1));
    expect(calls("/api/audio/live/stop")).toHaveLength(1);

    // Already stopped: unmounting sends nothing more.
    view.unmount();
    expect(calls("/api/audio/live/stop")).toHaveLength(1);
    expect(calls("/api/audio/session/leave")).toHaveLength(1);
  });
});
