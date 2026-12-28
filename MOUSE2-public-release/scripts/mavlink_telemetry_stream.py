#!/usr/bin/env python3
"""Stream a vehicle's telemetry as JSON lines for the server (RI-GEO-FEED).

Connects once and prints one flat row per --rate-hz tick with the field names
of a flight-log row (degrees, metres, m/s):

  {"type":"telemetry","latitude":..,"longitude":..,"altitude":<AMSL>,
   "relativeAltitude":<above home>,"heading":..,"groundSpeed":..,
   "verticalSpeed":<up +>,"roll":..,"pitch":..,"yaw":..,"armed":..,
   "flightMode":..,"batteryVoltage":..,"batteryPercent":..,"gpsFixType":..,
   "gpsSatellites":..,"ageMs":<age of the position fix>}

Also, for the motor-health monitor (shared/motorHealth.ts):
  {"type":"frame","params":{FRAME_CLASS,..,SERVOn_FUNCTION}}  once, at start
  {"type":"motors","armed":..,"throttle":<%>,"servo":[pwm ch1..],"esc":{"<idx>":{rpm,..,ageMs}},
   "roll":<deg>,"pitch":<deg>,"climb":<m/s up>,"flightMode":..,"autopilot":"ardupilot"|"px4"|null,
   "modeAgeMs":..}  per tick (attitude/climb when known; mode once a heartbeat has arrived)
  {"type":"statustext","severity":..,"text":..}  as received

Use a link that is not also used for commands (e.g. a second mavlink-router /
MAVProxy output, or SITL's tcp:127.0.0.1:5762): serial ports and single-client
TCP links are exclusive. Exits with a JSON error line when the link is lost.

It also sends a ground-station HEARTBEAT once a second (MAV_TYPE_GCS, from
system 255 = ArduPilot's default MAV_GCS_SYSID). ArduPilot's GCS failsafe
(FS_GCS_ENABLE) only arms after it has heard one, so without it a lost ground
link is never noticed by the vehicle. Stopping this stream in flight is then a
lost link: the vehicle runs its configured failsafe (see
server/services/lostLink.ts). --no-gcs-heartbeat turns this off for a
read-only tap.
"""
import argparse
import json
import math
import sys
import time

MAV_AUTOPILOT_INVALID = 8
MAV_AUTOPILOT_ARDUPILOTMEGA = 3
MAV_TYPE_GCS = 6
MAV_STATE_ACTIVE = 4
GCS_HEARTBEAT_PERIOD_S = 1.0
STREAMS = {  # message id -> interval (us)
    33: 200_000,   # GLOBAL_POSITION_INT
    30: 200_000,   # ATTITUDE
    74: 200_000,   # VFR_HUD
    1: 1_000_000,  # SYS_STATUS
    24: 1_000_000,  # GPS_RAW_INT
    # GPS-denied navigation monitor (scripts/gps_nav_monitor.py)
    193: 500_000,  # EKF_STATUS_REPORT
    100: 500_000,  # OPTICAL_FLOW
    132: 500_000,  # DISTANCE_SENSOR
    36: 200_000,   # SERVO_OUTPUT_RAW (motor outputs, motor-health monitor)
    11030: 500_000,  # ESC_TELEMETRY_1_TO_4 (ArduPilot sends every ESC group; NACKed when there are no ESCs with telemetry)
}
# Requested only from PX4 (heartbeat autopilot 12): what the GPS-denied monitor reads there.
PX4_STREAMS = {
    230: 500_000,   # ESTIMATOR_STATUS
    106: 500_000,   # OPTICAL_FLOW_RAD
    514: 1_000_000,  # ESTIMATOR_SENSOR_FUSION_STATUS (PX4 development dialect)
}
MAV_AUTOPILOT_PX4 = 12

# Motor-health inputs (shared/motorHealth.ts, via server/services/telemetryStream.ts).
# Frame parameters are read once at start so the server knows which output drives which motor.
FRAME_PARAMS = (
    ["FRAME_CLASS", "FRAME_TYPE", "MOT_PWM_MIN", "MOT_PWM_MAX", "MOT_PWM_TYPE", "MOT_SPIN_MAX", "SCR_ENABLE"]
    + [f"SERVO{i}_FUNCTION" for i in range(1, 33)]
)
FRAME_PARAMS_WAIT_S = 8.0
ESC_GROUPS = {"ESC_TELEMETRY_1_TO_4": 0, "ESC_TELEMETRY_5_TO_8": 4, "ESC_TELEMETRY_9_TO_12": 8,
              "ESC_TELEMETRY_13_TO_16": 12, "ESC_TELEMETRY_17_TO_20": 16, "ESC_TELEMETRY_21_TO_24": 20,
              "ESC_TELEMETRY_25_TO_28": 24, "ESC_TELEMETRY_29_TO_32": 28}


def _finite_or_none(v):
    if isinstance(v, float) and not math.isfinite(v):
        return None
    if isinstance(v, dict):
        return {k: _finite_or_none(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_finite_or_none(x) for x in v]
    return v


def emit(obj):
    """One strict JSON line. PX4 sends NaN for fields it does not have (VFR_HUD
    airspeed on a multicopter); json.dumps wrote a bare NaN, which the server's
    JSON.parse rejects, so every row was dropped. Non-finite numbers are null."""
    sys.stdout.write(json.dumps(_finite_or_none(obj), allow_nan=False) + "\n")
    sys.stdout.flush()


def build_row(state, now):
    """Flat telemetry row from the latest messages, or None until a position exists."""
    pos = state.get("pos")
    if pos is None:
        return None
    row = {
        "type": "telemetry",
        "latitude": pos["lat"],
        "longitude": pos["lng"],
        "altitude": pos["amsl"],
        "relativeAltitude": pos["rel"],
        "verticalSpeed": pos["climb"],
        "heading": pos["hdg"],
        "ageMs": int((now - pos["t"]) * 1000),
        "armed": bool(state.get("armed", False)),
        "flightMode": state.get("mode"),
    }
    att = state.get("att")
    if att:
        row.update(att)
    for key in ("groundSpeed", "airSpeed", "batteryVoltage", "batteryPercent", "gpsFixType", "gpsSatellites"):
        if key in state:
            row[key] = state[key]
    return row


def build_motors_row(state, now):
    """Motor outputs and ESC telemetry, or None until SERVO_OUTPUT_RAW has arrived."""
    if "servo_t" not in state:
        return None
    esc = {str(k): {**{f: v for f, v in e.items() if f != "t"}, "ageMs": int((now - e["t"]) * 1000)}
           for k, e in sorted(state.get("esc", {}).items())}
    servo = list(state["servo"])
    while servo and servo[-1] == 0:
        servo.pop()
    row = {"type": "motors", "armed": bool(state.get("armed", False)), "throttle": state.get("throttle"),
           "servo": servo, "esc": esc, "ageMs": int((now - state["servo_t"]) * 1000)}
    # Flight mode and autopilot from the last heartbeat: the server's critical-motor
    # auto-LAND only acts in modes where the autopilot is flying (server/services/motorAutoLand.ts).
    if "mode_t" in state:
        row["flightMode"] = state.get("mode")
        row["autopilot"] = state.get("autopilot")
        row["modeAgeMs"] = int((now - state["mode_t"]) * 1000)
    # Attitude and climb rate: the output-imbalance rule only trusts an imbalance that
    # comes with the vehicle losing attitude or height (shared/motorHealth.ts).
    att = state.get("att")
    if att:
        row["roll"], row["pitch"] = att["roll"], att["pitch"]
    pos = state.get("pos")
    if pos and now - pos["t"] <= 2.0:
        row["climb"] = pos["climb"]
    return row


def frame_row(state, now, started):
    """The frame parameters once all have arrived, or after FRAME_PARAMS_WAIT_S with FRAME_CLASS; else None."""
    if state.get("frame_sent"):
        return None
    params = state.get("frame_params", {})
    complete = all(p in params for p in FRAME_PARAMS)
    if complete or (now - started >= FRAME_PARAMS_WAIT_S and "FRAME_CLASS" in params):
        state["frame_sent"] = True
        return {"type": "frame", "params": dict(params)}
    return None


def handle(msg, state, mav, now):
    t = msg.get_type()
    if t == "GLOBAL_POSITION_INT":
        state["pos"] = {
            "lat": msg.lat / 1e7, "lng": msg.lon / 1e7, "amsl": msg.alt / 1000.0, "rel": msg.relative_alt / 1000.0,
            "climb": -msg.vz / 100.0, "hdg": (msg.hdg / 100.0) if msg.hdg != 65535 else None, "t": now,
        }
    elif t == "ATTITUDE":
        state["att"] = {"roll": math.degrees(msg.roll), "pitch": math.degrees(msg.pitch), "yaw": math.degrees(msg.yaw) % 360}
    elif t == "VFR_HUD":
        state["groundSpeed"] = float(msg.groundspeed)
        state["airSpeed"] = float(msg.airspeed)
        state["throttle"] = int(getattr(msg, "throttle", 0))
    elif t == "SYS_STATUS":
        if msg.voltage_battery not in (None, 65535):
            state["batteryVoltage"] = msg.voltage_battery / 1000.0
        if msg.battery_remaining is not None and msg.battery_remaining >= 0:
            state["batteryPercent"] = int(msg.battery_remaining)
    elif t == "GPS_RAW_INT":
        state["gpsFixType"] = int(msg.fix_type)
        state["gpsSatellites"] = int(msg.satellites_visible)
    elif t == "SERVO_OUTPUT_RAW":
        port = int(getattr(msg, "port", 0) or 0)
        if port in (0, 1):
            servo = state.setdefault("servo", [0] * 32)
            for i in range(16):
                v = getattr(msg, f"servo{i + 1}_raw", None)  # servo9..16 are MAVLink2 extensions
                if v is not None:
                    servo[port * 16 + i] = int(v)
            state["servo_t"] = now
    elif t in ESC_GROUPS:
        base = ESC_GROUPS[t]
        esc = state.setdefault("esc", {})
        for i in range(4):
            if int(msg.count[i]) == 0 and int(msg.rpm[i]) == 0 and int(msg.voltage[i]) == 0:
                continue  # slot not populated
            esc[base + i] = {"rpm": int(msg.rpm[i]), "temp": int(msg.temperature[i]),
                             "voltage": msg.voltage[i] / 100.0, "current": msg.current[i] / 100.0, "t": now}
    elif t == "ESC_STATUS":  # common.xml; PX4 and some ESC bridges send it
        esc = state.setdefault("esc", {})
        for i in range(4):
            esc[int(msg.index) + i] = {"rpm": int(msg.rpm[i]), "voltage": float(msg.voltage[i]),
                                       "current": float(msg.current[i]), "t": now}
    elif t == "PARAM_VALUE":
        pid = msg.param_id
        if isinstance(pid, (bytes, bytearray)):
            pid = pid.decode("utf-8", errors="ignore")
        pid = str(pid).rstrip("\x00").upper()
        if pid in FRAME_PARAMS and state.get("frame_sent") is not True:
            state.setdefault("frame_params", {})[pid] = float(msg.param_value)
    elif t == "STATUSTEXT":
        text = msg.text.decode("utf-8", errors="ignore") if isinstance(msg.text, (bytes, bytearray)) else str(msg.text)
        state.setdefault("statustext", []).append({"type": "statustext", "severity": int(msg.severity), "text": text.rstrip("\x00")})
    elif t == "HEARTBEAT":
        if msg.get_srcSystem() == mav.target_system and int(getattr(msg, "autopilot", MAV_AUTOPILOT_INVALID)) != MAV_AUTOPILOT_INVALID:
            state["armed"] = bool(msg.base_mode & 128)  # MAV_MODE_FLAG_SAFETY_ARMED
            state["mode"] = mav.flightmode
            ap = int(msg.autopilot)
            state["autopilot"] = "px4" if ap == MAV_AUTOPILOT_PX4 else "ardupilot" if ap == MAV_AUTOPILOT_ARDUPILOTMEGA else None
            state["last_hb"] = now
            state["mode_t"] = now


def send_gcs_heartbeat(mav):
    """One ground-station HEARTBEAT (type GCS, no autopilot)."""
    mav.mav.heartbeat_send(MAV_TYPE_GCS, MAV_AUTOPILOT_INVALID, 0, 0, MAV_STATE_ACTIVE)
def make_nav_monitor(mav, mavutil, auto_switch, autopilot=None):
    from gps_nav_monitor import MAV_CMD_SET_EKF_SOURCE_SET, NavMonitor

    def send_set_source(n):
        mav.mav.command_long_send(mav.target_system, mav.target_component, MAV_CMD_SET_EKF_SOURCE_SET, 0,
                                  float(n), 0, 0, 0, 0, 0, 0)

    def request_param(name):
        mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode(), -1)

    return NavMonitor(mav.target_system, send_set_source, request_param, auto_switch=auto_switch,
                      autopilot=autopilot)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--connection", required=True)
    p.add_argument("--rate-hz", type=float, default=4.0)
    p.add_argument("--timeout", type=float, default=10.0)
    p.add_argument("--link-lost-s", type=float, default=5.0)
    p.add_argument("--no-gcs-heartbeat", action="store_true",
                   help="do not send ground-station heartbeats (the vehicle's GCS failsafe will not arm)")
    p.add_argument("--auto-ekf-source", action="store_true",
                   help="switch EKF source sets on GPS loss when the on-board switcher is not running")
    args = p.parse_args()
    try:
        from pymavlink import mavutil
    except Exception as e:
        emit({"type": "error", "error": "pymavlink not available", "details": str(e)})
        sys.exit(2)
    try:
        from mavlink_common import LINK_ID_TELEMETRY_STREAM, no_heartbeat_message, open_mavlink
        mav = open_mavlink(mavutil, args.connection, link_id=LINK_ID_TELEMETRY_STREAM)
        first_hb = mav.wait_heartbeat(timeout=args.timeout)
        if first_hb is None:
            raise RuntimeError(no_heartbeat_message())
    except Exception as e:
        emit({"type": "error", "error": str(e)})
        sys.exit(1)
    for msg_id, interval in STREAMS.items():
        mav.mav.command_long_send(mav.target_system, mav.target_component,
                                  mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0, msg_id, interval, 0, 0, 0, 0, 0)
    autopilot = int(getattr(first_hb, "autopilot", MAV_AUTOPILOT_INVALID))
    if autopilot == MAV_AUTOPILOT_PX4:
        for msg_id, interval in PX4_STREAMS.items():
            mav.mav.command_long_send(mav.target_system, mav.target_component,
                                      mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0, msg_id, interval, 0, 0, 0, 0, 0)
    emit({"type": "ready", "system": mav.target_system})

    state = {"last_hb": time.time()}
    nav = make_nav_monitor(mav, mavutil, args.auto_ekf_source,
                           autopilot=autopilot if autopilot != MAV_AUTOPILOT_INVALID else None)
    frame_started = time.time()
    frame_requested_at = 0.0
    period = 1.0 / max(0.5, min(20.0, args.rate_hz))
    next_emit = time.time()
    next_gcs_hb = time.time()
    while True:
        now = time.time()
        if not args.no_gcs_heartbeat and now >= next_gcs_hb:
            next_gcs_hb = now + GCS_HEARTBEAT_PERIOD_S
            try:
                send_gcs_heartbeat(mav)
            except Exception as e:
                emit({"type": "error", "error": f"link error: {e}"})
                sys.exit(1)
        try:
            wait = min(next_emit, next_gcs_hb if not args.no_gcs_heartbeat else next_emit) - now
            msg = mav.recv_match(blocking=True, timeout=min(0.2, max(0.01, wait)))
        except Exception as e:
            emit({"type": "error", "error": f"link error: {e}"})
            sys.exit(1)
        now = time.time()
        if msg is not None and msg.get_type() != "BAD_DATA":
            handle(msg, state, mav, now)
            nav.handle(msg, now)
        for event in nav.tick(now):
            emit(event)
        if now - state["last_hb"] > args.link_lost_s:
            emit({"type": "error", "error": f"no heartbeat for {args.link_lost_s:.0f} s"})
            sys.exit(1)
        for st in state.pop("statustext", []):
            emit(st)
        if not state.get("frame_sent") and now - frame_started > 4 * FRAME_PARAMS_WAIT_S:
            state["frame_sent"] = True  # no FRAME_CLASS (not an ArduPilot multirotor): stop asking
        if not state.get("frame_sent") and now - frame_requested_at > 2.0:
            frame_requested_at = now
            have = state.get("frame_params", {})
            for name in FRAME_PARAMS:
                if name not in have:
                    mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode("utf-8"), -1)
        fr = frame_row(state, now, frame_started)
        if fr is not None:
            emit(fr)
        if now >= next_emit:
            next_emit = now + period
            row = build_row(state, now)
            if row is not None:
                row.update(nav.row_fields(now))
                emit(row)
            mrow = build_motors_row(state, now)
            if mrow is not None:
                emit(mrow)


if __name__ == "__main__":
    main()
