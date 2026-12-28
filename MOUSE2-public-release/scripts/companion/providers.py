"""Pose providers for the companion-computer VIO bridge (vio_bridge.py).

A provider turns one camera / VIO system / replay file into Pose samples in a
local North-East-Down frame (metres, radians), body velocity optional. To add a
camera: subclass PoseProvider, implement read(), and register it in PROVIDERS.

Built in:
  t265     Intel RealSense T265 via pyrealsense2 (only if importable)
  mavlink  ODOMETRY / VISION_POSITION_ESTIMATE from another MAVLink source
           (mavros, OpenVINS/VINS/ORB-SLAM ROS bridges, ModalAI, ...) on a
           MAVLink connection string, forwarded to the flight controller
  udp-json one JSON object per UDP datagram, the plug for any vendor SDK:
           {"t":s,"x":N,"y":E,"z":D,"roll":r,"pitch":p,"yaw":y,
            "vx":..,"vy":..,"vz":.. (NED, optional),"quality":0-100|-1,"reset":n}
  replay   CSV with header t,x,y,z,roll,pitch,yaw[,vx,vy,vz,quality,reset]
           (tests, bench checks)
"""
import csv
import json
import math
import socket
import time
from dataclasses import dataclass
from typing import Optional


@dataclass
class Pose:
    t: float                       # sample time, seconds (provider clock)
    x: float                       # north, m
    y: float                       # east, m
    z: float                       # down, m
    roll: float                    # rad
    pitch: float                   # rad
    yaw: float                     # rad
    vx: Optional[float] = None     # north, m/s
    vy: Optional[float] = None     # east, m/s
    vz: Optional[float] = None     # down, m/s
    quality: int = 0               # -1 failed, 0 unknown, 1 worst .. 100 best (ArduPilot convention)
    reset_counter: int = 0         # increments when the VIO re-initialises (position jump)
    pos_var: float = 0.01          # position variance per axis, m^2


class PoseProvider:
    name = "base"

    def read(self, timeout: float = 0.1) -> Optional[Pose]:
        """Next pose, or None if none arrived within timeout. Raise EOFError when finished."""
        raise NotImplementedError

    def close(self):
        pass


# --- quaternion helpers (w, x, y, z) ----------------------------------------

def quat_mul(a, b):
    aw, ax, ay, az = a
    bw, bx, by, bz = b
    return (aw * bw - ax * bx - ay * by - az * bz,
            aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw)


def quat_to_euler(q):
    w, x, y, z = q
    roll = math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y))
    sinp = max(-1.0, min(1.0, 2 * (w * y - z * x)))
    pitch = math.asin(sinp)
    yaw = math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
    return roll, pitch, yaw


def euler_to_quat(roll, pitch, yaw):
    cr, sr = math.cos(roll / 2), math.sin(roll / 2)
    cp, sp = math.cos(pitch / 2), math.sin(pitch / 2)
    cy, sy = math.cos(yaw / 2), math.sin(yaw / 2)
    return (cr * cp * cy + sr * sp * sy,
            sr * cp * cy - cr * sp * sy,
            cr * sp * cy + sr * cp * sy,
            cr * cp * sy - sr * sp * cy)


def rotate_vec(q, v):
    """Rotate vector v by unit quaternion q (body -> earth)."""
    w, x, y, z = q
    vq = (0.0, v[0], v[1], v[2])
    qc = (w, -x, -y, -z)
    r = quat_mul(quat_mul(q, vq), qc)
    return r[1], r[2], r[3]


# --- providers --------------------------------------------------------------

class ReplayProvider(PoseProvider):
    name = "replay"

    def __init__(self, path, realtime=True):
        self.f = open(path, newline="")
        self.rows = csv.DictReader(self.f)
        self.realtime = realtime
        self.t0_file = None
        self.t0_wall = None

    def read(self, timeout=0.1):
        try:
            r = next(self.rows)
        except StopIteration:
            raise EOFError("replay finished")

        def f(k, default=None):
            v = r.get(k)
            return default if v in (None, "") else float(v)

        pose = Pose(t=f("t"), x=f("x"), y=f("y"), z=f("z"), roll=f("roll", 0.0), pitch=f("pitch", 0.0),
                    yaw=f("yaw", 0.0), vx=f("vx"), vy=f("vy"), vz=f("vz"),
                    quality=int(f("quality", 0)), reset_counter=int(f("reset", 0)))
        if self.realtime:
            if self.t0_file is None:
                self.t0_file, self.t0_wall = pose.t, time.monotonic()
            wait = (pose.t - self.t0_file) - (time.monotonic() - self.t0_wall)
            if wait > 0:
                time.sleep(wait)
        return pose

    def close(self):
        self.f.close()


class UdpJsonProvider(PoseProvider):
    name = "udp-json"

    def __init__(self, bind="127.0.0.1:14600"):
        host, port = bind.rsplit(":", 1)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind((host, int(port)))

    def read(self, timeout=0.1):
        self.sock.settimeout(timeout)
        try:
            data, _ = self.sock.recvfrom(4096)
        except socket.timeout:
            return None
        return pose_from_json(data)

    def close(self):
        self.sock.close()


def pose_from_json(data):
    """Parse one udp-json datagram; None if malformed or non-finite."""
    try:
        d = json.loads(data)
        vals = {k: float(d[k]) for k in ("x", "y", "z")}
        for k in ("roll", "pitch", "yaw"):
            vals[k] = float(d.get(k, 0.0))
        vel = {k: (float(d[k]) if d.get(k) is not None else None) for k in ("vx", "vy", "vz")}
    except (ValueError, KeyError, TypeError):
        return None
    if not all(math.isfinite(v) for v in vals.values()):
        return None
    return Pose(t=float(d.get("t", time.time())), **vals, **vel,
                quality=int(d.get("quality", 0)), reset_counter=int(d.get("reset", 0)))


class MavlinkOdometryProvider(PoseProvider):
    """Reads ODOMETRY (LOCAL_FRD/LOCAL_NED pose, BODY_FRD velocity) or VISION_POSITION_ESTIMATE
    from another MAVLink endpoint, e.g. mavros on udpin:0.0.0.0:14555."""
    name = "mavlink"
    MAV_FRAME_LOCAL_NED = 1
    MAV_FRAME_LOCAL_FRD = 20

    def __init__(self, connection):
        from pymavlink import mavutil
        self.m = mavutil.mavlink_connection(connection, autoreconnect=True)

    def read(self, timeout=0.1):
        msg = self.m.recv_match(type=["ODOMETRY", "VISION_POSITION_ESTIMATE"], blocking=True, timeout=timeout)
        return pose_from_mavlink(msg) if msg is not None else None

    def close(self):
        self.m.close()


def pose_from_mavlink(msg):
    t = msg.get_type()
    if t == "VISION_POSITION_ESTIMATE":
        return Pose(t=msg.usec / 1e6, x=msg.x, y=msg.y, z=msg.z, roll=msg.roll, pitch=msg.pitch, yaw=msg.yaw,
                    reset_counter=int(getattr(msg, "reset_counter", 0)))
    if t == "ODOMETRY":
        if msg.frame_id not in (MavlinkOdometryProvider.MAV_FRAME_LOCAL_NED, MavlinkOdometryProvider.MAV_FRAME_LOCAL_FRD):
            return None
        q = tuple(msg.q)
        roll, pitch, yaw = quat_to_euler(q)
        vn, ve, vd = rotate_vec(q, (msg.vx, msg.vy, msg.vz))  # body FRD -> local
        return Pose(t=msg.time_usec / 1e6, x=msg.x, y=msg.y, z=msg.z, roll=roll, pitch=pitch, yaw=yaw,
                    vx=vn, vy=ve, vz=vd, quality=int(getattr(msg, "quality", 0)),
                    reset_counter=int(getattr(msg, "reset_counter", 0)))
    return None


def mat_to_quat(m):
    """Unit quaternion (w, x, y, z) of a 3x3 rotation matrix (rows)."""
    tr = m[0][0] + m[1][1] + m[2][2]
    if tr > 0:
        s = math.sqrt(tr + 1.0) * 2
        return (0.25 * s, (m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s)
    if m[0][0] > m[1][1] and m[0][0] > m[2][2]:
        s = math.sqrt(1.0 + m[0][0] - m[1][1] - m[2][2]) * 2
        return ((m[2][1] - m[1][2]) / s, 0.25 * s, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s)
    if m[1][1] > m[2][2]:
        s = math.sqrt(1.0 + m[1][1] - m[0][0] - m[2][2]) * 2
        return ((m[0][2] - m[2][0]) / s, (m[0][1] + m[1][0]) / s, 0.25 * s, (m[1][2] + m[2][1]) / s)
    s = math.sqrt(1.0 + m[2][2] - m[0][0] - m[1][1]) * 2
    return ((m[1][0] - m[0][1]) / s, (m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, 0.25 * s)


# T265 reference frame: x right, y up, z backward (camera looking forward).
T265_TO_NED_Q = mat_to_quat(((0, 0, -1), (1, 0, 0), (0, -1, 0)))
def t265_to_ned(px, py, pz, qw, qx, qy, qz):
    """T265 pose (camera forward, upright mount) -> NED position and body attitude."""
    north, east, down = -pz, px, -py
    # Rotation from the T265 frame to NED (N = -z, E = x, D = -y), applied on
    # both sides so the body attitude is expressed as body-FRD in NED.
    r = T265_TO_NED_Q
    rc = (r[0], -r[1], -r[2], -r[3])
    q = quat_mul(quat_mul(r, (qw, qx, qy, qz)), rc)
    return (north, east, down), quat_to_euler(q)


class T265Provider(PoseProvider):
    name = "t265"
    CONFIDENCE_TO_QUALITY = {0: -1, 1: 33, 2: 66, 3: 100}

    def __init__(self, _arg=None):
        import pyrealsense2 as rs  # noqa: F401 - only on a companion with the SDK
        self.rs = rs
        self.pipe = rs.pipeline()
        cfg = rs.config()
        cfg.enable_stream(rs.stream.pose)
        self.pipe.start(cfg)

    def read(self, timeout=0.1):
        frames = self.pipe.poll_for_frames()
        if not frames:
            time.sleep(min(timeout, 0.005))
            return None
        pf = frames.get_pose_frame()
        if not pf:
            return None
        d = pf.get_pose_data()
        (n, e, dn), (roll, pitch, yaw) = t265_to_ned(d.translation.x, d.translation.y, d.translation.z,
                                                     d.rotation.w, d.rotation.x, d.rotation.y, d.rotation.z)
        v = d.velocity
        return Pose(t=pf.get_timestamp() / 1000.0, x=n, y=e, z=dn, roll=roll, pitch=pitch, yaw=yaw,
                    vx=-v.z, vy=v.x, vz=-v.y, quality=self.CONFIDENCE_TO_QUALITY.get(int(d.tracker_confidence), 0))

    def close(self):
        self.pipe.stop()


PROVIDERS = {
    "replay": ReplayProvider,
    "udp-json": UdpJsonProvider,
    "mavlink": MavlinkOdometryProvider,
    "t265": T265Provider,
}


def available_providers():
    """Providers usable on this machine (t265 only with pyrealsense2)."""
    out = ["replay", "udp-json", "mavlink"]
    try:
        import pyrealsense2  # noqa: F401
        out.append("t265")
    except Exception:  # noqa: BLE001
        pass
    return out
