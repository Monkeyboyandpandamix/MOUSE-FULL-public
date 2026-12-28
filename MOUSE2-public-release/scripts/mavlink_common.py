"""Shared helpers for the pymavlink bridge scripts.

Pure functions here are unit-tested in tests/python without pymavlink or hardware.
Constants are copied from MAVLink common.xml / ardupilotmega.xml so validation
does not depend on the installed pymavlink dialect.
"""
import math
import os
import struct
import time
from typing import Optional

MAV_AUTOPILOT_ARDUPILOTMEGA = 3
MAV_AUTOPILOT_PX4 = 12
MAV_MODE_FLAG_SAFETY_ARMED = 128
MAV_FRAME_MISSION = 2

MAV_MISSION_RESULT_NAMES = {
    0: "ACCEPTED",
    1: "ERROR",
    2: "UNSUPPORTED_FRAME",
    3: "UNSUPPORTED",
    4: "NO_SPACE",
    5: "INVALID",
    6: "INVALID_PARAM1",
    7: "INVALID_PARAM2",
    8: "INVALID_PARAM3",
    9: "INVALID_PARAM4",
    10: "INVALID_PARAM5_X",
    11: "INVALID_PARAM6_Y",
    12: "INVALID_PARAM7",
    13: "INVALID_SEQUENCE",
    14: "DENIED",
    15: "OPERATION_CANCELLED",
}


def parse_connection(conn: str) -> str:
    conn = (conn or "").strip()
    if not conn:
        return ""
    if conn.startswith("serial:"):
        parts = conn.split(":")
        if len(parts) >= 3:
            return f"{parts[1]},{parts[2] or '57600'}"
    return conn


def finite(value, name: str) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{name} must be a number")
    if not math.isfinite(v):
        raise ValueError(f"{name} must be finite")
    return v


def validate_lat_lng(lat, lng, label: str = "point"):
    la = finite(lat, f"{label} latitude")
    lo = finite(lng, f"{label} longitude")
    if not -90.0 <= la <= 90.0:
        raise ValueError(f"{label} latitude {la} out of range [-90, 90]")
    if not -180.0 <= lo <= 180.0:
        raise ValueError(f"{label} longitude {lo} out of range [-180, 180]")
    if la == 0.0 and lo == 0.0:
        raise ValueError(f"{label} is at (0, 0); refusing a null-island coordinate")
    return la, lo


def deg_to_e7(deg: float) -> int:
    """Degrees to MAVLink int32 1e-7 degrees, rounded (int() truncates toward zero)."""
    return int(round(float(deg) * 1e7))


def max_mission_alt_m() -> float:
    """AGL ceiling for relative/terrain mission items.

    Defaults to 120 m (just under the 400 ft / 121.9 m Part 107 limit). Operators
    holding a waiver can raise it with MOUSE_MAX_MISSION_ALT_M; it is never
    silently unbounded.
    """
    raw = os.environ.get("MOUSE_MAX_MISSION_ALT_M", "").strip()
    if raw:
        try:
            v = float(raw)
            if math.isfinite(v) and v > 0:
                return v
        except ValueError:
            pass
    return 120.0


MAV_TYPE_GCS = 6
MAV_AUTOPILOT_INVALID = 8  # GCSs, gimbals, cameras, companions: not a flight controller


def is_flight_controller_heartbeat(hb) -> bool:
    """A HEARTBEAT from a flight controller, not from another GCS, a camera, a
    gimbal or a companion forwarded on the same link (those report autopilot
    MAV_AUTOPILOT_INVALID and base_mode 0, i.e. "disarmed")."""
    if hb is None:
        return False
    if int(getattr(hb, "autopilot", MAV_AUTOPILOT_INVALID)) == MAV_AUTOPILOT_INVALID:
        return False
    return int(getattr(hb, "type", 0)) != MAV_TYPE_GCS


def wait_autopilot_heartbeat(mav, timeout: float, first=None):
    """The first flight-controller HEARTBEAT within `timeout` s, or None.
    `first` is a heartbeat already received (e.g. from wait_heartbeat): used if
    it is the flight controller's."""
    if is_flight_controller_heartbeat(first):
        return first
    deadline = time.time() + max(0.0, float(timeout))
    while True:
        remaining = deadline - time.time()
        if remaining <= 0:
            return None
        hb = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=min(0.5, remaining))
        if is_flight_controller_heartbeat(hb):
            return hb


def is_armed(heartbeat) -> bool:
    return bool(int(getattr(heartbeat, "base_mode", 0)) & MAV_MODE_FLAG_SAFETY_ARMED)


def wait_param(mav, name: str, timeout: float) -> Optional[float]:
    name = name.upper()
    mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode("utf-8"), -1)
    started = time.time()
    while time.time() - started < timeout:
        msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.6)
        if msg is None:
            continue
        pid = msg.param_id
        if isinstance(pid, bytes):
            pid = pid.decode("utf-8", errors="ignore")
        if str(pid).rstrip("\x00").upper() == name:
            return float(msg.param_value)
    return None


def legacy_fence_rally_refusal(autopilot, what: str) -> Optional[str]:
    """The fence and rally bridges speak ArduPilot's FENCE_POINT / RALLY_POINT
    messages and FENCE_* / RALLY_* parameters. PX4 has neither: it stores
    fences and rally points as missions (MAV_MISSION_TYPE_FENCE / _RALLY). The
    error to give, before anything is sent, or None. Matches
    `legacyFenceRally` in server/hal/autopilot-capabilities.json."""
    if autopilot is not None and int(autopilot) == MAV_AUTOPILOT_PX4:
        return (f"{what}: not supported on PX4 by this bridge, which uses ArduPilot's protocol, and PX4 keeps "
                f"{what.lower()} as a mission (MAV_MISSION_TYPE_{'FENCE' if what == 'Geofence' else 'RALLY'}). Nothing was changed.")
    return None


def px4_decode_param(value, param_type):
    """PX4 sends integer parameters byte-wise in PARAM_VALUE.param_value (a float);
    ArduPilot casts them. Integer types are MAV_PARAM_TYPE 1..6."""
    if param_type is not None and 1 <= int(param_type) <= 6:
        return float(struct.unpack("<i", struct.pack("<f", float(value)))[0])
    return float(value)


def px4_encode_param(value, param_type):
    """The float to put in PARAM_SET.param_value for a PX4 parameter of this type."""
    if param_type is not None and 1 <= int(param_type) <= 6:
        return struct.unpack("<f", struct.pack("<i", int(round(float(value)))))[0]
    return float(value)


def set_param_verified(mav, mavutil, name: str, value: float, timeout: float = 3.0, tol: float = 1e-3) -> bool:
    """Set a parameter and confirm the echoed PARAM_VALUE equals the requested value."""
    name = name.upper()
    started = time.time()
    mav.mav.param_set_send(
        mav.target_system,
        mav.target_component,
        name.encode("utf-8"),
        float(value),
        mavutil.mavlink.MAV_PARAM_TYPE_REAL32,
    )
    while time.time() - started < timeout:
        msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.6)
        if msg is None:
            continue
        pid = msg.param_id
        if isinstance(pid, bytes):
            pid = pid.decode("utf-8", errors="ignore")
        if str(pid).rstrip("\x00").upper() == name:
            return abs(float(msg.param_value) - float(value)) <= tol
    return False


# --- MAVLink2 message signing (RI-S9b) ---------------------------------------
#
# Opt-in: set MOUSE_MAVLINK_SIGNING_KEY to 64 hex characters (the 32-byte key)
# or to a passphrase, which is hashed with SHA-256 exactly as MAVProxy's
# `signing setup <passphrase>` does, so both tools derive the same key. With a
# key, every bridge signs what it sends and drops anything from the vehicle
# that is unsigned or signed with another key. The vehicle must hold the same
# key (scripts/mavlink_signing.py provisions it).

SIGNING_KEY_ENV = "MOUSE_MAVLINK_SIGNING_KEY"
SIGNING_EPOCH = 1420070400  # 2015-01-01, the MAVLink signing epoch

# One signing stream per role. ArduPilot rejects a signed message whose
# timestamp is not newer than the last one on the same (sysid, compid, link)
# stream, and keeps only a few streams, so roles get fixed link ids.
LINK_ID_COMMANDS = 0
LINK_ID_TELEMETRY_STREAM = 1
LINK_ID_INSPECTOR = 2


def signing_key_from_env(env=None) -> Optional[bytes]:
    import hashlib
    import re

    raw = str((env if env is not None else os.environ).get(SIGNING_KEY_ENV, "") or "").strip()
    if not raw:
        return None
    if re.fullmatch(r"[0-9a-fA-F]{64}", raw):
        return bytes.fromhex(raw)
    if len(raw) < 12:
        raise ValueError(f"{SIGNING_KEY_ENV} must be 64 hex characters or a passphrase of at least 12 characters")
    return hashlib.sha256(raw.encode("utf-8")).digest()


def signing_timestamp(now: Optional[float] = None) -> int:
    """MAVLink signing timestamp: 10 microsecond units since 2015-01-01."""
    t = time.time() if now is None else now
    return int(max(t - SIGNING_EPOCH, 0) * 100_000)


def apply_signing(mav, key: bytes, link_id: int, clock=time.time) -> None:
    """Sign outgoing messages and reject unsigned/badly signed incoming ones.

    pymavlink only increments the timestamp per message from the value set
    here, so a long-lived process falls behind the wall clock and a later
    process on the same stream would make its messages look like replays. The
    timestamp is pulled up to the wall clock before every send instead.
    """
    mav.setup_signing(key, sign_outgoing=True, allow_unsigned_callback=None, link_id=link_id)
    proto = mav.mav
    original_send = proto.send

    def send(msg, *args, **kwargs):
        proto.signing.timestamp = max(proto.signing.timestamp, signing_timestamp(clock()))
        return original_send(msg, *args, **kwargs)

    proto.send = send

    # PX4 (v1.18 SITL) never moves its signing timestamp with a clock: it adds
    # one per packet sent and jumps forward only when it accepts a newer signed
    # message on that link. Between one-shot bridge runs it falls behind the
    # wall clock, and after a minute pymavlink rejects everything it sends as
    # too old (the 60 s replay window): the bridge hears no heartbeat. When no
    # authenticated heartbeat arrives quickly, catch_up_px4_signing_clock()
    # sends one signed TIMESYNC so PX4 adopts the current time. The replay
    # check itself is unchanged; ArduPilot keeps its timestamp current, so a
    # heartbeat arrives first and nothing extra is sent.
    original_wait = getattr(mav, "wait_heartbeat", None)
    if original_wait is None:
        return

    def wait_heartbeat(blocking=True, timeout=None):
        if timeout is None or timeout <= 2.0:
            return original_wait(blocking=blocking, timeout=timeout)
        start = time.time()
        hb = original_wait(blocking=blocking, timeout=2.0)
        if hb is not None:
            return hb
        catch_up_px4_signing_clock(mav, min(3.0, max(0.5, timeout - 2.0)))
        return original_wait(blocking=blocking, timeout=max(0.1, timeout - (time.time() - start)))

    mav.wait_heartbeat = wait_heartbeat


MAVLINK_MSG_ID_TIMESYNC = 111


def catch_up_px4_signing_clock(mav, timeout: float) -> bool:
    """If the link carries a signed PX4 heartbeat we could not accept, send one
    signed TIMESYNC (a request PX4 only answers) so PX4's signing timestamp
    jumps to ours. The heartbeat is read with signature checking off only to
    learn the autopilot; it is discarded, never returned. True if sent."""
    proto = getattr(mav, "mav", None)
    signing = getattr(proto, "signing", None)
    key = getattr(signing, "secret_key", None)
    if key is None:
        return False
    autopilot = None
    signing.secret_key = None  # parse without checking; nothing parsed here is used as data
    try:
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=max(0.1, deadline - time.time()))
            except Exception:
                continue
            if msg is None:
                continue
            buf = msg.get_msgbuf() if hasattr(msg, "get_msgbuf") else None
            frame_signed = bool(buf is not None and len(buf) > 2 and buf[0] == 0xFD and buf[2] & 0x01)
            if frame_signed and int(getattr(msg, "autopilot", 0)) != 8:  # skip GCS/camera heartbeats
                autopilot = int(msg.autopilot)
                break
    finally:
        signing.secret_key = key
    if autopilot != MAV_AUTOPILOT_PX4:
        return False
    try:
        proto.timesync_send(0, int(time.time() * 1e9))
    except Exception:
        return False
    return True


def open_mavlink(mavutil, conn_str: str, link_id: int = LINK_ID_COMMANDS, env=None):
    """mavutil.mavlink_connection plus signing when a key is configured.

    Signing needs the MAVLink2 dialect from the start: pymavlink only switches
    to MAVLink2 after it sees a MAVLink2 packet, and that switch rebuilds the
    protocol object without the signing state.
    """
    key = signing_key_from_env(env)
    if key is not None and not mavutil.mavlink20():
        os.environ["MAVLINK20"] = "1"
        mavutil.set_dialect(mavutil.current_dialect)
    mav = mavutil.mavlink_connection(conn_str, autoreconnect=False)
    if key is not None:
        apply_signing(mav, key, link_id)
    return mav


def no_heartbeat_message(env=None) -> str:
    """'No heartbeat received', with the likely cause when signing is on."""
    try:
        signing = signing_key_from_env(env) is not None
    except ValueError:
        signing = True
    if signing:
        return ("No heartbeat received (MAVLink signing is on: the vehicle must hold the same key, "
                "see scripts/mavlink_signing.py)")
    return "No heartbeat received"
