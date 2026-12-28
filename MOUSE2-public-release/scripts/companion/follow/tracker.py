"""Multi-object tracker with stable IDs and occlusion prediction.

A time-based port of the browser tracker in client TrackingPanel.tsx
(IoU + centre distance + size + class score, greedy best-first assignment,
smoothed confidence, constant-velocity prediction while a track is unseen).
Velocities are in pixels per second, so it behaves the same at any frame rate.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

PERSON_LABELS = {"person", "pedestrian", "people", "rider"}
VEHICLE_LABELS = {"car", "truck", "bus", "motorcycle", "motorbike", "bicycle", "van", "vehicle", "boat", "train"}

# COCO-80 class names, index = YOLO/COCO class id.
COCO80 = [
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light",
    "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
    "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
    "skis", "snowboard", "sports ball", "kite", "baseball bat", "baseball glove", "skateboard", "surfboard",
    "tennis racket", "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
    "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
    "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote", "keyboard",
    "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator", "book", "clock", "vase", "scissors",
    "teddy bear", "hair drier", "toothbrush",
]


def label_category(label: str) -> str:
    lab = (label or "").strip().lower()
    if lab in PERSON_LABELS:
        return "person"
    if lab in VEHICLE_LABELS:
        return "vehicle"
    return "other"


def class_allowed(label: str, wanted: str) -> bool:
    """wanted: 'person', 'vehicle', 'any' (person or vehicle) or an exact label."""
    cat = label_category(label)
    w = (wanted or "any").strip().lower()
    if w == "any":
        return cat in ("person", "vehicle")
    if w in ("person", "vehicle"):
        return cat == w
    return (label or "").strip().lower() == w


@dataclass
class Detection:
    """Axis-aligned box in pixels: x, y = top-left corner."""

    x: float
    y: float
    w: float
    h: float
    confidence: float
    label: str
    # Optional appearance descriptor (normalized colour histogram, see
    # perception.appearance_feature); used only to check a re-acquired target.
    feature: Optional[Tuple[float, ...]] = None

    @property
    def cx(self) -> float:
        return self.x + self.w / 2.0

    @property
    def cy(self) -> float:
        return self.y + self.h / 2.0


@dataclass
class Track:
    id: int
    label: str
    x: float
    y: float
    w: float
    h: float
    confidence: float
    smoothed_confidence: float
    vx: float = 0.0  # px/s of the box centre
    vy: float = 0.0
    frames_seen: int = 1
    last_seen: float = 0.0
    last_update: float = 0.0
    predicted: bool = False
    feature: Optional[Tuple[float, ...]] = None  # smoothed appearance descriptor
    rejected_reason: str = ""  # last re-acquisition rejection (perception.same_target)

    @property
    def cx(self) -> float:
        return self.x + self.w / 2.0

    @property
    def cy(self) -> float:
        return self.y + self.h / 2.0

    @property
    def category(self) -> str:
        return label_category(self.label)

    def as_dict(self, frame_w: int, frame_h: int) -> dict:
        fw, fh = max(1, frame_w), max(1, frame_h)
        return {
            "id": self.id,
            "label": self.label,
            "category": self.category,
            "confidence": round(self.smoothed_confidence, 3),
            "bbox": [round(self.x / fw, 4), round(self.y / fh, 4), round(self.w / fw, 4), round(self.h / fh, 4)],
            "predicted": self.predicted,
            "framesSeen": self.frames_seen,
        }


def blend_feature(old: Optional[Tuple[float, ...]], new: Tuple[float, ...], a: float) -> Tuple[float, ...]:
    """Exponential moving average of two normalized histograms (renormalized)."""
    if old is None or len(old) != len(new):
        return tuple(new)
    out = [(1 - a) * o + a * n for o, n in zip(old, new)]
    tot = sum(out) or 1.0
    return tuple(v / tot for v in out)


def feature_similarity(a: Optional[Sequence[float]], b: Optional[Sequence[float]]) -> Optional[float]:
    """Bhattacharyya coefficient of two normalized histograms: 1 = identical, 0 = disjoint.
    None when either is missing or they are not comparable."""
    if a is None or b is None or len(a) != len(b) or not a:
        return None
    sa, sb = sum(a), sum(b)
    if sa <= 0 or sb <= 0:
        return None
    return sum(math.sqrt(max(0.0, x / sa) * max(0.0, y / sb)) for x, y in zip(a, b))


def iou(a: Tuple[float, float, float, float], b: Tuple[float, float, float, float]) -> float:
    ax2, ay2 = a[0] + a[2], a[1] + a[3]
    bx2, by2 = b[0] + b[2], b[1] + b[3]
    iw = max(0.0, min(ax2, bx2) - max(a[0], b[0]))
    ih = max(0.0, min(ay2, by2) - max(a[1], b[1]))
    inter = iw * ih
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


class MultiObjectTracker:
    def __init__(self, match_threshold: float = 0.28, max_missing_s: float = 1.2,
                 locked_max_missing_s: float = 2.5, velocity_smoothing: float = 0.6,
                 confidence_smoothing: float = 0.7, min_new_confidence: float = 0.3,
                 centre_scale_px: Optional[float] = None):
        self.match_threshold = match_threshold
        self.max_missing_s = max_missing_s
        self.locked_max_missing_s = locked_max_missing_s
        self.velocity_smoothing = velocity_smoothing
        self.confidence_smoothing = confidence_smoothing
        self.min_new_confidence = min_new_confidence
        self.centre_scale_px = centre_scale_px
        self.tracks: Dict[int, Track] = {}
        self.locked_id: Optional[int] = None
        self._next_id = 1
        self.frame_w = 640
        self.frame_h = 480

    def _score(self, tr: Track, det: Detection, t: float) -> float:
        dt = max(0.0, t - tr.last_update)
        pcx, pcy = tr.cx + tr.vx * dt, tr.cy + tr.vy * dt
        pbox = (pcx - tr.w / 2, pcy - tr.h / 2, tr.w, tr.h)
        i = iou((det.x, det.y, det.w, det.h), pbox)
        scale = self.centre_scale_px or 0.35 * math.hypot(self.frame_w, self.frame_h)
        centre = max(0.0, 1.0 - math.hypot(det.cx - pcx, det.cy - pcy) / scale)
        da, ta = det.w * det.h, max(1.0, tr.w * tr.h)
        size = min(da, ta) / max(da, ta) if da > 0 else 0.0
        same = det.label == tr.label or (label_category(det.label) == tr.category and tr.category != "other")
        return i * 0.45 + centre * 0.3 + size * 0.2 + (1.0 if same else 0.5) * 0.05

    def update(self, detections: Sequence[Detection], t: float, frame_w: Optional[int] = None,
               frame_h: Optional[int] = None) -> List[Track]:
        if frame_w:
            self.frame_w = frame_w
        if frame_h:
            self.frame_h = frame_h
        scores = []
        for tid, tr in self.tracks.items():
            for di, det in enumerate(detections):
                s = self._score(tr, det, t)
                if s > self.match_threshold:
                    scores.append((s, tid, di))
        scores.sort(key=lambda x: -x[0])
        used_t, used_d = set(), set()
        for s, tid, di in scores:
            if tid in used_t or di in used_d:
                continue
            used_t.add(tid)
            used_d.add(di)
            tr, det = self.tracks[tid], detections[di]
            dt = t - tr.last_update
            if dt > 1e-3:
                ivx, ivy = (det.cx - tr.cx) / dt, (det.cy - tr.cy) / dt
                a = self.velocity_smoothing
                tr.vx = a * tr.vx + (1 - a) * ivx if tr.frames_seen > 1 else ivx
                tr.vy = a * tr.vy + (1 - a) * ivy if tr.frames_seen > 1 else ivy
            tr.x, tr.y, tr.w, tr.h = det.x, det.y, det.w, det.h
            tr.label = det.label
            tr.confidence = det.confidence
            if det.feature is not None:
                # after a gap the box may hold someone else: start the descriptor afresh
                tr.feature = det.feature if tr.predicted else blend_feature(tr.feature, det.feature, 0.3)
            c = self.confidence_smoothing
            tr.smoothed_confidence = c * tr.smoothed_confidence + (1 - c) * det.confidence
            tr.frames_seen += 1
            tr.last_seen = t
            tr.last_update = t
            tr.predicted = False
        for di, det in enumerate(detections):
            if di in used_d or det.confidence < self.min_new_confidence:
                continue
            tid = self._next_id
            self._next_id += 1
            self.tracks[tid] = Track(tid, det.label, det.x, det.y, det.w, det.h, det.confidence,
                                     det.confidence, last_seen=t, last_update=t, feature=det.feature)
        for tid in list(self.tracks):
            if tid in used_t:
                continue
            tr = self.tracks[tid]
            if tr.last_seen == t:
                continue  # created this frame
            limit = self.locked_max_missing_s if tid == self.locked_id else self.max_missing_s
            if t - tr.last_seen > limit:
                del self.tracks[tid]
                continue
            # Constant-velocity prediction through the occlusion.
            dt = max(0.0, t - tr.last_update)
            tr.x += tr.vx * dt
            tr.y += tr.vy * dt
            tr.last_update = t
            tr.smoothed_confidence *= 0.95 if tid == self.locked_id else 0.88
            tr.predicted = True
        return list(self.tracks.values())

    # -------------------------------------------------------------- selection

    def lock(self, track_id: Optional[int]) -> bool:
        if track_id is None:
            self.locked_id = None
            return True
        if track_id in self.tracks:
            self.locked_id = track_id
            return True
        return False

    def locked(self) -> Optional[Track]:
        return self.tracks.get(self.locked_id) if self.locked_id is not None else None

    def select_nearest_centre(self, wanted: str = "any", min_frames: int = 3) -> Optional[Track]:
        """Best candidate of the wanted class: confirmed, observed now, nearest the image centre."""
        cands = [tr for tr in self.tracks.values()
                 if not tr.predicted and tr.frames_seen >= min_frames and class_allowed(tr.label, wanted)]
        if not cands:
            return None
        cx, cy = self.frame_w / 2.0, self.frame_h / 2.0
        return min(cands, key=lambda tr: math.hypot(tr.cx - cx, tr.cy - cy))

    def select_at_point(self, x_norm: float, y_norm: float) -> Optional[Track]:
        """Operator click (normalized 0..1 image coordinates): the smallest box containing it."""
        px, py = x_norm * self.frame_w, y_norm * self.frame_h
        hits = [tr for tr in self.tracks.values() if tr.x <= px <= tr.x + tr.w and tr.y <= py <= tr.y + tr.h]
        if not hits:
            return None
        return min(hits, key=lambda tr: tr.w * tr.h)

    def visible(self) -> Iterable[Track]:
        return (tr for tr in self.tracks.values() if not tr.predicted)
