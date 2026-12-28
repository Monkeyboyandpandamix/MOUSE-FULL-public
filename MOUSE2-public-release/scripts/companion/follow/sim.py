"""Simulated target for SITL and tests.

A ground target moves on a scripted path (constant heading and speed, with
optional turns), anchored at the vehicle's position when the session starts.
SimDetector projects it into the image through the same camera model used for
geolocation, using the vehicle's live attitude and gimbal state, so the whole
chain (projection -> bbox -> tracker -> geolocation -> estimator -> control) is
exercised. A target outside the image is not detected (tests keeping it in
frame); `occlusions` and `vanish_after_s` remove it on purpose.

`legs` change the target's heading/speed at given times (e.g. walk away, then
walk back); `appearance` is a synthetic colour histogram attached to its
detections; `others` are further simulated people/vehicles (with their own
path, appearance and size) used to check that a different object is never
taken for the lost target.
"""
from __future__ import annotations

import json
import math
import random
from dataclasses import dataclass, field
from typing import Callable, List, Optional, Sequence, Tuple

from .geo import CameraIntrinsics, ne_offset_m, offset_latlon, project_ned_to_pixel
from .tracker import Detection


@dataclass
class SimTargetSpec:
    start_n: float = 25.0  # metres from the vehicle at start
    start_e: float = 0.0
    heading_deg: float = 0.0
    speed_mps: float = 2.0
    turn_rate_dps: float = 0.0
    label: str = "person"
    height_m: float = 1.7
    width_m: float = 0.6
    start_after_s: float = 0.0  # stands still until then
    vanish_after_s: Optional[float] = None
    occlusions: List[Tuple[float, float]] = field(default_factory=list)
    pixel_noise: float = 0.0
    seed: int = 1
    # [[after_s, heading_deg, speed_mps], ...]: from `after_s` (since start_after_s) on
    legs: List[Tuple[float, float, float]] = field(default_factory=list)
    appearance: Optional[List[float]] = None
    appear_after_s: float = 0.0  # not visible before (used for `others`)
    others: List["SimTargetSpec"] = field(default_factory=list)

    @staticmethod
    def from_json(text: str) -> "SimTargetSpec":
        raw = json.loads(text)
        return SimTargetSpec.from_dict(raw, allow_others=True)

    @staticmethod
    def from_dict(raw, allow_others: bool) -> "SimTargetSpec":
        if not isinstance(raw, dict):
            raise ValueError("sim target must be a JSON object")
        allowed = set(SimTargetSpec.__dataclass_fields__)
        unknown = set(raw) - allowed
        if unknown:
            raise ValueError(f"unknown sim target fields: {sorted(unknown)}")
        raw = dict(raw)
        others = raw.pop("others", []) or []
        if others and not allow_others:
            raise ValueError("nested others are not allowed")
        if not isinstance(others, list) or len(others) > 10:
            raise ValueError("others must be a list of at most 10 objects")
        spec = SimTargetSpec(**raw)
        spec.others = [SimTargetSpec.from_dict(o, allow_others=False) for o in others]
        spec.occlusions = [(float(a), float(b)) for a, b in spec.occlusions]
        spec.legs = sorted((float(a), float(h), float(v)) for a, h, v in spec.legs)
        if spec.appearance is not None:
            if not (1 <= len(spec.appearance) <= 512) or any(float(x) < 0 for x in spec.appearance) \
                    or sum(spec.appearance) <= 0:
                raise ValueError("appearance must be a non-negative histogram")
            spec.appearance = [float(x) for x in spec.appearance]
        if not (0 <= spec.speed_mps <= 30 and abs(spec.start_n) <= 1000 and abs(spec.start_e) <= 1000
                and all(0 <= v <= 30 for _, _, v in spec.legs) and len(spec.legs) <= 20):
            raise ValueError("sim target out of range")
        if spec.legs and spec.turn_rate_dps:
            raise ValueError("legs and turn_rate_dps cannot be combined")
        return spec


class SimWorld:
    def __init__(self, spec: SimTargetSpec, anchor_lat: float, anchor_lon: float, t0: float):
        self.spec = spec
        self.anchor = (anchor_lat, anchor_lon)
        self.t0 = t0

    def target_ne(self, t: float) -> Tuple[float, float]:
        return spec_ne(self.spec, t - self.t0)

    def other_ne(self, i: int, t: float) -> Tuple[float, float]:
        return spec_ne(self.spec.others[i], t - self.t0)

    def other_visible(self, i: int, t: float) -> bool:
        return spec_visible(self.spec.others[i], t - self.t0)

    def target_latlon(self, t: float) -> Tuple[float, float]:
        n, e = self.target_ne(t)
        return offset_latlon(self.anchor[0], self.anchor[1], n, e)

    def visible(self, t: float) -> bool:
        return spec_visible(self.spec, t - self.t0)


def spec_visible(s: SimTargetSpec, el: float) -> bool:
    if el < s.appear_after_s:
        return False
    if s.vanish_after_s is not None and el >= s.vanish_after_s:
        return False
    return not any(a <= el < b for a, b in s.occlusions)


def spec_ne(s: SimTargetSpec, elapsed: float) -> Tuple[float, float]:
    """Position (north, east metres from the anchor) `elapsed` s after the start."""
    el = max(0.0, elapsed - s.start_after_s)
    if s.legs:
        n, e = s.start_n, s.start_e
        segs = [(0.0, s.heading_deg, s.speed_mps)] + [leg for leg in s.legs if leg[0] > 0]
        for k, (t0, hdg, spd) in enumerate(segs):
            t1 = segs[k + 1][0] if k + 1 < len(segs) else float("inf")
            dt = max(0.0, min(el, t1) - t0)
            n += spd * dt * math.cos(math.radians(hdg))
            e += spd * dt * math.sin(math.radians(hdg))
            if el <= t1:
                break
        return n, e
    if s.turn_rate_dps == 0:
        h = math.radians(s.heading_deg)
        return s.start_n + s.speed_mps * el * math.cos(h), s.start_e + s.speed_mps * el * math.sin(h)
    # constant-rate turn: integrate analytically
    w = math.radians(s.turn_rate_dps)
    h0 = math.radians(s.heading_deg)
    r = s.speed_mps / w
    return (s.start_n + r * (math.sin(h0 + w * el) - math.sin(h0)),
            s.start_e - r * (math.cos(h0 + w * el) - math.cos(h0)))


class SimDetector:
    """detect(frame, t) -> detections of the simulated target as seen by the camera.

    `camera_state(t)` returns (cam_lat, cam_lon, cam_height_above_ground, r_nc)
    or None when the vehicle state is unknown."""

    name = "sim"

    def __init__(self, world: SimWorld, intr: CameraIntrinsics,
                 camera_state: Callable[[float], Optional[tuple]],
                 distractors: Sequence[Tuple[float, float, str]] = ()):
        self.world = world
        self.intr = intr
        self.camera_state = camera_state
        self.rng = random.Random(world.spec.seed)
        self.distractors = list(distractors)  # (n, e, label) static objects

    def _box(self, cam, n: float, e: float, height_m: float, width_m: float):
        cam_lat, cam_lon, h_agl, r_nc = cam
        cn, ce = ne_offset_m(cam_lat, cam_lon, *offset_latlon(self.world.anchor[0], self.world.anchor[1], n, e))
        foot = project_ned_to_pixel(self.intr, r_nc, (cn, ce, h_agl))
        head = project_ned_to_pixel(self.intr, r_nc, (cn, ce, h_agl - height_m))
        if foot is None or head is None:
            return None
        hpx = abs(foot[1] - head[1])
        wpx = max(2.0, hpx * width_m / height_m)
        x, y = foot[0] - wpx / 2, min(foot[1], head[1])
        if x < 0 or y < 0 or x + wpx > self.intr.width or y + hpx > self.intr.height:
            return None  # (partly) out of frame: not detected
        return x, y, wpx, max(2.0, hpx)

    def detect(self, frame, t: float) -> List[Detection]:
        cam = self.camera_state(t)
        if cam is None:
            return []
        out: List[Detection] = []
        s = self.world.spec
        if self.world.visible(t):
            n, e = self.world.target_ne(t)
            b = self._box(cam, n, e, s.height_m, s.width_m)
            if b is not None:
                x, y, w, h = b
                if s.pixel_noise:
                    x += self.rng.gauss(0, s.pixel_noise)
                    y += self.rng.gauss(0, s.pixel_noise)
                out.append(Detection(x, y, w, h, 0.9, s.label, feature=_feature(s.appearance)))
        for i, o in enumerate(s.others):
            if not self.world.other_visible(i, t):
                continue
            n, e = self.world.other_ne(i, t)
            b = self._box(cam, n, e, o.height_m, o.width_m)
            if b is not None:
                out.append(Detection(*b, 0.9, o.label, feature=_feature(o.appearance)))
        for n, e, label in self.distractors:
            b = self._box(cam, n, e, 1.5, 4.0 if label != "person" else 0.6)
            if b is not None:
                out.append(Detection(*b, 0.8, label))
        return out


def _feature(appearance: Optional[List[float]]) -> Optional[Tuple[float, ...]]:
    if not appearance:
        return None
    tot = sum(appearance)
    return tuple(x / tot for x in appearance)
