#!/usr/bin/env python3
import argparse
import json
import os
import sys
import time


def max_takeoff_alt_m(env=None) -> float:
    """Upper bound for a GCS-initiated takeoff, in metres above home.

    Same setting and default as the server (server/services/takeoffLimits.ts):
    MOUSE_MAX_TAKEOFF_ALT_M, default 120 (FAA Part 107: 400 ft, ~121.9 m).
    A missing or invalid value never lifts the limit.
    """
    env = os.environ if env is None else env
    try:
        v = float(env.get("MOUSE_MAX_TAKEOFF_ALT_M", ""))
    except ValueError:
        v = 0.0
    return v if v > 0 and v == v and v != float("inf") else 120.0


MAX_TAKEOFF_ALT_M = max_takeoff_alt_m()


def parse_connection(conn: str) -> str:
    conn = (conn or "").strip()
    if not conn:
        return ""
    if conn.startswith("serial:"):
        parts = conn.split(":")
        if len(parts) >= 3:
            return f"{parts[1]},{parts[2] or '57600'}"
    return conn


def require_mavutil():
    try:
        from pymavlink import mavutil
        return mavutil
    except Exception as e:
        print(json.dumps({"success": False, "error": "pymavlink not available", "details": str(e)}))
        sys.exit(2)


def connect(conn: str, timeout: float):
    mavutil = require_mavutil()
    conn_str = parse_connection(conn)
    if not conn_str:
        raise RuntimeError("Connection string required")
    from mavlink_common import no_heartbeat_message, open_mavlink
    mav = open_mavlink(mavutil, conn_str)
    from mavlink_common import wait_autopilot_heartbeat
    hb = mav.wait_heartbeat(timeout=timeout)
    if hb is None:
        raise RuntimeError(no_heartbeat_message())
    # The PX4 paths (takeoff AMSL, hold as pause) depend on this: take it from the
    # flight controller's heartbeat, not a GCS or companion that happened to be first.
    fc = wait_autopilot_heartbeat(mav, min(float(timeout), 5.0), first=hb)
    mav.mouse_autopilot = int(getattr(fc if fc is not None else hb, "autopilot", 0))
    return mavutil, mav


# MAV_RESULT values (common.xml). Only ACCEPTED / IN_PROGRESS mean the vehicle took the command.
MAV_RESULT_NAMES = {
    0: "ACCEPTED",
    1: "TEMPORARILY_REJECTED",
    2: "DENIED",
    3: "UNSUPPORTED",
    4: "FAILED",
    5: "IN_PROGRESS",
    6: "CANCELLED",
}
ACCEPTED_RESULTS = (0, 5)


def wait_command_ack(mav, timeout: float, command_id=None):
    """Return the MAV_RESULT of the COMMAND_ACK for command_id, or None on timeout.

    ACKs for other commands (e.g. from a concurrent GCS) are ignored so a stale or
    unrelated ACK can never be reported as confirmation of this command.
    """
    started = time.time()
    while time.time() - started < timeout:
        msg = mav.recv_match(type="COMMAND_ACK", blocking=True, timeout=0.4)
        if msg is None:
            continue
        if command_id is not None and int(getattr(msg, "command", -1)) != int(command_id):
            continue
        return int(msg.result)
    return None


def expected_custom_mode(mode_target):
    """pymavlink returns an int custom_mode for ArduPilot and a
    (base_mode, main_mode, sub_mode) tuple for PX4, whose HEARTBEAT.custom_mode
    packs main_mode into bits 16-23 and sub_mode into bits 24-31."""
    if isinstance(mode_target, (tuple, list)):
        _, main_mode, sub_mode = mode_target
        return (int(main_mode) << 16) | (int(sub_mode) << 24)
    return int(mode_target)


# The server and UI speak ArduPilot mode names (GUIDED for "guided"/go-to,
# AUTO for mission start). PX4 has no modes by those names, so on PX4 those
# commands failed with "Unknown mode". Used only when the vehicle does not have
# the requested mode itself, so ArduPilot is never affected.
MODE_ALIASES = {
    "GUIDED": "LOITER",      # PX4 Hold: holds position and takes go-to (DO_REPOSITION) targets
    "AUTO": "MISSION",
    "BRAKE": "LOITER",
    "SMART_RTL": "RTL",
    "POSHOLD": "POSCTL",
    "ALT_HOLD": "ALTCTL",
    "STABILIZE": "STABILIZED",
}


def resolve_mode_name(mode, available):
    if mode in available:
        return mode
    alias = MODE_ALIASES.get(mode)
    return alias if alias in available else mode


def request_mode(mav, mode_target):
    """Send a mode change. For PX4, pymavlink's mode_mapping() gives a
    (base_mode, main_mode, sub_mode) tuple, but set_mode() wants them as three
    arguments: passing the tuple whole made every PX4 mode change (LAND, RTL,
    hold, abort) fail with "required argument is not a float" (PX4 v1.18 SITL)."""
    if isinstance(mode_target, (tuple, list)):
        base_mode, main_mode, sub_mode = mode_target
        mav.set_mode(base_mode, main_mode, sub_mode)
    else:
        mav.set_mode(mode_target)


MAV_AUTOPILOT_PX4 = 12
NAN = float("nan")


# Older name, kept for callers and tests written against it.
send_set_mode = request_mode


def takeoff_params(autopilot, altitude_rel, home_amsl):
    """MAV_CMD_NAV_TAKEOFF param1..7 for a takeoff to altitude_rel metres above home.

    ArduPilot reads param7 as metres above home. PX4 reads it as AMSL in every
    frame, and uses param5/6 as the target lat/lon whenever they are finite.
    Against PX4 v1.18 SITL (home 489 m AMSL) "take off to 15 m" was ACCEPTED
    but the vehicle never left the ground ("Already higher than takeoff
    altitude") and then auto-disarmed. For PX4 we send home AMSL + altitude,
    and NaN for lat/lon/yaw so it climbs where it is. With no known home
    altitude we refuse rather than send a height PX4 would misread.
    """
    if autopilot == MAV_AUTOPILOT_PX4:
        if home_amsl is None or home_amsl != home_amsl:
            raise RuntimeError("PX4 takeoff needs the home altitude (AMSL), which the vehicle did not report; not sent")
        return [0, 0, 0, NAN, NAN, NAN, float(home_amsl) + float(altitude_rel)]
    return [0, 0, 0, 0, 0, 0, float(altitude_rel)]


MAV_DO_REPOSITION_FLAGS_CHANGE_MODE = 1


def px4_pause_params():
    """DO_REPOSITION param1..7 that PX4 treats as "pause": default speed,
    switch to Hold, and lat/lon/alt NaN (stop where the vehicle can, keep altitude)."""
    return [-1, MAV_DO_REPOSITION_FLAGS_CHANGE_MODE, 0, NAN, NAN, NAN, NAN]


def home_altitude_amsl(mav, mavutil, timeout: float):
    """Home altitude AMSL in metres: HOME_POSITION if the vehicle sends it on
    request, else GLOBAL_POSITION_INT alt - relative_alt. None if neither arrives."""
    try:
        mav.mav.command_long_send(mav.target_system, mav.target_component,
                                  mavutil.mavlink.MAV_CMD_REQUEST_MESSAGE, 0,
                                  mavutil.mavlink.MAVLINK_MSG_ID_HOME_POSITION, 0, 0, 0, 0, 0, 0)
    except Exception:
        pass
    started = time.time()
    fallback = None
    while time.time() - started < timeout:
        msg = mav.recv_match(type=["HOME_POSITION", "GLOBAL_POSITION_INT"], blocking=True, timeout=0.5)
        if msg is None:
            continue
        if msg.get_type() == "HOME_POSITION":
            return float(msg.altitude) / 1000.0
        if fallback is None:
            fallback = (float(msg.alt) - float(msg.relative_alt)) / 1000.0
        if time.time() - started > min(timeout, 2.0) and fallback is not None:
            return fallback
    return fallback


MAV_AUTOPILOT_INVALID = 8 # sent by GCSs, gimbals, cameras and other non-autopilot components


def is_autopilot_heartbeat(mav, hb):
    """True for a HEARTBEAT from the target vehicle's autopilot.

    pymavlink leaves target_component at 0 after wait_heartbeat() (verified
    against ArduCopter 4.7 SITL, whose autopilot heartbeats come from component
    1), so the component is only compared when one is set; otherwise the
    autopilot field tells the flight controller apart from other components.
    """
    if hb.get_srcSystem() != mav.target_system:
        return False
    if int(getattr(hb, "autopilot", MAV_AUTOPILOT_INVALID)) == MAV_AUTOPILOT_INVALID:
        return False
    target_component = int(getattr(mav, "target_component", 0) or 0)
    return not target_component or hb.get_srcComponent() == target_component


def wait_mode(mav, mode_target, timeout: float):
    """Confirm a mode change from HEARTBEAT.custom_mode (SET_MODE has no COMMAND_ACK)."""
    custom_mode = expected_custom_mode(mode_target)
    started = time.time()
    while time.time() - started < timeout:
        hb = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=0.5)
        if hb is None:
            continue
        # Ignore heartbeats from other systems and from non-autopilot components.
        if not is_autopilot_heartbeat(mav, hb):
            continue
        if int(getattr(hb, "custom_mode", -1)) == int(custom_mode):
            return True
    return False


HOLD_MODE_PREFERENCE = ("BRAKE", "LOITER", "POSHOLD", "HOLD")
MAV_MODE_FLAG_SAFETY_ARMED = 128


def autopilot_armed(mav, timeout: float = 2.0):
    """True/False from the vehicle's autopilot HEARTBEAT, None if none arrives."""
    started = time.time()
    while time.time() - started < timeout:
        hb = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=0.5)
        if hb is None or not is_autopilot_heartbeat(mav, hb):
            continue
        return bool(int(getattr(hb, "base_mode", 0)) & MAV_MODE_FLAG_SAFETY_ARMED)
    return None


def classify_ack(ack):
    if ack is None:
        return False, "NO_ACK"
    return ack in ACCEPTED_RESULTS, MAV_RESULT_NAMES.get(ack, f"UNKNOWN_{ack}")


def cmd_action(args):
    try:
        mavutil, mav = connect(args.connection, args.timeout)
        action = (args.action or "").strip().lower()
        command_id = None
        mode_target = None
        requested_mode = None
        # rtl / land are convenience aliases used by the geofence enforcer.
        if action in ("rtl", "land"):
            args.mode = action.upper()
            action = "set_mode"
        elif action == "hold" and int(getattr(mav, "mouse_autopilot", 0) or 0) == MAV_AUTOPILOT_PX4:
            # PX4 flies a go-to (DO_REPOSITION) inside Hold (LOITER), so asking
            # for LOITER again changed nothing: in PX4 v1.18 SITL a vehicle
            # flying out of a zone kept going after the geofence "hold". PX4's
            # own pause is DO_REPOSITION with the change-mode flag and no
            # position: it stops at the nearest stop point and holds there.
            args.mode = "LOITER"
            action = "px4_pause"
        elif action == "hold":
            # Stop and hold position (geofence "hover"): BRAKE on ArduPilot Copter,
            # otherwise the autopilot's position-hold mode.
            available = mav.mode_mapping() or {}
            args.mode = next((m for m in HOLD_MODE_PREFERENCE if m in available), "LOITER")
            action = "set_mode"

        if action == "arm":
            command_id = mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM
            mav.mav.command_long_send(
                mav.target_system,
                mav.target_component,
                mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM,
                0,
                1,
                0,
                0,
                0,
                0,
                0,
                0,
            )
        elif action == "disarm":
            command_id = mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM
            mav.mav.command_long_send(
                mav.target_system,
                mav.target_component,
                mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
            )
        elif action == "px4_pause":
            mode_target = (mav.mode_mapping() or {}).get("LOITER")
            if mode_target is None:
                raise RuntimeError("PX4 mode table has no LOITER (Hold)")
            command_id = mavutil.mavlink.MAV_CMD_DO_REPOSITION
            mav.mav.command_long_send(
                mav.target_system, mav.target_component, command_id, 0,
                *px4_pause_params(),
            )
        elif action == "set_mode":
            mode = (args.mode or "").strip().upper()
            if not mode:
                raise RuntimeError("mode is required for set_mode")
            mode_mapping = mav.mode_mapping() or {}
            requested_mode = mode
            mode = resolve_mode_name(mode, mode_mapping)
            args.mode = mode
            if mode not in mode_mapping:
                raise RuntimeError(f"Unknown mode: {mode}")
            mode_target = mode_mapping[mode]
            request_mode(mav, mode_target)
        elif action == "mission_start":
            # COV7-MSTART: MAV_CMD_MISSION_START, not only a mode change. ArduCopter
            # switched to AUTO on the ground waits for a throttle input; MISSION_START
            # switches to AUTO and starts the mission (ArduPilot), or to Mission (PX4).
            # Success needs the ACK and a heartbeat in that mode (checked below).
            available = mav.mode_mapping() or {}
            mission_mode = next((m for m in ("AUTO", "MISSION") if m in available), None)
            if mission_mode is None:
                raise RuntimeError("This vehicle has no AUTO or MISSION mode")
            args.mode = mission_mode
            command_id = mavutil.mavlink.MAV_CMD_MISSION_START
            mav.mav.command_long_send(
                mav.target_system,
                mav.target_component,
                mavutil.mavlink.MAV_CMD_MISSION_START,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
            )
        elif action == "require_disarmed":
            # Used before writing airframe/motor parameters: succeed only on a
            # heartbeat from the autopilot that says it is disarmed.
            armed = autopilot_armed(mav, args.timeout)
            ok = armed is False
            print(json.dumps({
                "success": ok,
                "action": action,
                "armed": armed,
                "ack": 0 if ok else None,
                "ackName": "DISARMED" if ok else ("ARMED" if armed else "NO_AUTOPILOT_HEARTBEAT"),
                **({} if ok else {"error": "Vehicle is armed: disarm it first" if armed else "Could not confirm the vehicle is disarmed (no autopilot heartbeat)"}),
            }))
            if not ok:
                sys.exit(3)
            return
        elif action == "reboot":
            # The autopilot refuses this while armed too (ArduPilot, PX4); do not rely on it.
            if autopilot_armed(mav, min(args.timeout, 3.0)) is True:
                raise RuntimeError("Vehicle is armed: refusing to reboot")
            command_id = mavutil.mavlink.MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN
            mav.mav.command_long_send(
                mav.target_system,
                mav.target_component,
                mavutil.mavlink.MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
                0,
                1,
                0,
                0,
                0,
                0,
                0,
                0,
            )
        elif action == "takeoff":
            altitude = float(args.altitude if args.altitude is not None else 20.0)
            if not (0.5 <= altitude <= MAX_TAKEOFF_ALT_M):
                raise RuntimeError(f"takeoff altitude must be between 0.5 and {MAX_TAKEOFF_ALT_M} m")
            autopilot = int(getattr(mav, "mouse_autopilot", 0) or 0)
            home_amsl = home_altitude_amsl(mav, mavutil, min(args.timeout, 5.0)) if autopilot == MAV_AUTOPILOT_PX4 else None
            command_id = mavutil.mavlink.MAV_CMD_NAV_TAKEOFF
            mav.mav.command_long_send(
                mav.target_system,
                mav.target_component,
                mavutil.mavlink.MAV_CMD_NAV_TAKEOFF,
                0,
                *takeoff_params(autopilot, altitude, home_amsl),
            )
        elif action == "gimbal":
            pitch = float(args.pitch if args.pitch is not None else -45.0)
            yaw = float(args.yaw if args.yaw is not None else 0.0)
            command_id = mavutil.mavlink.MAV_CMD_DO_MOUNT_CONTROL
            mav.mav.command_long_send(
                mav.target_system,
                mav.target_component,
                mavutil.mavlink.MAV_CMD_DO_MOUNT_CONTROL,
                0,
                pitch,
                0,
                yaw,
                0,
                0,
                0,
                mavutil.mavlink.MAV_MOUNT_MODE_MAVLINK_TARGETING,
            )
        else:
            raise RuntimeError("action must be arm|disarm|set_mode|reboot|takeoff|gimbal|mission_start|require_disarmed")

        if command_id is not None and mode_target is not None:
            # PX4 hold: the pause must be ACKed and the vehicle must be in Hold.
            ack = wait_command_ack(mav, args.timeout, command_id)
            accepted, ack_name = classify_ack(ack)
            if accepted and not wait_mode(mav, mode_target, args.timeout):
                accepted, ack_name = False, "MODE_NOT_CONFIRMED"
        elif mode_target is not None:
            confirmed = wait_mode(mav, mode_target, args.timeout)
            ack = 0 if confirmed else None
            accepted, ack_name = confirmed, ("MODE_CONFIRMED" if confirmed else "MODE_NOT_CONFIRMED")
        else:
            ack = wait_command_ack(mav, args.timeout, command_id)
            accepted, ack_name = classify_ack(ack)
            if accepted and action == "mission_start":
                # The ACK alone is not enough: confirm the vehicle reports the mission mode.
                if not wait_mode(mav, (mav.mode_mapping() or {})[args.mode], args.timeout):
                    accepted, ack_name = False, "MODE_NOT_CONFIRMED"
        result = {
            "success": accepted,
            "action": "hold" if action == "px4_pause" else action,
            "mode": args.mode,
            **({"requestedMode": requested_mode} if requested_mode and requested_mode != args.mode else {}),
            "altitude": args.altitude,
            "pitch": args.pitch,
            "yaw": args.yaw,
            "ack": ack,
            "ackName": ack_name,
        }
        if not accepted:
            result["error"] = f"Vehicle did not accept {action}: {ack_name}"
        print(json.dumps(result))
        if not accepted:
            sys.exit(3)
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def clamp(v: int, lo: int, hi: int):
    return max(lo, min(hi, int(v)))


def cmd_manual(args):
    try:
        _, mav = connect(args.connection, args.timeout)
        x = clamp(args.x, -1000, 1000)
        y = clamp(args.y, -1000, 1000)
        z = clamp(args.z, 0, 1000)
        r = clamp(args.r, -1000, 1000)
        buttons = max(0, int(args.buttons))
        duration_ms = max(100, int(args.duration_ms))
        period = 0.1
        count = max(1, int(duration_ms / int(period * 1000)))

        for _ in range(count):
            mav.mav.manual_control_send(mav.target_system, x, y, z, r, buttons)
            time.sleep(period)

        print(
            json.dumps(
                {
                    "success": True,
                    "x": x,
                    "y": y,
                    "z": z,
                    "r": r,
                    "buttons": buttons,
                    "durationMs": duration_ms,
                }
            )
        )
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def parse_setpoint(line, now):
    """Parse one JSON setpoint line from the server. Returns a dict or None."""
    try:
        msg = json.loads(line)
    except (ValueError, TypeError):
        return None
    if not isinstance(msg, dict):
        return None
    if msg.get("stop"):
        return {"stop": True}
    try:
        ttl_ms = clamp(int(msg.get("ttl_ms", 500)), 100, 2000)
        return {
            "x": int(clamp(int(msg.get("x", 0)), -1000, 1000)),
            "y": int(clamp(int(msg.get("y", 0)), -1000, 1000)),
            "z": int(clamp(int(msg.get("z", 500)), 0, 1000)),
            "r": int(clamp(int(msg.get("r", 0)), -1000, 1000)),
            "buttons": max(0, min(65535, int(msg.get("buttons", 0)))),
            "expires": now + ttl_ms / 1000.0,
        }
    except (ValueError, TypeError):
        return None


def cmd_manual_session(args):
    """RI-S5: one long-lived MAVLink link for manual control.

    Setpoints arrive as JSON lines on stdin. The latest setpoint is re-sent at
    --rate-hz until it expires (ttl_ms), so request gaps no longer starve the
    RC override and trip the failsafe. When a setpoint expires nothing is sent
    (no invented "neutral" stick, whose meaning depends on the flight mode); the
    flight controller then falls back to RC / its own failsafe exactly as when
    the operator lets go. The process exits after --idle-exit-ms without input.
    """
    import threading

    try:
        _, mav = connect(args.connection, args.timeout)
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}), flush=True)
        sys.exit(1)
    print(json.dumps({"success": True, "ready": True}), flush=True)

    state = {"sp": None, "last_input": time.time(), "stop": False}
    lock = threading.Lock()

    def reader():
        for line in sys.stdin:
            now = time.time()
            sp = parse_setpoint(line, now)
            with lock:
                state["last_input"] = now
                if sp and sp.get("stop"):
                    state["stop"] = True
                    break
                if sp:
                    state["sp"] = sp
        with lock:
            state["stop"] = True  # stdin closed: server went away

    threading.Thread(target=reader, daemon=True).start()
    period = 1.0 / max(5.0, min(50.0, args.rate_hz))
    idle_exit = max(0.5, args.idle_exit_ms / 1000.0)
    while True:
        now = time.time()
        with lock:
            if state["stop"] or now - state["last_input"] > idle_exit:
                break
            sp = state["sp"]
        if sp and now <= sp["expires"]:
            mav.mav.manual_control_send(mav.target_system, sp["x"], sp["y"], sp["z"], sp["r"], sp["buttons"])
        time.sleep(period)
    print(json.dumps({"success": True, "ended": True}), flush=True)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    ms = sub.add_parser("manual-session")
    ms.add_argument("--connection", required=True)
    ms.add_argument("--timeout", type=float, default=6.0)
    ms.add_argument("--rate-hz", type=float, default=20.0)
    ms.add_argument("--idle-exit-ms", type=int, default=3000)
    ms.set_defaults(fn=cmd_manual_session)

    a = sub.add_parser("action")
    a.add_argument("--connection", required=True)
    a.add_argument("--action", required=True)
    a.add_argument("--mode", required=False)
    a.add_argument("--altitude", type=float, required=False)
    a.add_argument("--pitch", type=float, required=False)
    a.add_argument("--yaw", type=float, required=False)
    a.add_argument("--timeout", type=float, default=8.0)
    a.set_defaults(fn=cmd_action)

    m = sub.add_parser("manual")
    m.add_argument("--connection", required=True)
    m.add_argument("--x", type=int, default=0)
    m.add_argument("--y", type=int, default=0)
    m.add_argument("--z", type=int, default=500)
    m.add_argument("--r", type=int, default=0)
    m.add_argument("--buttons", type=int, default=0)
    m.add_argument("--duration-ms", type=int, default=400)
    m.add_argument("--timeout", type=float, default=6.0)
    m.set_defaults(fn=cmd_manual)

    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
