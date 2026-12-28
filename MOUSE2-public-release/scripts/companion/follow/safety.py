"""Operator leash (visual line of sight) and geofence checks for follow setpoints.

The leash is a cylinder around the operator (or home): no setpoint is ever
sent outside `max_distance_m` horizontally or above `max_altitude_m` (metres
above home). Geofence zones use the server's normalized zone format
(server/services/geofenceEnforcer.ts normalizeZones): inclusion zones must
contain the setpoint, exclusion zones must not, and altitude bands apply.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from typing import List, Optional, Sequence, Tuple

from .geo import ne_offset_m, offset_latlon


@dataclass
class Leash:
    centre_lat: float
    centre_lon: float
    max_distance_m: float = 300.0
    max_altitude_m: float = 100.0
    min_altitude_m: float = 5.0
    margin_m: float = 5.0

    def __post_init__(self):
        if not (20.0 <= self.max_distance_m <= 5000.0):
            raise ValueError("leash distance must be 20-5000 m")
        if not (5.0 <= self.max_altitude_m <= 500.0):
            raise ValueError("leash altitude must be 5-500 m")
        if not (2.0 <= self.min_altitude_m < self.max_altitude_m):
            raise ValueError("minimum follow altitude must be at least 2 m and below the leash altitude")

    def distance(self, lat: float, lon: float) -> float:
        n, e = ne_offset_m(self.centre_lat, self.centre_lon, lat, lon)
        return math.hypot(n, e)

    def clamp(self, lat: float, lon: float, alt: float) -> Tuple[float, float, float, bool]:
        """Nearest point inside the leash (with margin). Returns (lat, lon, alt, clamped)."""
        clamped = False
        r_max = max(1.0, self.max_distance_m - self.margin_m)
        n, e = ne_offset_m(self.centre_lat, self.centre_lon, lat, lon)
        d = math.hypot(n, e)
        if d > r_max:
            n, e = n * r_max / d, e * r_max / d
            lat, lon = offset_latlon(self.centre_lat, self.centre_lon, n, e)
            clamped = True
        a = min(max(alt, self.min_altitude_m), self.max_altitude_m)
        if a != alt:
            clamped = True
        return lat, lon, a, clamped

    def contains(self, lat: float, lon: float, alt: float) -> bool:
        return self.distance(lat, lon) <= self.max_distance_m and alt <= self.max_altitude_m


def _point_in_polygon(lat: float, lon: float, pts: Sequence[Tuple[float, float]]) -> bool:
    inside = False
    j = len(pts) - 1
    for i in range(len(pts)):
        yi, xi = pts[i]
        yj, xj = pts[j]
        if (yi > lat) != (yj > lat):
            x_cross = (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi
            if lon < x_cross:
                inside = not inside
        j = i
    return inside


@dataclass
class Zone:
    kind: str  # inclusion | exclusion
    shape: str  # circle | polygon
    name: str = ""
    center: Optional[Tuple[float, float]] = None
    radius_m: float = 0.0
    points: List[Tuple[float, float]] = field(default_factory=list)
    alt_min: Optional[float] = None
    alt_max: Optional[float] = None

    def contains_horiz(self, lat: float, lon: float) -> bool:
        if self.shape == "circle" and self.center:
            n, e = ne_offset_m(self.center[0], self.center[1], lat, lon)
            return math.hypot(n, e) <= self.radius_m
        if self.shape == "polygon" and len(self.points) >= 3:
            return _point_in_polygon(lat, lon, self.points)
        return False

    def altitude_ok(self, alt: Optional[float]) -> bool:
        if alt is None:
            return True
        if self.alt_min is not None and alt < self.alt_min:
            return False
        if self.alt_max is not None and alt > self.alt_max:
            return False
        return True


def load_zones(path: Optional[str]) -> List[Zone]:
    """Zones from a JSON file written by the server (normalized zone objects).
    Malformed entries are refused rather than skipped: a fence the operator
    drew must not be silently dropped."""
    if not path:
        return []
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, list):
        raise ValueError("fence file must be a JSON array")
    zones: List[Zone] = []
    for i, z in enumerate(raw):
        if not isinstance(z, dict) or z.get("enabled") is False:
            continue
        kind = "exclusion" if str(z.get("kind", "inclusion")).lower() == "exclusion" else "inclusion"
        amin = z.get("altitudeMin")
        amax = z.get("altitudeMax")
        common = dict(kind=kind, name=str(z.get("name", f"zone {i}")),
                      alt_min=float(amin) if isinstance(amin, (int, float)) else None,
                      alt_max=float(amax) if isinstance(amax, (int, float)) else None)
        if z.get("type") == "circle":
            c = z.get("center") or {}
            r = float(z.get("radiusMeters", 0))
            if r <= 0 or not math.isfinite(float(c.get("lat", "nan"))):
                raise ValueError(f"fence zone {i}: invalid circle")
            zones.append(Zone(shape="circle", center=(float(c["lat"]), float(c["lng"])), radius_m=r, **common))
        elif z.get("type") == "polygon":
            pts = [(float(p["lat"]), float(p["lng"])) for p in z.get("points", [])]
            if len(pts) < 3:
                raise ValueError(f"fence zone {i}: polygon needs 3 points")
            zones.append(Zone(shape="polygon", points=pts, **common))
        else:
            raise ValueError(f"fence zone {i}: unknown type")
    return zones


def first_violation(zones: Sequence[Zone], lat: float, lon: float, alt: Optional[float]) -> Optional[Zone]:
    """Same semantics as the server's evaluateZones (RI-S7): inclusion zones
    form a union (inside at least one, within its altitude band); an exclusion
    zone is violated inside it, and within its altitude band if it has one."""
    inclusion = [z for z in zones if z.kind != "exclusion"]
    if inclusion:
        containing = [z for z in inclusion if z.contains_horiz(lat, lon)]
        if not containing:
            return inclusion[0]
        if not any(z.altitude_ok(alt) for z in containing):
            return containing[0]
    for z in zones:
        if z.kind != "exclusion" or not z.contains_horiz(lat, lon):
            continue
        has_band = z.alt_min is not None or z.alt_max is not None
        if has_band and alt is not None and not z.altitude_ok(alt):
            continue  # above/below the no-fly volume
        return z
    return None


def path_violation(zones: Sequence[Zone], lat0: float, lon0: float, lat1: float, lon1: float,
                   alt: Optional[float], step_m: float = 2.0) -> Optional[Zone]:
    """First zone violated anywhere on the straight segment between two points."""
    if not zones:
        return None
    n, e = ne_offset_m(lat0, lon0, lat1, lon1)
    steps = max(1, int(math.hypot(n, e) / step_m))
    for k in range(steps + 1):
        f = k / steps
        la, lo = offset_latlon(lat0, lon0, n * f, e * f)
        z = first_violation(zones, la, lo, alt)
        if z is not None:
            return z
    return None
