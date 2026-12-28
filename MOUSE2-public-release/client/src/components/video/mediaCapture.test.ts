import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), warning: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));

import { reportCaptureOutcome, uploadCapture } from "./mediaCapture";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let uploadReply: () => Response | Promise<Response>;
let mediaReply: () => Response;
const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  const url = String(input);
  if (url === "/api/drive/upload") return uploadReply();
  return mediaReply();
});
const callsTo = (url: string | RegExp, method: string) =>
  fetchMock.mock.calls.filter(([u, i]) => (typeof url === "string" ? String(u) === url : url.test(String(u))) && i?.method === method);
const capture = { filename: "recording_1.webm", mimeType: "video/webm", base64Data: "AAAA", fileSize: 3, details: { type: "video", duration: 42 } };

beforeEach(() => {
  fetchMock.mockClear();
  toast.success.mockReset();
  toast.warning.mockReset();
  mediaReply = () => json({ id: "m1" });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("uploadCapture", () => {
  it("a refused upload (413: over the server's body limit) creates no library entry", async () => {
    uploadReply = () => json({ error: "request entity too large" }, 413);
    expect(await uploadCapture(capture)).toEqual({ kind: "not-uploaded", reason: "the file is larger than the server accepts" });
    expect(callsTo("/api/media", "POST")).toHaveLength(0);
  });

  it("an unreachable server is not reported as queued", async () => {
    uploadReply = () => Promise.reject(new TypeError("Failed to fetch"));
    expect((await uploadCapture(capture)).kind).toBe("not-uploaded");
    expect(callsTo("/api/media", "POST")).toHaveLength(0);
  });

  it("when the server already queued the file, its entry gets the details instead of a duplicate", async () => {
    uploadReply = () => json({ success: true, pending: true, mediaAssetId: "asset-7", storagePath: "/data/media/x.webm" });
    expect(await uploadCapture(capture)).toEqual({ kind: "queued" });
    expect(callsTo("/api/media", "POST")).toHaveLength(0);
    const [patch] = callsTo("/api/media/asset-7", "PATCH");
    expect(JSON.parse(String(patch[1]!.body))).toEqual({ type: "video", duration: 42 });
  });

  it("an uploaded file is recorded with its storage path and details", async () => {
    uploadReply = () => json({ success: true, pending: false, storagePath: "gs://bucket/x.webm", webViewLink: "https://example.test/x" });
    expect(await uploadCapture(capture)).toEqual({ kind: "stored", driveLink: "https://example.test/x", driveFileId: undefined });
    const [post] = callsTo("/api/media", "POST");
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({ type: "video", duration: 42, storagePath: "gs://bucket/x.webm", syncStatus: "synced" });
  });

  it("a refused library entry (401/403) is not reported as saved", async () => {
    uploadReply = () => json({ success: true, storagePath: "gs://bucket/x.webm" });
    mediaReply = () => json({ error: "Insufficient permissions" }, 403);
    expect(await uploadCapture(capture)).toEqual({ kind: "not-recorded", reason: "HTTP 403" });
  });
});

describe("reportCaptureOutcome", () => {
  it("says where the file is, and opens links without giving the new tab access to this one", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    reportCaptureOutcome("Recording", { kind: "not-uploaded", reason: "the file is larger than the server accepts" });
    expect(toast.warning).toHaveBeenCalledWith("Recording saved to this computer only: the file is larger than the server accepts");
    reportCaptureOutcome("Snapshot", { kind: "stored", driveLink: "https://example.test/x", driveFileId: "f1" });
    const [message, options] = toast.success.mock.calls[0] as [string, { action: { onClick: () => void } }];
    expect(message).toBe("Snapshot saved to the media library and Google Drive");
    options.action.onClick();
    expect(open).toHaveBeenCalledWith("https://example.test/x", "_blank", "noopener,noreferrer");
  });
});
