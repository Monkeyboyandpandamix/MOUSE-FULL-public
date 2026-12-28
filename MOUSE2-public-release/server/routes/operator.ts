// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { isSerialDevicePath } from "../mavlinkConnection";
import { isPrivateAddress } from "../netGuard";
import { existsSync, promises as fsp } from "fs";
import os from "os";
import net from "net";
import { operatorPreferenceService } from "../services/index.js";
import {
requireAuth
} from "../routes/middleware";
import type { RouteDeps } from "./deps";

/**
 * What a connection test actually checked, so the Settings panel never reports
 * an unprobed device as "connected":
 *   none         nothing was contacted; only the settings were read
 *   device-node  a serial device file exists on this machine; nothing was sent to it
 *   tcp-connect  a TCP connection to the device was attempted
 */
export type ConnectionProbe = "none" | "device-node" | "tcp-connect";

export const NOT_PROBED_MESSAGE = "Configuration accepted; the device was not probed";

/**
 * /dev entries that can be a flight controller or telemetry radio: USB CDC
 * (ttyACM*, cu.usbmodem*), USB-serial adapters (ttyUSB*, cu.usbserial*,
 * cu.SLAB*) and the Raspberry Pi UART (ttyAMA*, serial0/1).
 */
const SERIAL_DEVICE_NAME = /^(ttyACM[0-9]+|ttyUSB[0-9]+|ttyAMA[0-9]+|serial[01]|cu\.usbmodem[A-Za-z0-9._-]*|cu\.usbserial[A-Za-z0-9._-]*|cu\.SLAB[A-Za-z0-9._-]*)$/;

export interface SerialPortListing {
  success: boolean;
  platform: string;
  ports: Array<{ path: string; name: string }>;
  note?: string;
  error?: string;
}

/**
 * Serial devices present on the machine running this server. It only lists
 * device files; it does not open them, so it cannot say what (if anything) is
 * attached. `readDir` is injectable for tests.
 */
export async function listSerialPorts(
  platform: string = os.platform(),
  readDir: (dir: string) => Promise<string[]> = (dir) => fsp.readdir(dir),
): Promise<SerialPortListing> {
  if (platform === "win32") {
    return {
      success: true,
      platform,
      ports: [],
      note: "Serial ports cannot be listed on Windows yet. Enter the COM port shown in Device Manager (for example COM3).",
    };
  }
  try {
    const names = await readDir("/dev");
    const ports = names
      .filter((name) => SERIAL_DEVICE_NAME.test(name) && isSerialDevicePath(`/dev/${name}`))
      .sort()
      .map((name) => ({ path: `/dev/${name}`, name }));
    return {
      success: true,
      platform,
      ports,
      note: "Serial devices present on the machine running the server. Nothing was opened, so what is attached to them is unknown.",
    };
  } catch (error: any) {
    return { success: false, platform, ports: [], error: `Could not list /dev: ${error?.message || String(error)}` };
  }
}

export function registerOperatorRoutes(app: Express, deps: RouteDeps): void {
  // Serial devices on the server machine, for the Add Drone dialog's Scan button.
  app.get("/api/serial-ports", async (_req, res) => {
    const listing = await listSerialPorts();
    res.status(listing.success ? 200 : 500).json(listing);
  });

  // Connection test API for Settings panel (cross-platform and Pi-aware).
  // `verified` is true only when the device itself answered; `probe` says what
  // was checked. A device that was not contacted is never reported as tested.
  app.post("/api/connections/test", async (req, res) => {
    const device = String(req.body?.device || "");
    const settings = req.body?.settings || {};
    const isRaspberryPi =
      process.env.DEVICE_ROLE === "ONBOARD" || existsSync("/sys/firmware/devicetree/base/model");

    const ok = (probe: ConnectionProbe, verified: boolean, details: Record<string, unknown> = {}) => {
      // Off the onboard computer in production, a result that did not reach the
      // device says nothing about the drone, so it is not reported as a pass.
      if (!verified && !isRaspberryPi && process.env.NODE_ENV === "production") {
        return res.json({
          success: false,
          verified: false,
          probe,
          simulated: true,
          error: "Not tested: this server is not on onboard hardware and the device was not probed",
        });
      }
      return res.json({ success: true, verified, probe, simulated: verified ? false : !isRaspberryPi, ...details });
    };
    const fail = (message: string, probe: ConnectionProbe = "none", details: Record<string, unknown> = {}) =>
      res.status(200).json({ success: false, verified: false, probe, error: message, simulated: !isRaspberryPi, ...details });

    try {
      if (device === "fc") {
        const connectionType = String(settings.connectionType || "usb");
        const port = String(settings.fcPort || "");

        if (connectionType === "usb" || connectionType === "gpio") {
          if (os.platform() === "win32") {
            if (/^COM\d+$/i.test(port)) return ok("none", false, { message: `${NOT_PROBED_MESSAGE} (flight controller port ${port})` });
            return fail(`Invalid Windows serial port: ${port || "unset"}`);
          }

          if (!port) return fail("Flight controller serial port is not set");
          // RI-SEC4: only serial device paths may be probed, so this endpoint
          // cannot be used to test whether arbitrary files exist.
          if (!isSerialDevicePath(port)) return fail("Not a serial device path");
          if (!existsSync(port)) return fail(`Serial port not found: ${port}`, "device-node");
          return ok("device-node", false, {
            message: `Serial device ${port} is present; the flight controller itself was not probed`,
          });
        }

        if (connectionType === "can") {
          const canId = String(settings.canBusId || "1");
          return ok("none", false, { message: `${NOT_PROBED_MESSAGE} (CAN Bus ${canId})` });
        }

        return ok("none", false, { message: `${NOT_PROBED_MESSAGE} (flight controller)` });
      }

      if (device === "gps") {
        const gpsEnabled = settings.gpsEnabled !== false;
        if (!gpsEnabled) return fail("GPS is disabled in settings");
        return ok("none", false, { message: `${NOT_PROBED_MESSAGE} (GPS)` });
      }

      if (device === "lidar") {
        const lidarEnabled = settings.lidarEnabled !== false;
        if (!lidarEnabled) return fail("LiDAR is disabled in settings");
        return ok("none", false, {
          message: `${NOT_PROBED_MESSAGE} (LiDAR at ${String(settings.lidarAddress || "0x62")})`,
        });
      }

      if (device === "camera") {
        const connectionType = String(settings.connectionType || "");
        const ip = String(settings.droneIp || "");
        const port = Number(settings.telemetryPort || 0);

        if (connectionType !== "wifi") {
          return ok("none", false, { message: "Camera link test skipped for non-WiFi mode; the device was not probed" });
        }
        if (!ip || !port) {
          return fail("Drone IP or telemetry port is not configured");
        }
        // RI-SEC4: the drone is on a local link. Refuse public addresses and
        // hostnames, so this endpoint is not a general-purpose port scanner.
        if (!net.isIP(ip) || !isPrivateAddress(ip) || ip === "0.0.0.0") {
          return fail("Drone IP must be a private/local IP address");
        }
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return fail("Telemetry port must be 1..65535");
        }

        const reachable = await new Promise<boolean>((resolve) => {
          const socket = net.createConnection({ host: ip, port, timeout: 1800 });
          const done = (state: boolean) => {
            socket.removeAllListeners();
            socket.destroy();
            resolve(state);
          };
          socket.once("connect", () => done(true));
          socket.once("timeout", () => done(false));
          socket.once("error", () => done(false));
        });

        if (!reachable) {
          return fail(`Could not reach ${ip}:${port}`, "tcp-connect", { host: ip, port });
        }
        return ok("tcp-connect", true, { message: `Connected to ${ip}:${port}`, host: ip, port });
      }

      return fail("Unsupported test device");
    } catch (error: any) {
      return fail("Connection test failed", "none", { details: error?.message || String(error) });
    }
  });

  // Operator preferences (backend-owned selected drone, camera settings)
  app.get("/api/operator/preferences", requireAuth, async (req: any, res) => {
    try {
      const session = req.serverSession;
      if (!session?.userId) return res.status(401).json({ error: "Authentication required" });
      const prefs = operatorPreferenceService.getPreferences(session.userId);
      res.json(prefs ?? { selectedDroneId: null, cameraSettings: null });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch preferences" });
    }
  });

  app.patch("/api/operator/preferences", requireAuth, async (req: any, res) => {
    try {
      const session = req.serverSession;
      if (!session?.userId) return res.status(401).json({ error: "Authentication required" });
      const { selectedDroneId } = req.body ?? {};
      const prefs = operatorPreferenceService.updatePreferences(session.userId, {
        selectedDroneId: selectedDroneId !== undefined ? (selectedDroneId || null) : undefined,
      });
      res.json(prefs);
    } catch (error) {
      res.status(500).json({ error: "Failed to update preferences" });
    }
  });
}
