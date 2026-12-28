"""Geometry for target following: local frames, rotations, camera rays, ground
intersection (target geolocation) and a target position/velocity estimator.

Pure Python (math only) so it runs on any companion computer, with or without
numpy. Conventions:

- NED: north, east, down (metres), local tangent plane around a reference
  latitude/longitude. Equirectangular approximation: error < 0.1 % within a few
  kilometres, far below detection error at follow ranges (< 300 m).
- Vehicle attitude: aerospace Z-Y-X Euler angles (yaw, pitch, roll), radians,
  yaw 0 = north, positive clockwise seen from above; R_nb maps body FRD
  (forward, right, down) vectors to NED.
- Camera optical frame: x right, y down, z forward (OpenCV). A camera at zero
  angles looks along the body forward axis.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional, Sequence, Tuple

EARTH_RADIUS_M = 6378137.0

Vec3 = Tuple[float, float, float]
Mat3 = Tuple[Vec3, Vec3, Vec3]


# --------------------------------------------------------------------------- frames

def ne_offset_m(lat0: float, lon0: float, lat: float, lon: float) -> Tuple[float, float]:
    """North/east metres of (lat, lon) from (lat0, lon0)."""
    dn = math.radians(lat - lat0) * EARTH_RADIUS_M
    de = math.radians(lon - lon0) * EARTH_RADIUS_M * math.cos(math.radians(lat0))
    return dn, de


def offset_latlon(lat0: float, lon0: float, north_m: float, east_m: float) -> Tuple[float, float]:
    """(lat, lon) of a point north_m/east_m from (lat0, lon0)."""
    lat = lat0 + math.degrees(north_m / EARTH_RADIUS_M)
    lon = lon0 + math.degrees(east_m / (EARTH_RADIUS_M * math.cos(math.radians(lat0))))
    return lat, lon


def horizontal_distance_m(lat0: float, lon0: float, lat1: float, lon1: float) -> float:
    dn, de = ne_offset_m(lat0, lon0, lat1, lon1)
    return math.hypot(dn, de)


def bearing_rad(lat0: float, lon0: float, lat1: float, lon1: float) -> float:
    """Bearing from point 0 to point 1, radians in [-pi, pi], 0 = north."""
    dn, de = ne_offset_m(lat0, lon0, lat1, lon1)
    return math.atan2(de, dn)


def wrap_pi(a: float) -> float:
    return (a + math.pi) % (2 * math.pi) - math.pi


# ------------------------------------------------------------------------ rotations

def _rx(a: float) -> Mat3:
    c, s = math.cos(a), math.sin(a)
    return ((1.0, 0.0, 0.0), (0.0, c, -s), (0.0, s, c))


def _ry(a: float) -> Mat3:
    c, s = math.cos(a), math.sin(a)
    return ((c, 0.0, s), (0.0, 1.0, 0.0), (-s, 0.0, c))


def _rz(a: float) -> Mat3:
    c, s = math.cos(a), math.sin(a)
    return ((c, -s, 0.0), (s, c, 0.0), (0.0, 0.0, 1.0))


def matmul(a: Mat3, b: Mat3) -> Mat3:
    return tuple(  # type: ignore[return-value]
        tuple(sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)) for i in range(3)
    )


def matvec(a: Mat3, v: Sequence[float]) -> Vec3:
    return tuple(sum(a[i][k] * v[k] for k in range(3)) for i in range(3))  # type: ignore[return-value]


def transpose(a: Mat3) -> Mat3:
    return tuple(tuple(a[j][i] for j in range(3)) for i in range(3))  # type: ignore[return-value]


def euler_to_matrix(roll: float, pitch: float, yaw: float) -> Mat3:
    """R = Rz(yaw) Ry(pitch) Rx(roll): body (FRD) -> NED."""
    return matmul(matmul(_rz(yaw), _ry(pitch)), _rx(roll))


def quaternion_to_euler(w: float, x: float, y: float, z: float) -> Tuple[float, float, float]:
    """(roll, pitch, yaw) radians from a unit quaternion (MAVLink w, x, y, z order)."""
    n = math.sqrt(w * w + x * x + y * y + z * z) or 1.0
    w, x, y, z = w / n, x / n, y / n, z / n
    roll = math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y))
    sp = max(-1.0, min(1.0, 2 * (w * y - z * x)))
    pitch = math.asin(sp)
    yaw = math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
    return roll, pitch, yaw


# Optical (x right, y down, z forward) -> camera FRD (forward, right, down).
_OPT_TO_FRD: Mat3 = ((0.0, 0.0, 1.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0))


# --------------------------------------------------------------------------- camera

@dataclass(frozen=True)
class CameraIntrinsics:
    width: int
    height: int
    fx: float
    fy: float
    cx: float
    cy: float

    @staticmethod
    def from_fov(width: int, height: int, hfov_deg: float, vfov_deg: Optional[float] = None) -> "CameraIntrinsics":
        if width <= 0 or height <= 0:
            raise ValueError("image size must be positive")
        if not (1.0 <= hfov_deg <= 179.0):
            raise ValueError("hfov must be between 1 and 179 degrees")
        fx = (width / 2.0) / math.tan(math.radians(hfov_deg) / 2.0)
        if vfov_deg is None:
            fy = fx  # square pixels
        else:
            if not (1.0 <= vfov_deg <= 179.0):
                raise ValueError("vfov must be between 1 and 179 degrees")
            fy = (height / 2.0) / math.tan(math.radians(vfov_deg) / 2.0)
        return CameraIntrinsics(width, height, fx, fy, width / 2.0, height / 2.0)

    def scaled_to(self, width: int, height: int) -> "CameraIntrinsics":
        """Same lens at another resolution (the stream may not be the calibration size)."""
        sx, sy = width / self.width, height / self.height
        return CameraIntrinsics(width, height, self.fx * sx, self.fy * sy, self.cx * sx, self.cy * sy)

    @property
    def vfov_rad(self) -> float:
        return 2.0 * math.atan((self.height / 2.0) / self.fy)

    @property
    def hfov_rad(self) -> float:
        return 2.0 * math.atan((self.width / 2.0) / self.fx)


@dataclass(frozen=True)
class CameraAttitude:
    """Camera orientation as NED Euler angles (radians)."""

    roll: float
    pitch: float
    yaw: float

    def matrix(self) -> Mat3:
        return euler_to_matrix(self.roll, self.pitch, self.yaw)


def camera_attitude_fixed(vehicle_roll: float, vehicle_pitch: float, vehicle_yaw: float,
                          mount_pitch: float, mount_yaw: float = 0.0, mount_roll: float = 0.0) -> Mat3:
    """Camera rigidly mounted on the body at the given angles (no gimbal)."""
    r_nb = euler_to_matrix(vehicle_roll, vehicle_pitch, vehicle_yaw)
    r_bc = euler_to_matrix(mount_roll, mount_pitch, mount_yaw)
    return matmul(r_nb, r_bc)


def camera_attitude_stabilized(vehicle_yaw: float, gimbal_roll: float, gimbal_pitch: float,
                               gimbal_yaw: float, yaw_in_earth_frame: bool) -> Mat3:
    """A stabilized gimbal: roll/pitch relative to the horizon, yaw either
    relative to the vehicle heading (ArduPilot's GIMBAL_DEVICE_ATTITUDE_STATUS
    default, "yaw in body frame") or absolute (GIMBAL_DEVICE_FLAGS_YAW_IN_EARTH_FRAME)."""
    yaw = gimbal_yaw if yaw_in_earth_frame else vehicle_yaw + gimbal_yaw
    return euler_to_matrix(gimbal_roll, gimbal_pitch, yaw)


def pixel_ray_ned(intr: CameraIntrinsics, r_nc: Mat3, u: float, v: float) -> Vec3:
    """Unit ray in NED through pixel (u, v)."""
    d_opt = ((u - intr.cx) / intr.fx, (v - intr.cy) / intr.fy, 1.0)
    d = matvec(r_nc, matvec(_OPT_TO_FRD, d_opt))
    n = math.sqrt(sum(c * c for c in d))
    return (d[0] / n, d[1] / n, d[2] / n)


def project_ned_to_pixel(intr: CameraIntrinsics, r_nc: Mat3, rel_ned: Sequence[float]) -> Optional[Tuple[float, float]]:
    """Pixel of a point at rel_ned (NED metres from the camera); None if behind the camera."""
    d_frd = matvec(transpose(r_nc), rel_ned)
    d_opt = matvec(transpose(_OPT_TO_FRD), d_frd)
    if d_opt[2] <= 1e-6:
        return None
    return intr.fx * d_opt[0] / d_opt[2] + intr.cx, intr.fy * d_opt[1] / d_opt[2] + intr.cy


# --------------------------------------------------------------------- geolocation

@dataclass(frozen=True)
class Geolocation:
    north_m: float  # from the camera position
    east_m: float
    ground_range_m: float
    slant_range_m: float
    depression_rad: float  # angle of the ray below the horizon


def height_above_ground(relative_alt_m: Optional[float], rangefinder_m: Optional[float],
                        r_nb: Optional[Mat3] = None, rangefinder_min_m: float = 0.2,
                        rangefinder_max_m: float = 40.0) -> Tuple[Optional[float], str]:
    """Camera height above the ground under the vehicle, and its source.

    A downward rangefinder (DISTANCE_SENSOR, orientation PITCH_270) measures
    along the body down axis; the vertical height is range * R_nb[2][2]
    (cos of the tilt). Out-of-range readings are ignored. Otherwise the height
    above home is used, which assumes flat ground at the home elevation.
    """
    if rangefinder_m is not None and rangefinder_min_m < rangefinder_m < rangefinder_max_m:
        tilt_cos = r_nb[2][2] if r_nb is not None else 1.0
        if tilt_cos > 0.5:  # less than 60 degrees of tilt
            return rangefinder_m * tilt_cos, "rangefinder"
    if relative_alt_m is not None and math.isfinite(relative_alt_m):
        return relative_alt_m, "relative_alt"
    return None, "none"


def geolocate_pixel(intr: CameraIntrinsics, r_nc: Mat3, u: float, v: float, height_agl_m: float,
                    min_depression_deg: float = 3.0, max_range_m: float = 1000.0,
                    target_height_m: float = 0.0) -> Optional[Geolocation]:
    """Intersect the ray through (u, v) with flat ground `height_agl_m` below the
    camera (or a plane `target_height_m` above the ground). None when the ray is
    at or above the horizon, too shallow to be reliable, or beyond max_range_m."""
    if height_agl_m is None or not math.isfinite(height_agl_m) or height_agl_m <= 0.5:
        return None
    h = height_agl_m - target_height_m
    if h <= 0.1:
        return None
    d = pixel_ray_ned(intr, r_nc, u, v)
    depression = math.asin(max(-1.0, min(1.0, d[2])))
    if depression < math.radians(min_depression_deg):
        return None
    t = h / d[2]
    north, east = d[0] * t, d[1] * t
    ground = math.hypot(north, east)
    if ground > max_range_m:
        return None
    return Geolocation(north, east, ground, t, depression)


# ----------------------------------------------------------------------- estimator

class TargetEstimator:
    """Alpha-beta filter on the target's north/east position (metres from a
    fixed reference), with an outlier gate and a speed cap. Predicts through
    short occlusions."""

    def __init__(self, alpha: float = 0.5, beta: float = 0.15, max_speed_mps: float = 40.0,
                 gate_m: float = 25.0):
        self.alpha = alpha
        self.beta = beta
        self.max_speed = max_speed_mps
        self.gate_m = gate_m
        self.reset()

    def reset(self) -> None:
        self.n = self.e = 0.0
        self.vn = self.ve = 0.0
        self.t: Optional[float] = None
        self.last_meas_t: Optional[float] = None
        self.updates = 0
        self.rejected_in_row = 0

    @property
    def initialised(self) -> bool:
        return self.t is not None

    def predict(self, t: float) -> Tuple[float, float]:
        if self.t is None:
            raise RuntimeError("estimator not initialised")
        dt = max(0.0, t - self.t)
        return self.n + self.vn * dt, self.e + self.ve * dt

    def update(self, t: float, n: float, e: float) -> bool:
        """Returns False when the measurement was rejected as an outlier."""
        if self.t is None:
            self.n, self.e, self.t, self.last_meas_t = n, e, t, t
            self.updates = 1
            return True
        dt = t - self.t
        if dt <= 0:
            return False
        pn, pe = self.n + self.vn * dt, self.e + self.ve * dt
        rn, re = n - pn, e - pe
        gate = self.gate_m + self.max_speed * dt
        if math.hypot(rn, re) > gate:
            self.rejected_in_row += 1
            if self.rejected_in_row < 3:
                return False
            # Three consistent "outliers" in a row: the target really is there
            # (e.g. after a long occlusion). Re-initialise rather than diverge.
            self.reset()
            return self.update(t, n, e)
        self.rejected_in_row = 0
        self.n = pn + self.alpha * rn
        self.e = pe + self.alpha * re
        if self.updates >= 1:
            self.vn += (self.beta / dt) * rn
            self.ve += (self.beta / dt) * re
            sp = math.hypot(self.vn, self.ve)
            if sp > self.max_speed:
                self.vn *= self.max_speed / sp
                self.ve *= self.max_speed / sp
        self.t = t
        self.last_meas_t = t
        self.updates += 1
        return True

    def speed(self) -> float:
        return math.hypot(self.vn, self.ve)
