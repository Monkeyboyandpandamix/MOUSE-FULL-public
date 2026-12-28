#!/usr/bin/env python3
"""GPS-denied navigation bridge (pymavlink): sensor detection, EKF source set
selection and installing the on-board source switcher.

  probe           --connection C [--listen-s 6] [--timeout 10]
      Reads the navigation parameters (EK3_SRC*, FLOW_TYPE, RNGFND*, VISO_TYPE,
      GPS1_TYPE/GPS_TYPE, FS_EKF_*, SCR_ENABLE, GDN_*, RCn_OPTION) and listens
      for OPTICAL_FLOW, DISTANCE_SENSOR, GPS_RAW_INT, EKF_STATUS_REPORT,
      VISION_POSITION_ESTIMATE / ODOMETRY / VISION_SPEED_ESTIMATE, a VIO
      component heartbeat and the switcher's NAMED_VALUE_FLOAT GDN_SRC.
      Prints one JSON object (shared/gpsDenied.ts NavProbe, plus success).
  set-source      --connection C --set 1|2|3
      MAV_CMD_SET_EKF_SOURCE_SET; succeeds only on MAV_RESULT_ACCEPTED.
      Refused on PX4 (no source sets; the command is never sent).
  set-params      --connection C --params '[{"name": N, "value": V}, ...]'
      PX4 parameter writes with the parameter's own type (PX4 sends INT32
      values byte-wise in the float field and refuses a REAL32 write to an
      INT32 parameter: mavlink_parameters.cpp). Refused while armed. Each write
      is read back. Prints {success, applied: [...], failed: [...]}.

PX4 (v1.18): the probe reads the EKF2_* / COM_* parameters instead and also
listens for OPTICAL_FLOW_RAD, ESTIMATOR_STATUS and ESTIMATOR_SENSOR_FUSION_STATUS
(development dialect id 514, decoded here because pymavlink's ardupilotmega
dialect does not have it). See shared/gpsDeniedPx4.ts.
  install-script  --connection C --file scripts/ardupilot/mouse_gps_denied.lua [--restart]
      Uploads the Lua switcher with MAVFTP to APM/scripts/ (ChibiOS) or
      scripts/ (SITL) and optionally restarts scripting (MAV_CMD_SCRIPTING).

Read-only except set-source and install-script; parameter writes go through
scripts/mavlink_params.py like every other configuration workflow.
"""
import argparse
import json
import math
import os
import struct
import sys
import time

MAV_AUTOPILOT_ARDUPILOTMEGA = 3
MAV_AUTOPILOT_PX4 = 12
MAV_AUTOPILOT_INVALID = 8
MAV_COMP_ID_VISUAL_INERTIAL_ODOMETRY = 197
MAV_CMD_SET_EKF_SOURCE_SET = 42007
MAV_CMD_SCRIPTING = 42701
SCRIPTING_CMD_STOP_AND_RESTART = 3
MSG_INTERVALS = {  # message id -> interval (us) while probing
    24: 200_000,    # GPS_RAW_INT
    100: 200_000,   # OPTICAL_FLOW
    132: 200_000,   # DISTANCE_SENSOR
    193: 200_000,   # EKF_STATUS_REPORT
}
PX4_MSG_INTERVALS = {
    24: 200_000,    # GPS_RAW_INT
    106: 200_000,   # OPTICAL_FLOW_RAD (what PX4 streams and accepts)
    132: 200_000,   # DISTANCE_SENSOR
    230: 200_000,   # ESTIMATOR_STATUS
    514: 500_000,   # ESTIMATOR_SENSOR_FUSION_STATUS (PX4 development dialect)
}
MSG_ID_ESTIMATOR_SENSOR_FUSION_STATUS = 514
# MAV_PARAM_TYPE: 1..8 integers, 9 REAL32, 10 REAL64
MAV_PARAM_TYPE_INT32 = 6
MAV_PARAM_TYPE_REAL32 = 9

PROBE_PARAMS = (
    ["AHRS_EKF_TYPE", "EK3_ENABLE", "EK3_SRC_OPTIONS", "EK3_FLOW_USE"]
    + [f"EK3_SRC{n}_{f}" for n in (1, 2, 3) for f in ("POSXY", "VELXY", "POSZ", "VELZ", "YAW")]
    + ["FLOW_TYPE", "FLOW_FXSCALER", "FLOW_FYSCALER"]
    + [f"RNGFND{n}_{f}" for n in (1, 2, 3) for f in ("TYPE", "ORIENT", "MAX", "MIN")]
    + ["VISO_TYPE", "GPS1_TYPE", "GPS_TYPE", "GPS2_TYPE", "FS_EKF_ACTION", "FS_EKF_THRESH", "SCR_ENABLE",
       "GDN_ENABLE", "GDN_SET"]
    + [f"RC{n}_OPTION" for n in range(1, 17)]
)
# Keep in step with shared/gpsDeniedPx4.ts PX4_PROBE_PARAMS.
PX4_PROBE_PARAMS = [
    "EKF2_EN", "EKF2_SENS_EN", "EKF2_GPS_CTRL", "EKF2_OF_CTRL", "EKF2_EV_CTRL", "EKF2_RNG_CTRL",
    "EKF2_HGT_REF", "EKF2_BARO_CTRL", "EKF2_MAG_TYPE", "EKF2_EV_DELAY", "EKF2_OF_DELAY", "EKF2_EV_QMIN",
    "EKF2_NOAID_TOUT", "SENS_FLOW_MINHGT", "SENS_FLOW_MAXHGT",
    "COM_POS_FS_EPH", "COM_VEL_FS_EVH", "COM_GNSSLOSS_ACT", "SYS_HAS_NUM_GNSS", "COM_POS_LOW_EPH", "COM_POS_LOW_ACT",
]


# Shared with mavlink_params.py (kept importable from here for existing callers).
from mavlink_common import px4_decode_param, px4_encode_param  # noqa: E402,F401


def parse_fusion_status(msg):
    """ESTIMATOR_SENSOR_FUSION_STATUS (id 514) from a pymavlink MAVLink_unknown.

    Wire order (fields sorted by size): float test_ratio[9], uint8 intended[9],
    uint8 active[9]; MAVLink2 trims trailing zero bytes. Returns
    (sysid, compid, intended, active) or None. pymavlink cannot check the CRC
    of a message it does not know, so this is used for display only.
    """
    data = bytes(getattr(msg, "data", b"") or b"")
    if len(data) < 10 or data[0] != 0xFD:
        return None
    msgid = data[7] | (data[8] << 8) | (data[9] << 16)
    if msgid != MSG_ID_ESTIMATOR_SENSOR_FUSION_STATUS:
        return None
    plen = data[1]
    payload = data[10:10 + plen].ljust(54, b"\x00")
    intended = list(payload[36:45])
    active = list(payload[45:54])
    return data[5], data[6], intended, active


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def _pid(msg):
    pid = msg.param_id
    if isinstance(pid, bytes):
        pid = pid.decode("utf-8", errors="ignore")
    return str(pid).rstrip("\x00").upper()


def autopilot_name(code):
    if code == MAV_AUTOPILOT_ARDUPILOTMEGA:
        return "ardupilot"
    if code == MAV_AUTOPILOT_PX4:
        return "px4"
    return "other"


class ProbeCollector:
    """Accumulates the messages of a probe into a NavProbe-shaped dict (pure; unit-tested)."""

    def __init__(self, target_system, start=None):
        self.target_system = target_system
        self.start = time.time() if start is None else start
        self.params = {}
        self.autopilot = None
        self.vehicle_type = None
        self.gps = None
        self.flow = None
        self.dist = {}
        self.ext = None
        self.vio_hb = False
        self.ekf = None
        self.lua = None
        self.estimator = None
        self.fusion = None

    def handle(self, msg, now):
        t = msg.get_type()
        if t == f"UNKNOWN_{MSG_ID_ESTIMATOR_SENSOR_FUSION_STATUS}":
            fs = parse_fusion_status(msg)
            if fs is not None and fs[0] == self.target_system and fs[1] == 1:
                self.fusion = {"intended": fs[2], "active": fs[3], "t": now}
            return
        src = msg.get_srcSystem() if hasattr(msg, "get_srcSystem") else self.target_system
        comp = msg.get_srcComponent() if hasattr(msg, "get_srcComponent") else 1
        if t == "HEARTBEAT":
            ap = int(getattr(msg, "autopilot", MAV_AUTOPILOT_INVALID))
            if comp == MAV_COMP_ID_VISUAL_INERTIAL_ODOMETRY:
                self.vio_hb = True
            elif src == self.target_system and ap != MAV_AUTOPILOT_INVALID and self.autopilot is None:
                self.autopilot = autopilot_name(ap)
                self.vehicle_type = int(getattr(msg, "type", 0))
            return
        if t in ("VISION_POSITION_ESTIMATE", "ODOMETRY", "VISION_SPEED_ESTIMATE", "VISION_POSITION_DELTA"):
            if self.autopilot == "px4" and src == self.target_system and comp == 1:
                return  # PX4 streams its OWN estimate as ODOMETRY: not a companion's VIO
            if self.ext is None:
                self.ext = {"kind": t, "count": 0, "t": now}
            self.ext["count"] += 1
            self.ext["t"] = now
            return
        if src != self.target_system:
            return
        if t == "PARAM_VALUE":
            if self.autopilot == "px4":
                self.params[_pid(msg)] = px4_decode_param(msg.param_value, getattr(msg, "param_type", None))
            else:
                self.params[_pid(msg)] = float(msg.param_value)
        elif t == "OPTICAL_FLOW_RAD":
            if self.flow is None:
                self.flow = {"quality": 0, "count": 0, "t": now}
            self.flow["quality"] = int(msg.quality)
            self.flow["count"] += 1
            self.flow["t"] = now
        elif t == "ESTIMATOR_STATUS":
            self.estimator = {"flags": int(msg.flags), "t": now}
        elif t == "GPS_RAW_INT":
            eph = int(getattr(msg, "eph", 65535))
            vel_acc = getattr(msg, "vel_acc", None)
            self.gps = {
                "fixType": int(msg.fix_type),
                "satellites": None if int(msg.satellites_visible) == 255 else int(msg.satellites_visible),
                "ephM": None if eph == 65535 else eph / 100.0,
                "velAccM": None if not vel_acc else vel_acc / 1000.0,
                "t": now,
            }
        elif t == "OPTICAL_FLOW":
            if self.flow is None:
                self.flow = {"quality": 0, "count": 0, "t": now}
            self.flow["quality"] = int(msg.quality)
            self.flow["count"] += 1
            self.flow["t"] = now
        elif t == "DISTANCE_SENSOR":
            self.dist[int(msg.orientation)] = {
                "orientation": int(msg.orientation),
                "currentM": msg.current_distance / 100.0,
                "minM": msg.min_distance / 100.0,
                "maxM": msg.max_distance / 100.0,
                "t": now,
            }
        elif t == "EKF_STATUS_REPORT":
            self.ekf = {
                "flags": int(msg.flags),
                "velocityVariance": float(msg.velocity_variance),
                "posHorizVariance": float(msg.pos_horiz_variance),
                "t": now,
            }
        elif t == "NAMED_VALUE_FLOAT":
            name = msg.name.decode("utf-8", "ignore") if isinstance(msg.name, bytes) else str(msg.name)
            if name.rstrip("\x00") == "GDN_SRC":
                self.lua = {"activeSet": int(round(msg.value)), "t": now}

    def snapshot(self, now):
        def age(d):
            if d is None:
                return None
            out = {k: v for k, v in d.items() if k != "t"}
            out["ageMs"] = int((now - d["t"]) * 1000)
            return out

        return {
            "autopilot": self.autopilot or "other",
            "vehicleType": self.vehicle_type,
            "params": dict(self.params),
            "listenedS": round(now - self.start, 1),
            "messages": {
                "gpsRaw": age(self.gps),
                "opticalFlow": age(self.flow),
                "distanceSensors": [age(d) for d in self.dist.values()],
                "extNav": age(self.ext),
                "vioHeartbeat": self.vio_hb,
                "ekf": age(self.ekf),
                "luaScript": age(self.lua),
                "estimator": age(self.estimator),
                "fusion": age(self.fusion),
            },
        }


def connect(conn, timeout):
    from pymavlink import mavutil
    from mavlink_common import no_heartbeat_message, open_mavlink, parse_connection
    mav = open_mavlink(mavutil, parse_connection(conn))
    deadline = time.time() + timeout
    while time.time() < deadline:
        hb = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=1)
        if hb is not None and int(getattr(hb, "autopilot", MAV_AUTOPILOT_INVALID)) != MAV_AUTOPILOT_INVALID:
            mav.target_system = hb.get_srcSystem()
            mav.target_component = hb.get_srcComponent()
            return mavutil, mav, hb
    raise RuntimeError(no_heartbeat_message())


def cmd_probe(args):
    mavutil, mav, hb = connect(args.connection, args.timeout)
    col = ProbeCollector(mav.target_system)
    col.handle(hb, time.time())
    px4 = col.autopilot == "px4"
    probe_params = PX4_PROBE_PARAMS if px4 else PROBE_PARAMS
    for msg_id, interval in (PX4_MSG_INTERVALS if px4 else MSG_INTERVALS).items():
        mav.mav.command_long_send(mav.target_system, mav.target_component,
                                  mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0, msg_id, interval, 0, 0, 0, 0, 0)
    end = time.time() + max(2.0, args.listen_s)
    # Ask for every parameter by name, a few times: a missing one never answers.
    next_round = 0.0
    rounds = 0
    while time.time() < end:
        now = time.time()
        if now >= next_round and rounds < 3:
            missing = [p for p in probe_params if p not in col.params]
            for name in missing:
                mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode(), -1)
                time.sleep(0.005)
            rounds += 1
            next_round = now + max(1.0, args.listen_s / 3)
        msg = mav.recv_match(blocking=True, timeout=0.2)
        if msg is not None and msg.get_type() != "BAD_DATA":
            col.handle(msg, time.time())
    out = col.snapshot(time.time())
    out["success"] = True
    emit(out)


def wait_ack(mav, command, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        ack = mav.recv_match(type="COMMAND_ACK", blocking=True, timeout=0.5)
        if ack is not None and int(ack.command) == command:
            return int(ack.result)
    return None


def cmd_set_source(args):
    if args.set not in (1, 2, 3):
        raise ValueError("--set must be 1, 2 or 3")
    _, mav, hb = connect(args.connection, args.timeout)
    if int(getattr(hb, "autopilot", 0)) == MAV_AUTOPILOT_PX4:
        emit({"success": False, "set": args.set, "error": "PX4 has no EKF source sets: EKF2 fuses GPS, optical flow and vision "
              "at the same time, so there is nothing to switch. Nothing was sent."})
        return
    result = None
    for _ in range(3):
        mav.mav.command_long_send(mav.target_system, mav.target_component, MAV_CMD_SET_EKF_SOURCE_SET, 0,
                                  float(args.set), 0, 0, 0, 0, 0, 0)
        result = wait_ack(mav, MAV_CMD_SET_EKF_SOURCE_SET, 2.0)
        if result is not None:
            break
    if result == 0:
        emit({"success": True, "set": args.set, "ack": 0})
    else:
        emit({"success": False, "set": args.set, "ack": result,
              "error": "No acknowledgement" if result is None else f"Rejected (MAV_RESULT {result})"})


def parse_param_list(text):
    items = json.loads(text)
    if not isinstance(items, list) or not items or len(items) > 64:
        raise ValueError("--params must be a JSON list of 1-64 {name, value}")
    out = []
    for it in items:
        name = str(it.get("name", "")).strip().upper()
        value = float(it.get("value"))
        if not name or len(name) > 16 or not math.isfinite(value):
            raise ValueError(f"invalid parameter entry: {it!r}")
        out.append((name, value))
    return out


def _read_param(mav, name, timeout):
    """(raw float, param_type) for one parameter, or None."""
    deadline = time.time() + timeout
    next_req = 0.0
    while time.time() < deadline:
        if time.time() >= next_req:
            mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode(), -1)
            next_req = time.time() + 1.0
        msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.3)
        if msg is not None and msg.get_srcSystem() == mav.target_system and _pid(msg) == name:
            return float(msg.param_value), int(msg.param_type)
    return None


def cmd_set_params(args):
    items = parse_param_list(args.params)
    _, mav, hb = connect(args.connection, args.timeout)
    if int(getattr(hb, "autopilot", 0)) != MAV_AUTOPILOT_PX4:
        raise RuntimeError("set-params is the PX4 writer; ArduPilot parameters go through mavlink_params.py")
    if int(getattr(hb, "base_mode", 0)) & 128:
        raise RuntimeError("Vehicle is armed: parameters are only written while disarmed")
    applied, failed = [], []
    for name, value in items:
        cur = _read_param(mav, name, args.timeout)
        if cur is None:
            failed.append({"name": name, "value": value, "error": "parameter not found on the vehicle"})
            continue
        ptype = cur[1]
        sent_type = MAV_PARAM_TYPE_INT32 if 1 <= ptype <= 6 else MAV_PARAM_TYPE_REAL32
        echoed = None
        for _ in range(3):
            mav.mav.param_set_send(mav.target_system, mav.target_component, name.encode(),
                                   px4_encode_param(value, sent_type), sent_type)
            deadline = time.time() + 2.0
            while time.time() < deadline:
                msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.3)
                if msg is not None and msg.get_srcSystem() == mav.target_system and _pid(msg) == name:
                    echoed = px4_decode_param(msg.param_value, int(msg.param_type))
                    break
            if echoed is not None:
                break
        if echoed is not None and abs(echoed - value) < 1e-3:
            applied.append({"name": name, "value": echoed})
        else:
            failed.append({"name": name, "value": value, "error": "no echo" if echoed is None else f"read back {echoed}"})
    emit({"success": not failed, "applied": applied, "failed": failed})


def cmd_install_script(args):
    path = os.path.abspath(args.file)
    if not path.endswith(".lua") or not os.path.isfile(path):
        raise ValueError("--file must be an existing .lua file")
    _, mav, _ = connect(args.connection, args.timeout)
    from pymavlink import mavftp
    ftp = mavftp.MAVFTP(mav, target_system=mav.target_system, target_component=mav.target_component)
    name = os.path.basename(path)
    tried = []
    uploaded_to = None
    for remote_dir in ("APM/scripts", "scripts"):
        listing = ftp.cmd_list([remote_dir])
        ok_dir = getattr(listing, "error_code", 1) == 0
        if not ok_dir:
            mk = ftp.cmd_mkdir([remote_dir])
            ok_dir = getattr(mk, "error_code", 1) == 0
        if not ok_dir:
            tried.append(f"{remote_dir}: not available")
            continue
        ftp.cmd_put([path, f"{remote_dir}/{name}"])
        ret = ftp.process_ftp_reply("CreateFile", timeout=max(10.0, args.timeout * 3))
        if getattr(ret, "error_code", 1) == 0:
            uploaded_to = f"{remote_dir}/{name}"
            break
        tried.append(f"{remote_dir}: upload failed ({getattr(ret, 'error_code', '?')})")
    if not uploaded_to:
        emit({"success": False, "error": "MAVFTP upload failed: " + "; ".join(tried)})
        return
    restarted = None
    if args.restart:
        mav.mav.command_long_send(mav.target_system, mav.target_component, MAV_CMD_SCRIPTING, 0,
                                  SCRIPTING_CMD_STOP_AND_RESTART, 0, 0, 0, 0, 0, 0)
        restarted = wait_ack(mav, MAV_CMD_SCRIPTING, 4.0) == 0
    emit({"success": True, "remotePath": uploaded_to, "bytes": os.path.getsize(path), "scriptingRestarted": restarted})


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    pr = sub.add_parser("probe")
    pr.add_argument("--connection", required=True)
    pr.add_argument("--timeout", type=float, default=10.0)
    pr.add_argument("--listen-s", type=float, default=6.0)
    ss = sub.add_parser("set-source")
    ss.add_argument("--connection", required=True)
    ss.add_argument("--set", type=int, required=True)
    ss.add_argument("--timeout", type=float, default=8.0)
    sp = sub.add_parser("set-params")
    sp.add_argument("--connection", required=True)
    sp.add_argument("--params", required=True)
    sp.add_argument("--timeout", type=float, default=6.0)
    ins = sub.add_parser("install-script")
    ins.add_argument("--connection", required=True)
    ins.add_argument("--file", required=True)
    ins.add_argument("--restart", action="store_true")
    ins.add_argument("--timeout", type=float, default=10.0)
    args = p.parse_args()
    try:
        {"probe": cmd_probe, "set-source": cmd_set_source, "set-params": cmd_set_params,
         "install-script": cmd_install_script}[args.cmd](args)
    except Exception as e:  # noqa: BLE001 - one JSON error line for the server
        emit({"success": False, "error": str(e)})
        sys.exit(1)


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    main()
