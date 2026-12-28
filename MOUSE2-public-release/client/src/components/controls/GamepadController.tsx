import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { usePermissions } from "@/hooks/usePermissions";
import { useTelemetry } from "@/contexts/TelemetryContext";
import { useAppState } from "@/contexts/AppStateContext";
import { dispatchBackendCommand } from "@/lib/commandService";
import {
  DEFAULT_GAMEPAD_MAPPING,
  GAMEPAD_MAPPING_STORAGE_KEY,
  normalizeMapping,
  type GamepadActionId,
  type GamepadMapping,
} from "@shared/gamepadMapping";

/**
 * Gamepad / joystick input for the whole app.
 *
 * Mounted once in pages/home.tsx beside the other always-on controllers, so the
 * pad (emergency stop included) works on every tab. It used to live in
 * ControlDeck, which only renders on the Map tab, so every pad button went dead
 * on the other tabs. ControlDeck now only shows the pad status badge, driven by
 * the GAMEPAD_ACTIVITY_EVENT sent from here.
 *
 * COV7-PAD: every command is gated on the permission the server checks (arm,
 * disarm and abort: arm_disarm; everything else: flight_control), so a
 * view-only user's pad sends nothing instead of relying on server refusals.
 * Every outcome is reported in a toast: a refused command is never silent.
 */

/** Window event sent on each poll that sees stick or button input. */
export const GAMEPAD_ACTIVITY_EVENT = "gamepad-activity";

const POLL_MS = 140;
/** Payload-bridge commands that do not need a vehicle link. */
const NO_LINK_COMMANDS = ["gripper_open", "gripper_close"];

export interface GamepadInputConfig {
  gamepadDevice: string;
  joystickDeadzone: string;
}

export const DEFAULT_GAMEPAD_INPUT_CONFIG: GamepadInputConfig = { gamepadDevice: "none", joystickDeadzone: "5" };

/** Input settings saved by SettingsPanel, or null when there are none or they do not parse. */
export function readGamepadInputConfig(): GamepadInputConfig | null {
  const raw = localStorage.getItem("mouse_input_settings");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return {
      gamepadDevice: String(parsed?.gamepadDevice || "none"),
      joystickDeadzone: String(parsed?.joystickDeadzone || "5"),
    };
  } catch {
    return null;
  }
}

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

function sendCommand(commandType: string, payload: Record<string, unknown> = {}) {
  return dispatchBackendCommand({
    commandType,
    payload,
    requireConnection: !NO_LINK_COMMANDS.includes(commandType),
  });
}

/** Send a command and report the outcome either way. */
function runCommand(
  commandType: string,
  payload: Record<string, unknown>,
  okMessage: string,
  failLabel: string,
  level: "success" | "info" = "success",
) {
  void sendCommand(commandType, payload).then(
    () => toast[level](okMessage),
    (e) => toast.error(`${failLabel}: ${errorText(e, "not acknowledged")}`),
  );
}

export function GamepadController() {
  const { hasPermission } = usePermissions();
  const { selectedDrone } = useAppState();
  const telemetry = useTelemetry();

  // The poll loop lives as long as the input settings. Everything else it
  // reads through refs, so a telemetry update or permission refresh does not
  // tear the loop down and drop a press that lands in the gap.
  const permsRef = useRef({ canArmDisarm: false, canFlightControl: false });
  permsRef.current = {
    canArmDisarm: hasPermission("arm_disarm"),
    canFlightControl: hasPermission("flight_control"),
  };
  const droneRef = useRef(selectedDrone);
  droneRef.current = selectedDrone;
  const armedRef = useRef(false);
  const mappingRef = useRef<GamepadMapping>(DEFAULT_GAMEPAD_MAPPING);
  // Gripper state the toggle flips: set after an ack, from the pad or from any
  // other control (ControlDeck's GRAB/RELEASE, the payload panel).
  const gripperOpenRef = useRef(false);
  const gripperBusyRef = useRef(false);
  // Per-action cooldown (ms epoch when next press is allowed). A global busy
  // gate would cause a critical button (e.g. emergency stop) to be silently
  // dropped if it was pressed during another action's cooldown, which is
  // unsafe. Each action has its own cooldown, and emergency_stop bypasses
  // all cooldowns.
  const actionCooldownRef = useRef<Record<string, number>>({});
  const buttonLatchRef = useRef<Record<string, boolean>>({});
  const lastManualControlErrorRef = useRef(0);
  const warnedOneShotLinkRef = useRef(false);
  const [inputConfig, setInputConfig] = useState<GamepadInputConfig>(
    () => readGamepadInputConfig() ?? DEFAULT_GAMEPAD_INPUT_CONFIG,
  );

  useEffect(() => {
    if (typeof telemetry?.armed === "boolean") armedRef.current = telemetry.armed;
  }, [telemetry?.armed]);

  useEffect(() => {
    const onArmState = (e: Event) => {
      const armed = (e as CustomEvent<{ armed?: boolean }>).detail?.armed;
      if (typeof armed === "boolean") armedRef.current = armed;
    };
    const onCommandAck = (e: Event) => {
      const type = (e as CustomEvent<{ commandType?: string }>).detail?.commandType;
      if (type === "gripper_open") gripperOpenRef.current = true;
      else if (type === "gripper_close") gripperOpenRef.current = false;
    };
    window.addEventListener("arm-state-changed", onArmState);
    window.addEventListener("command-acked", onCommandAck);
    return () => {
      window.removeEventListener("arm-state-changed", onArmState);
      window.removeEventListener("command-acked", onCommandAck);
    };
  }, []);

  useEffect(() => {
    const load = () => {
      const next = readGamepadInputConfig();
      if (next) setInputConfig(next);
    };
    window.addEventListener("input-settings-changed", load);
    return () => window.removeEventListener("input-settings-changed", load);
  }, []);

  // Custom mapping from localStorage (synced via the centralConfig bridge).
  // Critical actions always have a default fallback.
  useEffect(() => {
    const load = () => {
      try {
        const raw = localStorage.getItem(GAMEPAD_MAPPING_STORAGE_KEY);
        mappingRef.current = normalizeMapping(raw ? JSON.parse(raw) : null);
      } catch {
        mappingRef.current = DEFAULT_GAMEPAD_MAPPING;
      }
    };
    load();
    window.addEventListener("gamepad-mapping-changed", load);
    return () => window.removeEventListener("gamepad-mapping-changed", load);
  }, []);

  useEffect(() => {
    if (inputConfig.gamepadDevice === "none") return;
    const deadzone = Math.max(0, Math.min(0.25, Number(inputConfig.joystickDeadzone || "5") / 100));
    const applyDeadzone = (v: number) => (Math.abs(v) < deadzone ? 0 : v);

    const fireEdge = (
      actionId: string,
      pressed: boolean,
      handler: () => void,
      opts: { bypassCooldown?: boolean; cooldownMs?: number } = {},
    ) => {
      const wasPressed = buttonLatchRef.current[actionId] === true;
      // Always update the latch so press/release cycles stay in sync, even
      // when a press is rejected by the cooldown. Otherwise the operator
      // would have to release+repress before the action could fire again.
      const cooldownMs = opts.cooldownMs ?? 250;
      const now = Date.now();
      const cooldownUntil = actionCooldownRef.current[actionId] || 0;
      const inCooldown = !opts.bypassCooldown && now < cooldownUntil;
      if (pressed && !wasPressed && !inCooldown) {
        actionCooldownRef.current[actionId] = now + cooldownMs;
        try {
          handler();
        } catch (err) {
          console.warn(`[GamepadController] gamepad action ${actionId} threw:`, err);
        }
      }
      buttonLatchRef.current[actionId] = pressed;
    };

    const timer = window.setInterval(() => {
      const gp = navigator.getGamepads?.()?.find(Boolean);
      if (!gp) return;
      const { canArmDisarm, canFlightControl } = permsRef.current;
      const mapping = mappingRef.current;

      const isPressed = (actionId: GamepadActionId): boolean => {
        const b = mapping[actionId];
        if (!b || b.kind !== "button") return false;
        return Boolean(gp.buttons?.[b.index]?.pressed);
      };
      const readAxis = (actionId: GamepadActionId): number => {
        const b = mapping[actionId];
        if (!b || b.kind !== "axis") return 0;
        const raw = applyDeadzone(gp.axes?.[b.index] ?? 0);
        // Clamp to [-1, 1] so the downstream MANUAL_CONTROL math never sends
        // out-of-spec values even if the operator dialled a high scale.
        const scaled = raw * (b.scale ?? 1);
        return Math.max(-1, Math.min(1, scaled));
      };

      // Surface live axis/button activity for ControlDeck's badge.
      const anyAxis = (gp.axes || []).some((v) => Math.abs(v) > deadzone);
      const anyBtn = (gp.buttons || []).some((b) => b?.pressed);
      if (anyAxis || anyBtn) window.dispatchEvent(new CustomEvent(GAMEPAD_ACTIVITY_EVENT));

      // --- Critical / safety actions (never blocked by the arm state) ---
      // Emergency stop sends ABORT (the server switches the vehicle to its
      // recovery mode, LAND by default). A plain DISARM is refused by ArduPilot
      // and PX4 while flying, so it stopped nothing when it mattered. It
      // bypasses ALL cooldowns: it must always be deliverable.
      fireEdge(
        "emergency_stop",
        isPressed("emergency_stop") && canArmDisarm,
        () => {
          void sendCommand("abort").then(
            () =>
              toast.warning(
                "EMERGENCY STOP: abort acknowledged. The vehicle is switching to its emergency recovery mode (LAND by default).",
                { duration: 8000 },
              ),
            (e) => toast.error(`EMERGENCY STOP failed: ${errorText(e, "abort not acknowledged")}`, { duration: 10000 }),
          );
        },
        { bypassCooldown: true, cooldownMs: 0 },
      );
      fireEdge("arm_toggle", isPressed("arm_toggle") && canArmDisarm, () => {
        const arm = !armedRef.current;
        const verb = arm ? "arm" : "disarm";
        runCommand(verb, {}, `Gamepad: ${verb} acknowledged`, `Gamepad ${verb} failed`, "info");
      });
      fireEdge("return_to_home", isPressed("return_to_home") && canFlightControl, () => {
        runCommand("rtl", {}, "Gamepad: RTL acknowledged, returning to the launch/home point", "Gamepad RTL failed");
      });

      // --- Flight commands and modes (flight_control) ---
      fireEdge("takeoff", isPressed("takeoff") && canFlightControl, () => {
        runCommand("takeoff", {}, "Gamepad: takeoff acknowledged", "Gamepad takeoff failed");
      });
      fireEdge("land", isPressed("land") && canFlightControl, () => {
        runCommand("land", {}, "Gamepad: land acknowledged", "Gamepad land failed");
      });
      for (const [actionId, mode] of [
        ["loiter_mode", "LOITER"],
        ["stabilize_mode", "STABILIZE"],
        ["altitude_hold_mode", "ALT_HOLD"],
      ] as const) {
        fireEdge(actionId, isPressed(actionId) && canFlightControl, () => {
          runCommand("set_mode", { mode }, `Gamepad: ${mode} mode acknowledged`, `Gamepad ${mode} mode failed`, "info");
        });
      }

      // --- Payload / gimbal (the server checks flight_control for these too) ---
      fireEdge("gripper_toggle", isPressed("gripper_toggle") && canFlightControl, () => {
        // One command at a time, so a second press cannot repeat the same
        // command before the first is acknowledged.
        if (gripperBusyRef.current) return;
        gripperBusyRef.current = true;
        const open = !gripperOpenRef.current;
        void sendCommand(open ? "gripper_open" : "gripper_close")
          .then(
            () => {
              gripperOpenRef.current = open;
              toast.success(open ? "Gamepad: gripper opened" : "Gamepad: gripper closed");
            },
            (e) => toast.error(`Gamepad gripper ${open ? "open" : "close"} failed: ${errorText(e, "not acknowledged")}`),
          )
          .finally(() => {
            gripperBusyRef.current = false;
          });
      });
      fireEdge("gimbal_recenter", isPressed("gimbal_recenter") && canFlightControl, () => {
        runCommand("gimbal", { pitch: 0, yaw: 0 }, "Gamepad: gimbal recentred", "Gamepad gimbal recenter failed", "info");
      });

      if (!armedRef.current || !canFlightControl) return;

      // --- Continuous axes → MAVLink MANUAL_CONTROL ---
      const rollAxis = readAxis("axis_roll");
      const pitchAxis = readAxis("axis_pitch");
      const yawAxis = readAxis("axis_yaw");
      const throttleAxis = readAxis("axis_throttle");
      if (!rollAxis && !pitchAxis && !yawAxis && !throttleAxis) return;

      const connectionString = String(droneRef.current?.connectionString || "").trim();
      if (!connectionString) return;
      fetch("/api/mavlink/manual-control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connectionString,
          // MANUAL_CONTROL: x = pitch (+forward), y = roll (+right).
          x: Math.round(pitchAxis * 400),
          y: Math.round(rollAxis * 400),
          z: Math.round(500 + throttleAxis * 250),
          r: Math.round(yawAxis * 400),
          buttons: 0,
          durationMs: 200,
        }),
      })
        .then(async (res) => {
          // RI-S5b: serial / listener links get one short burst per request, not a
          // continuous stream. Say so once instead of letting the vehicle feel sluggish.
          if (warnedOneShotLinkRef.current || !res.ok) return;
          const data = await res.json().catch(() => null);
          if (data?.persistent === false) {
            warnedOneShotLinkRef.current = true;
            toast.warning(
              "Manual control on this link is sent in short bursts and can lag. For smooth stick control, start a link share for this link (Settings permission; see docs/TELEMETRY_STREAMS.md) or connect through mavlink-router or MAVProxy with a udpout: link.",
              { duration: 10000 },
            );
          }
        })
        .catch(() => {
          const now = Date.now();
          if (now - lastManualControlErrorRef.current < 10000) return;
          lastManualControlErrorRef.current = now;
          toast.error("Manual control connection failed");
        });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [inputConfig]);

  return null;
}
