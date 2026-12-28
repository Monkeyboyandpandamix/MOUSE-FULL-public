"""Detections -> tracked, selected, geolocated target estimate.

Re-acquisition rule (the *same* target, never just any object of its class):
once the locked target has not been measured for `continuity_s` (0.5 s), a
track is only accepted as the target again (a new track, or the tracker
re-attaching the old track id after a gap) when ALL of these hold:

  1. category: same category as the target (person / vehicle);
  2. confirmed: seen in at least 3 frames and visible now (not predicted);
  3. position: its ground position is within a gate of where the target can
     be: distance to the segment from the last estimated position to the
     prediction (velocity x min(gap, predict horizon)) <= min(cap,
     base + speed x gap), base 6 m, speed max(3 m/s person | 15 m/s vehicle,
     1.5 x the target's last speed), cap 30 m person | 80 m vehicle;
  4. size: when both are known, its estimated physical height is within
     0.65-1.55 x the target's;
  5. appearance: when both are known (colour histogram of the box), the
     Bhattacharyya similarity to the target's is >= 0.75.

The nearest passing candidate wins. Anything else is rejected (counted in
`identity`), and the target stays lost: a different person who walks into
view is not followed, and nothing re-acquires outside the gate. An operator
selection (`select_track` / `select_point`) always overrides this.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional, Sequence, Tuple

from .controller import TargetEstimate
from .geo import (CameraIntrinsics, TargetEstimator, camera_attitude_fixed, camera_attitude_stabilized,
                  euler_to_matrix, geolocate_pixel, height_above_ground, ne_offset_m, offset_latlon)
from .tracker import (Detection, MultiObjectTracker, Track, blend_feature, class_allowed, feature_similarity,
                      label_category)

CONTINUITY_S = 0.5
GATE_BASE_M = 6.0
GATE_SPEED = {"person": 3.0, "vehicle": 15.0}
GATE_CAP_M = {"person": 30.0, "vehicle": 80.0}
SIZE_RATIO = (0.65, 1.55)
MIN_SIMILARITY = 0.75
PREDICT_HORIZON_S = 5.0


def appearance_feature(img, det: Detection, bins: int = 4) -> Optional[Tuple[float, ...]]:
    """Colour histogram (bins^3, normalized) of the inner part of a box in a BGR
    image (numpy array). None when there is no image or numpy is missing."""
    if img is None:
        return None
    try:
        import numpy as np  # noqa: WPS433 - optional
    except ImportError:
        return None
    try:
        h, w = img.shape[:2]
        x0 = int(max(0, det.x + 0.2 * det.w)); x1 = int(min(w, det.x + 0.8 * det.w))
        y0 = int(max(0, det.y + 0.15 * det.h)); y1 = int(min(h, det.y + 0.85 * det.h))
        if x1 - x0 < 2 or y1 - y0 < 2 or img.ndim != 3 or img.shape[2] < 3:
            return None
        sy, sx = max(1, (y1 - y0) // 48), max(1, (x1 - x0) // 24)
        crop = img[y0:y1:sy, x0:x1:sx, :3].astype(np.int32) * bins // 256
        idx = crop[..., 0] * bins * bins + crop[..., 1] * bins + crop[..., 2]
        hist = np.bincount(idx.ravel(), minlength=bins ** 3).astype(float)
        tot = hist.sum()
        if tot <= 0:
            return None
        return tuple(float(v) for v in hist / tot)
    except Exception:  # noqa: BLE001 - appearance is optional
        return None


@dataclass
class GimbalState:
    roll: float
    pitch: float
    yaw: float
    yaw_in_earth_frame: bool
    t: float


@dataclass
class PoseSnapshot:
    lat: float
    lon: float
    rel_alt: float
    roll: float
    pitch: float
    yaw: float
    rangefinder_m: Optional[float] = None


class Perception:
    def __init__(self, intr: CameraIntrinsics, ref_lat: float, ref_lon: float,
                 target_class: str = "any", target_id: Optional[int] = None,
                 mount_pitch_deg: float = -45.0, mount_yaw_deg: float = 0.0,
                 aim: str = "bottom", tracker: Optional[MultiObjectTracker] = None,
                 estimator: Optional[TargetEstimator] = None, gimbal_timeout_s: float = 1.0,
                 predict_horizon_s: float = PREDICT_HORIZON_S):
        self.intr = intr
        self.ref = (ref_lat, ref_lon)
        self.target_class = target_class
        self.wanted_id = target_id
        self.mount = (math.radians(mount_pitch_deg), math.radians(mount_yaw_deg))
        if aim not in ("bottom", "center"):
            raise ValueError("aim must be bottom or center")
        self.aim = aim
        self.tracker = tracker or MultiObjectTracker()
        self.est = estimator or TargetEstimator()
        self.gimbal_timeout_s = gimbal_timeout_s
        self.category: Optional[str] = None
        self.label = ""
        self.confidence = 0.0
        self.last_geo_source = "none"
        self.last_tracks: Sequence[Track] = []
        self.predict_horizon_s = predict_horizon_s
        # identity of the locked target, learned while it is tracked
        self.ref_size_m: Optional[float] = None
        self.ref_feature: Optional[Tuple[float, ...]] = None
        self.identity = {"reacquired": 0, "rejected": 0, "lastReject": "", "rejectedBy": {}}

    # ----------------------------------------------------------- operator

    def select_track(self, track_id: int) -> bool:
        tr = self.tracker.tracks.get(track_id)
        if tr is None:
            return False
        self._lock(tr)
        return True

    def select_point(self, x_norm: float, y_norm: float) -> Optional[int]:
        tr = self.tracker.select_at_point(x_norm, y_norm)
        if tr is None:
            return None
        self._lock(tr)
        return tr.id

    def _lock(self, tr: Track) -> None:
        """A new target (first lock or operator choice): forget the old identity."""
        self.tracker.lock(tr.id)
        self.est.reset()
        self.category = tr.category
        self.wanted_id = None
        self.ref_size_m = None
        self.ref_feature = tr.feature

    # ------------------------------------------------------------ geometry

    def camera_matrix(self, pose: PoseSnapshot, gimbal: Optional[GimbalState], now: float):
        if gimbal is not None and now - gimbal.t <= self.gimbal_timeout_s:
            return camera_attitude_stabilized(pose.yaw, gimbal.roll, gimbal.pitch, gimbal.yaw, gimbal.yaw_in_earth_frame)
        return camera_attitude_fixed(pose.roll, pose.pitch, pose.yaw, self.mount[0], self.mount[1])

    def geolocate_track(self, tr: Track, pose: PoseSnapshot, gimbal: Optional[GimbalState], now: float,
                        frame_size: Tuple[int, int]) -> Optional[Tuple[float, float]]:
        m = self.measure_track(tr, pose, gimbal, now, frame_size)
        return None if m is None else (m[0], m[1])

    def measure_track(self, tr: Track, pose: PoseSnapshot, gimbal: Optional[GimbalState], now: float,
                      frame_size: Tuple[int, int]) -> Optional[Tuple[float, float, Optional[float]]]:
        """(lat, lon, physical height in metres or None) of a track's ground point."""
        intr = self.intr
        if (intr.width, intr.height) != tuple(frame_size):
            intr = intr.scaled_to(*frame_size)
        u = tr.cx
        v = tr.y + tr.h if self.aim == "bottom" else tr.cy
        r_nb = euler_to_matrix(pose.roll, pose.pitch, pose.yaw)
        h, src = height_above_ground(pose.rel_alt, pose.rangefinder_m, r_nb)
        self.last_geo_source = src
        if h is None:
            return None
        g = geolocate_pixel(intr, self.camera_matrix(pose, gimbal, now), u, v, h)
        if g is None:
            return None
        lat, lon = offset_latlon(pose.lat, pose.lon, g.north_m, g.east_m)
        size = None
        dep = g.depression_rad
        if self.aim == "bottom" and math.radians(5) < dep < math.radians(70) and tr.h > 4:
            # a vertical object of height H at slant range s spans ~ fy * H * cos(dep) / s pixels
            size = tr.h * g.slant_range_m / (intr.fy * math.cos(dep))
        return lat, lon, size

    # --------------------------------------------------------------- step

    def gap_s(self, now: float) -> float:
        """Time since the target was last measured (0 before the first lock)."""
        if not self.est.initialised or self.est.last_meas_t is None:
            return 0.0
        return max(0.0, now - self.est.last_meas_t)

    def process(self, now: float, detections: Sequence[Detection], frame_size: Tuple[int, int],
                pose: Optional[PoseSnapshot], gimbal: Optional[GimbalState]) -> Optional[TargetEstimate]:
        w, h = frame_size
        dets = [d for d in detections if class_allowed(d.label, "any") or class_allowed(d.label, self.target_class)]
        self.last_tracks = self.tracker.update(dets, now, w, h)
        locked = self.tracker.locked()

        if locked is None and self.wanted_id is not None and self.wanted_id in self.tracker.tracks:
            self._lock(self.tracker.tracks[self.wanted_id])
            locked = self.tracker.locked()
        meas = None
        if (locked is not None and not locked.predicted and pose is not None and self.est.initialised
                and self.gap_s(now) > CONTINUITY_S):
            # The tracker re-attached the target's id after a gap: in pixel space
            # that can be anyone who appeared where the box was predicted, so the
            # same identity check as for a new track applies.
            meas = self.measure_track(locked, pose, gimbal, now, frame_size)
            ok, why = self.same_target(locked, meas, now)
            if ok:
                self.identity["reacquired"] += 1
            else:
                self._reject(why)
                self.tracker.lock(None)
                locked, meas = None, None
        if locked is None and pose is not None:
            locked = self._reacquire(now, pose, gimbal, frame_size)
            if locked is not None:
                meas = None  # measured below
        if locked is None and self.wanted_id is None and not self.est.initialised:
            cand = self.tracker.select_nearest_centre(self.target_class)
            if cand is not None:
                self._lock(cand)
                locked = cand

        if locked is not None and not locked.predicted and pose is not None:
            m = meas or self.measure_track(locked, pose, gimbal, now, frame_size)
            if m is not None:
                n, e = ne_offset_m(self.ref[0], self.ref[1], m[0], m[1])
                if self.gap_s(now) > self.predict_horizon_s:
                    # Re-acquired after a long gap: the old velocity says nothing
                    # about where it is now (it may have turned round); start the
                    # filter afresh at the measurement instead of blending it with
                    # a prediction extrapolated over the whole gap.
                    self.est.reset()
                if self.est.update(now, n, e):
                    self._learn_identity(locked, m[2])
            self.label = locked.label
            self.confidence = locked.smoothed_confidence

        return self.estimate(now)

    def _learn_identity(self, tr: Track, size_m: Optional[float]) -> None:
        if size_m is not None and 0.2 < size_m < 30.0:
            self.ref_size_m = size_m if self.ref_size_m is None else 0.8 * self.ref_size_m + 0.2 * size_m
        if tr.feature is not None:
            self.ref_feature = blend_feature(self.ref_feature, tr.feature, 0.1)

    def _reject(self, why: str) -> None:
        self.identity["rejected"] += 1
        self.identity["lastReject"] = why
        key = why.split(" ")[0]
        self.identity["rejectedBy"][key] = self.identity["rejectedBy"].get(key, 0) + 1

    def estimate(self, now: float) -> Optional[TargetEstimate]:
        """Current (predicted) target estimate; age_s is the time since the last
        measurement. The prediction stops `predict_horizon_s` after the last
        measurement, so a long-lost target is not extrapolated far away."""
        if not self.est.initialised:
            return None
        last = self.est.last_meas_t or now
        pn, pe = self.est.predict(min(now, last + self.predict_horizon_s))
        lat, lon = offset_latlon(self.ref[0], self.ref[1], pn, pe)
        age = now - last
        locked = self.tracker.locked()
        return TargetEstimate(lat, lon, self.est.vn, self.est.ve, age,
                              locked.id if locked else None, self.label, self.confidence)

    def gate_radius_m(self, gap: float) -> float:
        cat = self.category if self.category in GATE_SPEED else "vehicle"
        speed = max(GATE_SPEED[cat], 1.5 * self.est.speed())
        return min(GATE_CAP_M[cat], GATE_BASE_M + speed * max(0.0, gap))

    def same_target(self, tr: Track, meas: Optional[Tuple[float, float, Optional[float]]],
                    now: float) -> Tuple[bool, str]:
        """The re-acquisition rule (module docstring). Returns (accepted, reason)."""
        if self.category is None or not self.est.initialised:
            return False, "no_target_identity"
        if label_category(tr.label) != self.category:
            return False, "class"
        if tr.predicted or tr.frames_seen < 3:
            return False, "unconfirmed"
        if meas is None:
            return False, "no_position"
        gap = self.gap_s(now)
        # segment from the last estimate to the (bounded) prediction
        an, ae = self.est.n, self.est.e
        bn, be = self.est.predict(min(now, (self.est.t or now) + min(gap, self.predict_horizon_s)))
        n, e = ne_offset_m(self.ref[0], self.ref[1], meas[0], meas[1])
        dn, de = bn - an, be - ae
        seg2 = dn * dn + de * de
        u = 0.0 if seg2 < 1e-9 else max(0.0, min(1.0, ((n - an) * dn + (e - ae) * de) / seg2))
        d = math.hypot(n - (an + u * dn), e - (ae + u * de))
        if d > self.gate_radius_m(gap):
            return False, f"position ({d:.0f} m from the track)"
        if self.ref_size_m is not None and meas[2] is not None:
            r = meas[2] / self.ref_size_m
            if not (SIZE_RATIO[0] <= r <= SIZE_RATIO[1]):
                return False, f"size ({meas[2]:.1f} m vs {self.ref_size_m:.1f} m)"
        sim = feature_similarity(self.ref_feature, tr.feature)
        if sim is not None and sim < MIN_SIMILARITY:
            return False, f"appearance ({sim:.2f})"
        return True, "ok"

    def _reacquire(self, now, pose, gimbal, frame_size) -> Optional[Track]:
        """After the locked track is gone: the nearest visible track that passes
        the identity rule. Rejections are counted once per track id."""
        if not self.est.initialised or self.category is None:
            return None
        best, best_d = None, float("inf")
        pn, pe = self.est.predict(min(now, (self.est.last_meas_t or now) + self.predict_horizon_s))
        for tr in self.tracker.visible():
            if tr.frames_seen < 3 or label_category(tr.label) != self.category:
                continue
            meas = self.measure_track(tr, pose, gimbal, now, frame_size)
            ok, why = self.same_target(tr, meas, now)
            if not ok:
                if tr.rejected_reason != why.split(" ")[0]:
                    tr.rejected_reason = why.split(" ")[0]
                    self._reject(why)
                continue
            n, e = ne_offset_m(self.ref[0], self.ref[1], meas[0], meas[1])
            d = math.hypot(n - pn, e - pe)
            if d < best_d:
                best, best_d = tr, d
        if best is not None:
            self.tracker.lock(best.id)
            self.identity["reacquired"] += 1
        return best
