import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchBackendCommand } from "./commandService";

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("dispatchBackendCommand", () => {
  it("refuses a vehicle command when no connection is known, without calling the server", async () => {
    await expect(dispatchBackendCommand({ commandType: "arm" })).rejects.toThrow(/connection/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the normalised command with the given connection", async () => {
    reply(200, { command: { status: "acked", id: "c1" } });
    const cmd = await dispatchBackendCommand({ commandType: " ABORT ", connectionString: "udpout:192.168.1.5:14550" });
    expect(cmd.id).toBe("c1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/commands/dispatch");
    expect(JSON.parse(init.body)).toMatchObject({ commandType: "abort", connectionString: "udpout:192.168.1.5:14550", payload: {} });
  });

  it("only reports success when the vehicle acknowledged", async () => {
    for (const status of ["failed", "timeout", "queued", ""]) {
      reply(200, { command: { status, error: status === "failed" ? "DENIED" : undefined } });
      await expect(dispatchBackendCommand({ commandType: "land", connectionString: "udpout:192.168.1.5:14550" })).rejects.toThrow();
    }
  });

  it("surfaces the server's refusal", async () => {
    reply(403, { error: "Insufficient permissions" });
    await expect(dispatchBackendCommand({ commandType: "arm", connectionString: "udpout:192.168.1.5:14550" })).rejects.toThrow(
      "Insufficient permissions",
    );
  });

  it("announces an acknowledged command to the rest of the app", async () => {
    const seen: string[] = [];
    const onAck = (e: Event) => seen.push((e as CustomEvent).detail.commandType);
    window.addEventListener("command-acked", onAck);
    reply(200, { command: { status: "acked" } });
    await dispatchBackendCommand({ commandType: "rtl", connectionString: "udpout:192.168.1.5:14550" });
    window.removeEventListener("command-acked", onAck);
    expect(seen).toEqual(["rtl"]);
  });
});
