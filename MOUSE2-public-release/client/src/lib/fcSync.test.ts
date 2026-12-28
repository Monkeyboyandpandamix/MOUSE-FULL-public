import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));

import { downloadFenceFromFc, downloadMissionFromFc, uploadFenceToFc, uploadMissionToFc } from "./fcSync";

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) => fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });
const CONN = "tcp:127.0.0.1:5760";
const SQUARE = [{ lat: 1, lng: 1 }, { lat: 1, lng: 2 }, { lat: 2, lng: 2 }];

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  for (const f of Object.values(toast)) f.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe("fcSync: nothing is sent without a flight-controller connection", () => {
  it.each([
    ["uploadFenceToFc", () => uploadFenceToFc({ connectionString: "", zones: [{ points: SQUARE }] })],
    ["downloadFenceFromFc", () => downloadFenceFromFc({ connectionString: "" })],
    ["uploadMissionToFc", () => uploadMissionToFc({ connectionString: "", waypoints: [{}] })],
    ["downloadMissionFromFc", () => downloadMissionFromFc({ connectionString: "" })],
  ])("%s", async (_name, run) => {
    expect(await run()).toEqual({ success: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/No flight controller connection/));
  });
});

describe("fcSync: fence", () => {
  it("uploads zones and reports the verified point count", async () => {
    reply(200, { success: true, uploadedPoints: 4 });
    const zones = [{ id: "z1", points: SQUARE }];
    const r = await uploadFenceToFc({ connectionString: CONN, zones });
    expect(r).toMatchObject({ success: true, uploadedPoints: 4 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/mavlink/fence/upload");
    expect(JSON.parse(init.body)).toEqual({ connectionString: CONN, zones });
    expect(toast.success).toHaveBeenCalledWith('Uploaded "zone" as the FC fence (4 points)');
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("sends the chosen zone and says which zones stay server-enforced only (FENCE-KIND)", async () => {
    reply(200, { success: true, uploadedPoints: 3, zoneName: "Field", notUploaded: [{ id: "nf", kind: "exclusion" }] });
    await uploadFenceToFc({ connectionString: CONN, zones: [{ id: "f", points: SQUARE }, { id: "nf", kind: "exclusion", points: SQUARE }], zoneId: "f", droneId: "d1" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ zoneId: "f", droneId: "d1" });
    expect(toast.success).toHaveBeenCalledWith('Uploaded "Field" as the FC fence (3 points)');
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/1 other zone\(s\) stay server-enforced/), expect.anything());
  });

  it("an upload the server or vehicle refused is a failure, with its reason", async () => {
    reply(409, { success: false, error: "Vehicle is armed; disarm before uploading a fence" });
    expect(await uploadFenceToFc({ connectionString: CONN, zones: [] })).toEqual({ success: false });
    expect(toast.error).toHaveBeenCalledWith("Vehicle is armed; disarm before uploading a fence");
    reply(200, { success: false });
    expect(await uploadFenceToFc({ connectionString: CONN, zones: [] })).toEqual({ success: false });
    expect(toast.error).toHaveBeenLastCalledWith("Upload failed");
  });

  it("download returns the polygon and its settings, URL-encoding the connection", async () => {
    reply(200, { success: true, points: SQUARE, action: 1, minAltitude: 5, maxAltitude: 100 });
    const r = await downloadFenceFromFc({ connectionString: "serial:/dev/ttyACM0:115200" });
    expect(r).toEqual({ success: true, points: SQUARE, action: 1, minAltitude: 5, maxAltitude: 100 });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/mavlink/fence/download?connectionString=serial%3A%2Fdev%2FttyACM0%3A115200");
  });

  it("download refuses fewer than 3 points and reports server errors", async () => {
    reply(200, { success: true, points: SQUARE.slice(0, 2) });
    expect(await downloadFenceFromFc({ connectionString: CONN })).toEqual({ success: false });
    expect(toast.error).toHaveBeenCalledWith("No valid polygon fence found on FC");
    reply(200, { success: true, points: "garbage" });
    expect(await downloadFenceFromFc({ connectionString: CONN })).toEqual({ success: false });
    reply(502, { success: false, error: "No heartbeat received" });
    expect(await downloadFenceFromFc({ connectionString: CONN })).toEqual({ success: false });
    expect(toast.error).toHaveBeenLastCalledWith("No heartbeat received");
  });
});

describe("fcSync: mission", () => {
  it("upload and download succeed only when the server says success", async () => {
    const waypoints = [{ lat: 1, lng: 1, altitude: 20 }];
    reply(200, { success: true, uploadedItems: 2 });
    expect(await uploadMissionToFc({ connectionString: CONN, waypoints })).toMatchObject({ success: true, uploadedItems: 2 });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ connectionString: CONN, waypoints });
    expect(toast.success).toHaveBeenLastCalledWith("Uploaded 1 waypoints to FC");

    reply(200, { success: true, waypoints, home: null });
    expect(await downloadMissionFromFc({ connectionString: CONN })).toMatchObject({ success: true, waypoints });
    expect(toast.success).toHaveBeenLastCalledWith("Downloaded 1 waypoints from FC");

    reply(500, { success: false, error: "Vehicle rejected mission: NO_SPACE" });
    expect(await uploadMissionToFc({ connectionString: CONN, waypoints })).toEqual({ success: false });
    expect(toast.error).toHaveBeenLastCalledWith("Vehicle rejected mission: NO_SPACE");

    // A partial download (missing items) is a failure, never a mission.
    reply(502, { success: false, error: "Missing mission items [2] of 4", missing: [2] });
    expect(await downloadMissionFromFc({ connectionString: CONN })).toEqual({ success: false });

    fetchMock.mockRejectedValueOnce(new Error("network down"));
    expect(await downloadMissionFromFc({ connectionString: CONN })).toEqual({ success: false });
    expect(toast.error).toHaveBeenLastCalledWith("network down");
  });
});
