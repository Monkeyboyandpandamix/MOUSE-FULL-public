"""Camera sources.

  opencv     cv2.VideoCapture: a device index ("0"), a device path
             (/dev/video0), a network stream (rtsp://, http(s)://, udp://,
             rtp://, tcp://) or a GStreamer pipeline ("gst:<pipeline> ! appsink",
             e.g. a Raspberry Pi CSI camera via libcamerasrc or a Jetson CSI
             camera via nvarguscamerasrc). cv2 is imported lazily.
  synthetic  no image; yields timestamps at a fixed rate (for the sim/replay
             detectors, tests and SITL).

A source that stops delivering frames is reported by `last_frame_age()`; the
follow loop treats that as video loss.
"""
from __future__ import annotations

import importlib
import re
import threading
import time
from typing import Optional, Tuple

NETWORK_SCHEMES = ("rtsp://", "rtsps://", "http://", "https://", "udp://", "rtp://", "tcp://", "srt://")
# A GStreamer pipeline may only end in appsink: other sinks (filesink,
# multifilesink, udpsink, ...) would let a caller write files or send video
# elsewhere from the companion computer.
_SINK_RE = re.compile(r"\b([a-z0-9_]*sink)\b", re.IGNORECASE)


class CameraError(RuntimeError):
    pass


def validate_source(spec: str) -> Tuple[str, str]:
    """(kind, value) for a camera spec, or CameraError. kind: index|device|url|gst|synthetic."""
    s = (spec or "").strip()
    if not s:
        raise CameraError("camera source is empty")
    if len(s) > 1024 or any(ord(c) < 32 for c in s):
        raise CameraError("camera source is too long or has control characters")
    if s in ("synthetic", "sim"):
        return "synthetic", s
    if re.fullmatch(r"\d{1,2}", s):
        return "index", s
    if re.fullmatch(r"/dev/video\d{1,2}", s):
        return "device", s
    if s.lower().startswith(NETWORK_SCHEMES):
        return "url", s
    if s.lower().startswith("gst:"):
        pipe = s[4:].strip()
        sinks = {m.lower() for m in _SINK_RE.findall(pipe)}
        if sinks != {"appsink"}:
            raise CameraError("a GStreamer pipeline must end in appsink and use no other sink")
        return "gst", pipe
    raise CameraError("unsupported camera source (use an index, /dev/videoN, a stream URL or gst:<pipeline>)")


class SyntheticSource:
    """Yields (t, None) at `fps`; never fails unless `stall_after` seconds pass (tests video loss)."""

    def __init__(self, fps: float = 10.0, width: int = 1280, height: int = 720, stall_after: Optional[float] = None,
                 clock=time.monotonic):
        self.period = 1.0 / max(0.5, fps)
        self.width, self.height = width, height
        self.clock = clock
        self.t0 = clock()
        self.stall_after = stall_after
        self._last = None

    def read(self):
        now = self.clock()
        if self.stall_after is not None and now - self.t0 > self.stall_after:
            return None
        self._last = now
        return now, None

    def last_frame_age(self) -> float:
        return float("inf") if self._last is None else self.clock() - self._last

    @property
    def size(self):
        return self.width, self.height

    def close(self):
        pass


class OpenCvSource:
    """Threaded reader: always returns the newest frame (no queue build-up, which
    would add seconds of lag on a slow detector)."""

    def __init__(self, spec: str, width: Optional[int] = None, height: Optional[int] = None):
        kind, value = validate_source(spec)
        if kind == "synthetic":
            raise CameraError("use SyntheticSource for synthetic input")
        try:
            self.cv2 = importlib.import_module("cv2")
        except ImportError as e:
            raise CameraError("opencv (cv2) is required for camera input") from e
        cv2 = self.cv2
        if kind == "index":
            cap = cv2.VideoCapture(int(value))
        elif kind == "gst":
            cap = cv2.VideoCapture(value, cv2.CAP_GSTREAMER)
        else:
            cap = cv2.VideoCapture(value)
        if width:
            cap.set(cv2.CAP_PROP_FRAME_WIDTH, width)
        if height:
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
        if not cap.isOpened():
            raise CameraError(f"could not open camera source ({kind})")
        self.cap = cap
        self.kind = kind
        self._lock = threading.Lock()
        self._frame = None
        self._t = None
        self._seq = 0
        self._read_seq = 0
        self._stop = False
        self._thread = threading.Thread(target=self._loop, name="camera", daemon=True)
        self._thread.start()

    def _loop(self):
        while not self._stop:
            ok, frame = self.cap.read()
            if not ok:
                time.sleep(0.05)
                continue
            with self._lock:
                self._frame, self._t = frame, time.monotonic()
                self._seq += 1

    def read(self):
        """(t, frame) for a frame not returned before, else None."""
        with self._lock:
            if self._frame is None or self._seq == self._read_seq:
                return None
            self._read_seq = self._seq
            return self._t, self._frame

    def last_frame_age(self) -> float:
        with self._lock:
            return float("inf") if self._t is None else time.monotonic() - self._t

    @property
    def size(self):
        with self._lock:
            if self._frame is not None:
                h, w = self._frame.shape[:2]
                return w, h
        return int(self.cap.get(self.cv2.CAP_PROP_FRAME_WIDTH)), int(self.cap.get(self.cv2.CAP_PROP_FRAME_HEIGHT))

    def close(self):
        self._stop = True
        self._thread.join(timeout=1.0)
        self.cap.release()


def open_source(spec: str, width: Optional[int] = None, height: Optional[int] = None, fps: float = 10.0):
    kind, _ = validate_source(spec)
    if kind == "synthetic":
        return SyntheticSource(fps=fps, width=width or 1280, height=height or 720)
    return OpenCvSource(spec, width, height)
