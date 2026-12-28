"""Pluggable object detectors with lazy imports.

Nothing heavy is imported at module load. A backend's runtime is imported
only when that backend is constructed, so the follow program starts on a
machine with none of them installed (it can still fly a replay/sim source).

Backends:
  ultralytics  Ultralytics YOLO: .pt, and through it TensorRT (.engine),
               OpenVINO (*_openvino_model/), Edge TPU (*_edgetpu.tflite), .onnx
  onnxruntime  YOLOv5/v8/v11 ONNX export (CPU, CUDA or TensorRT providers)
  opencv       cv2.dnn with a YOLO ONNX model (CUDA backend when built with it)
  tflite       tflite_runtime or tensorflow.lite; Edge TPU delegate for
               *_edgetpu.tflite; SSD (4-tensor) or YOLO (1-tensor) outputs
  replay       recorded detections (JSON lines), for tests and post-flight replay
  fake         scripted detections, for tests

`auto` picks by model file type and what is installed (see choose_backend).
"""
from __future__ import annotations

import importlib
import importlib.util
import json
import os
from typing import Callable, Dict, List, Optional, Sequence

from .tracker import COCO80, Detection

BACKENDS = ("auto", "ultralytics", "onnxruntime", "opencv", "tflite", "replay", "fake", "sim")


class DetectorError(RuntimeError):
    pass


def module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def installed_runtimes() -> Dict[str, bool]:
    return {
        "ultralytics": module_available("ultralytics"),
        "onnxruntime": module_available("onnxruntime"),
        "opencv": module_available("cv2"),
        "tflite": module_available("tflite_runtime") or module_available("tensorflow"),
        "numpy": module_available("numpy"),
    }


def choose_backend(model_path: Optional[str], available: Optional[Dict[str, bool]] = None) -> str:
    """Backend for a model file given the installed runtimes. Raises DetectorError if none fits."""
    av = available if available is not None else installed_runtimes()
    if not model_path:
        raise DetectorError("a model file is required for camera detection (--model); no default is downloaded")
    p = model_path.lower().rstrip("/")
    if p.endswith(".pt") or p.endswith(".engine") or p.endswith("_openvino_model"):
        order = ["ultralytics"]
    elif p.endswith(".onnx"):
        order = ["onnxruntime", "opencv", "ultralytics"]
    elif p.endswith(".tflite"):
        order = ["tflite", "ultralytics"]
    else:
        raise DetectorError(f"unrecognised model type: {os.path.basename(model_path)}")
    for b in order:
        if av.get(b) and (b in ("ultralytics",) or av.get("numpy")):
            return b
    raise DetectorError(
        f"no installed runtime can run {os.path.basename(model_path)} (tried {', '.join(order)}); "
        "see docs/FOLLOW.md for install steps"
    )


def load_labels(path: Optional[str]) -> List[str]:
    if not path:
        return list(COCO80)
    with open(path, "r", encoding="utf-8") as f:
        return [ln.strip() for ln in f if ln.strip()]


class Detector:
    name = "base"

    def detect(self, frame, t: float) -> List[Detection]:  # pragma: no cover - interface
        raise NotImplementedError

    def close(self) -> None:
        pass


# ------------------------------------------------------------------ test backends

class FakeDetector(Detector):
    """Returns whatever `script(t, frame)` returns (a list of Detection)."""

    name = "fake"

    def __init__(self, script: Callable[[float, object], Sequence[Detection]]):
        self.script = script

    def detect(self, frame, t):
        return list(self.script(t, frame))


class ReplayDetector(Detector):
    """JSON lines: {"t": seconds_from_start, "detections": [{"bbox": [x,y,w,h], "label": ..., "confidence": ...}]}.
    Returns the latest record at or before t (relative to the first call)."""

    name = "replay"

    def __init__(self, path: str):
        self.records = []
        with open(path, "r", encoding="utf-8") as f:
            for ln in f:
                ln = ln.strip()
                if not ln:
                    continue
                rec = json.loads(ln)
                dets = [Detection(float(d["bbox"][0]), float(d["bbox"][1]), float(d["bbox"][2]), float(d["bbox"][3]),
                                  float(d.get("confidence", 0.9)), str(d.get("label", "person")))
                        for d in rec.get("detections", [])]
                self.records.append((float(rec["t"]), dets))
        self.records.sort(key=lambda r: r[0])
        self.t0: Optional[float] = None
        self.i = 0

    def detect(self, frame, t):
        if self.t0 is None:
            self.t0 = t
        rel = t - self.t0
        out: List[Detection] = []
        while self.i < len(self.records) and self.records[self.i][0] <= rel:
            out = self.records[self.i][1]
            self.i += 1
        return list(out)


# ------------------------------------------------------------- YOLO post-process

def _np():
    try:
        return importlib.import_module("numpy")
    except ImportError as e:  # pragma: no cover - depends on host
        raise DetectorError("numpy is required for this detector backend") from e


def letterbox(img, size: int):
    """Resize keeping aspect ratio and pad to size x size. Returns (image, scale, pad_x, pad_y)."""
    np = _np()
    h, w = img.shape[:2]
    s = min(size / w, size / h)
    nw, nh = int(round(w * s)), int(round(h * s))
    try:
        cv2 = importlib.import_module("cv2")
        resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    except ImportError:
        ys = (np.arange(nh) / s).astype(int).clip(0, h - 1)
        xs = (np.arange(nw) / s).astype(int).clip(0, w - 1)
        resized = img[ys][:, xs]
    out = np.full((size, size, 3), 114, dtype=img.dtype)
    px, py = (size - nw) // 2, (size - nh) // 2
    out[py:py + nh, px:px + nw] = resized
    return out, s, px, py


def nms(boxes, scores, iou_thr: float):
    """Greedy NMS; boxes as Nx4 [x1, y1, x2, y2]. Returns kept indices."""
    np = _np()
    order = scores.argsort()[::-1]
    keep = []
    area = (boxes[:, 2] - boxes[:, 0]).clip(0) * (boxes[:, 3] - boxes[:, 1]).clip(0)
    while order.size > 0:
        i = order[0]
        keep.append(int(i))
        xx1 = np.maximum(boxes[i, 0], boxes[order[1:], 0])
        yy1 = np.maximum(boxes[i, 1], boxes[order[1:], 1])
        xx2 = np.minimum(boxes[i, 2], boxes[order[1:], 2])
        yy2 = np.minimum(boxes[i, 3], boxes[order[1:], 3])
        inter = (xx2 - xx1).clip(0) * (yy2 - yy1).clip(0)
        iou = inter / (area[i] + area[order[1:]] - inter + 1e-9)
        order = order[1:][iou <= iou_thr]
    return keep


def decode_yolo(output, labels: Sequence[str], conf_thr: float, iou_thr: float,
                scale: float, pad_x: float, pad_y: float, frame_w: int, frame_h: int) -> List[Detection]:
    """Decode a YOLO head output into frame-pixel detections.

    Accepts v8/v11 layout (1, 4+nc, N) or (1, N, 4+nc), and v5 layout
    (1, N, 5+nc) with an objectness column; boxes are centre-x, centre-y, w, h
    in letterboxed input pixels."""
    np = _np()
    out = np.asarray(output)
    if out.ndim == 3:
        out = out[0]
    nc = len(labels)
    if out.shape[0] in (4 + nc, 5 + nc) and out.shape[1] not in (4 + nc, 5 + nc):
        out = out.T
    if out.shape[1] == 5 + nc:
        cls_scores = out[:, 5:] * out[:, 4:5]
    elif out.shape[1] == 4 + nc:
        cls_scores = out[:, 4:]
    else:
        raise DetectorError(f"unexpected YOLO output shape {tuple(out.shape)} for {nc} labels")
    cls = cls_scores.argmax(axis=1)
    conf = cls_scores[np.arange(len(cls)), cls]
    m = conf >= conf_thr
    if not m.any():
        return []
    xywh, cls, conf = out[m, :4], cls[m], conf[m]
    x1 = (xywh[:, 0] - xywh[:, 2] / 2 - pad_x) / scale
    y1 = (xywh[:, 1] - xywh[:, 3] / 2 - pad_y) / scale
    x2 = (xywh[:, 0] + xywh[:, 2] / 2 - pad_x) / scale
    y2 = (xywh[:, 1] + xywh[:, 3] / 2 - pad_y) / scale
    boxes = np.stack([x1, y1, x2, y2], axis=1)
    boxes[:, [0, 2]] = boxes[:, [0, 2]].clip(0, frame_w)
    boxes[:, [1, 3]] = boxes[:, [1, 3]].clip(0, frame_h)
    dets = []
    for c in np.unique(cls):  # class-wise NMS
        idx = np.where(cls == c)[0]
        for k in nms(boxes[idx], conf[idx], iou_thr):
            i = idx[k]
            b = boxes[i]
            dets.append(Detection(float(b[0]), float(b[1]), float(b[2] - b[0]), float(b[3] - b[1]),
                                  float(conf[i]), labels[int(c)] if int(c) < nc else str(int(c))))
    return dets


def _bgr_to_input(img, size: int, nchw: bool = True, dtype="float32"):
    np = _np()
    lb, s, px, py = letterbox(img, size)
    x = lb[:, :, ::-1]  # BGR -> RGB
    if dtype == "float32":
        x = x.astype(np.float32) / 255.0
    else:
        x = x.astype(dtype)
    if nchw:
        x = x.transpose(2, 0, 1)
    return np.ascontiguousarray(x[None]), s, px, py


# ------------------------------------------------------------------ real backends

class UltralyticsDetector(Detector):
    name = "ultralytics"

    def __init__(self, model_path: str, conf: float = 0.35, iou: float = 0.5, imgsz: int = 640,
                 device: Optional[str] = None):
        try:
            yolo_cls = importlib.import_module("ultralytics").YOLO
        except ImportError as e:
            raise DetectorError("ultralytics is not installed") from e
        self.model = yolo_cls(model_path)
        self.conf, self.iou, self.imgsz, self.device = conf, iou, imgsz, device

    def detect(self, frame, t):
        kw = {"conf": self.conf, "iou": self.iou, "imgsz": self.imgsz, "verbose": False}
        if self.device:
            kw["device"] = self.device
        res = self.model.predict(frame, **kw)
        out: List[Detection] = []
        for r in res:
            names = r.names
            for b in r.boxes:
                x1, y1, x2, y2 = [float(v) for v in b.xyxy[0].tolist()]
                c = int(b.cls[0])
                out.append(Detection(x1, y1, x2 - x1, y2 - y1, float(b.conf[0]), str(names.get(c, c))))
        return out


class OnnxRuntimeDetector(Detector):
    name = "onnxruntime"

    def __init__(self, model_path: str, labels: Sequence[str], conf: float = 0.35, iou: float = 0.5,
                 imgsz: Optional[int] = None, providers: Optional[Sequence[str]] = None):
        try:
            ort = importlib.import_module("onnxruntime")
        except ImportError as e:
            raise DetectorError("onnxruntime is not installed") from e
        avail = ort.get_available_providers()
        pref = list(providers) if providers else [p for p in ("TensorrtExecutionProvider", "CUDAExecutionProvider",
                                                              "CoreMLExecutionProvider", "CPUExecutionProvider") if p in avail]
        self.sess = ort.InferenceSession(model_path, providers=pref or None)
        inp = self.sess.get_inputs()[0]
        self.input_name = inp.name
        shape = inp.shape
        self.imgsz = imgsz or (shape[2] if isinstance(shape[2], int) else 640)
        self.labels, self.conf, self.iou = list(labels), conf, iou

    def detect(self, frame, t):
        x, s, px, py = _bgr_to_input(frame, self.imgsz)
        out = self.sess.run(None, {self.input_name: x})[0]
        h, w = frame.shape[:2]
        return decode_yolo(out, self.labels, self.conf, self.iou, s, px, py, w, h)


class OpenCvDnnDetector(Detector):
    name = "opencv"

    def __init__(self, model_path: str, labels: Sequence[str], conf: float = 0.35, iou: float = 0.5,
                 imgsz: int = 640, cuda: bool = False):
        try:
            self.cv2 = importlib.import_module("cv2")
        except ImportError as e:
            raise DetectorError("opencv (cv2) is not installed") from e
        self.net = self.cv2.dnn.readNet(model_path)
        if cuda:
            self.net.setPreferableBackend(self.cv2.dnn.DNN_BACKEND_CUDA)
            self.net.setPreferableTarget(self.cv2.dnn.DNN_TARGET_CUDA)
        self.labels, self.conf, self.iou, self.imgsz = list(labels), conf, iou, imgsz

    def detect(self, frame, t):
        x, s, px, py = _bgr_to_input(frame, self.imgsz)
        self.net.setInput(x)
        out = self.net.forward()
        h, w = frame.shape[:2]
        return decode_yolo(out, self.labels, self.conf, self.iou, s, px, py, w, h)


class TFLiteDetector(Detector):
    name = "tflite"

    def __init__(self, model_path: str, labels: Sequence[str], conf: float = 0.35, iou: float = 0.5,
                 label_offset: int = 0):
        interp_mod = None
        try:
            interp_mod = importlib.import_module("tflite_runtime.interpreter")
        except ImportError:
            try:
                interp_mod = importlib.import_module("tensorflow").lite
            except ImportError as e:
                raise DetectorError("neither tflite_runtime nor tensorflow is installed") from e
        delegates = []
        if "edgetpu" in os.path.basename(model_path).lower():
            lib = {"Linux": "libedgetpu.so.1", "Darwin": "libedgetpu.1.dylib", "Windows": "edgetpu.dll"}
            import platform
            try:
                delegates = [interp_mod.load_delegate(lib.get(platform.system(), "libedgetpu.so.1"))]
            except Exception as e:  # noqa: BLE001 - delegate load errors vary by platform
                raise DetectorError(f"Edge TPU model but the Edge TPU runtime could not be loaded: {e}") from e
        self.interp = interp_mod.Interpreter(model_path=model_path, experimental_delegates=delegates or None)
        self.interp.allocate_tensors()
        self.inp = self.interp.get_input_details()[0]
        self.outs = self.interp.get_output_details()
        self.size = int(self.inp["shape"][1])
        self.labels, self.conf, self.iou, self.label_offset = list(labels), conf, iou, label_offset

    def detect(self, frame, t):
        np = _np()
        dtype = self.inp["dtype"]
        x, s, px, py = _bgr_to_input(frame, self.size, nchw=False)
        if dtype == np.uint8 and not (self.inp.get("quantization") or (0, 0))[0]:
            x = (x * 255.0).round().astype(np.uint8)
        elif dtype != np.float32:
            scale, zero = self.inp.get("quantization") or (1.0 / 255.0, 0)
            x = (x / (scale or 1.0 / 255.0) + zero).round().clip(np.iinfo(dtype).min, np.iinfo(dtype).max).astype(dtype)
        self.interp.set_tensor(self.inp["index"], x)
        self.interp.invoke()
        h, w = frame.shape[:2]
        if len(self.outs) >= 3:  # SSD: boxes [ymin,xmin,ymax,xmax] normalised, classes, scores
            boxes = self.interp.get_tensor(self.outs[0]["index"])[0]
            classes = self.interp.get_tensor(self.outs[1]["index"])[0]
            scores = self.interp.get_tensor(self.outs[2]["index"])[0]
            dets = []
            for b, c, sc in zip(boxes, classes, scores):
                if sc < self.conf:
                    continue
                # normalised to the letterboxed square; undo the padding
                x1 = (b[1] * self.size - px) / s
                y1 = (b[0] * self.size - py) / s
                x2 = (b[3] * self.size - px) / s
                y2 = (b[2] * self.size - py) / s
                ci = int(c) + self.label_offset
                dets.append(Detection(float(x1), float(y1), float(x2 - x1), float(y2 - y1), float(sc),
                                      self.labels[ci] if 0 <= ci < len(self.labels) else str(ci)))
            return dets
        out = self.interp.get_tensor(self.outs[0]["index"])
        q = self.outs[0].get("quantization", (0.0, 0))
        if q and q[0]:
            out = (out.astype(np.float32) - q[1]) * q[0]
        if float(np.max(out[..., :4])) <= 2.0:  # normalised xywh (Ultralytics TFLite export)
            out = out.copy()
            nc4 = out.shape[1] if out.shape[1] < out.shape[2] else out.shape[2]
            if out.shape[1] == nc4:
                out[:, :4, :] *= self.size
            else:
                out[:, :, :4] *= self.size
        return decode_yolo(out, self.labels, self.conf, self.iou, s, px, py, w, h)


def create_detector(backend: str, model_path: Optional[str] = None, labels_path: Optional[str] = None,
                    conf: float = 0.35, iou: float = 0.5, imgsz: int = 640, device: Optional[str] = None,
                    replay_path: Optional[str] = None, label_offset: int = 0) -> Detector:
    b = (backend or "auto").lower()
    if b == "replay":
        if not replay_path:
            raise DetectorError("--replay file is required for the replay backend")
        return ReplayDetector(replay_path)
    if b in ("fake", "sim"):
        raise DetectorError(f"the {b} backend is constructed by the caller")
    if b == "auto":
        b = choose_backend(model_path)
    if not model_path:
        raise DetectorError("--model is required")
    if not os.path.exists(model_path):
        raise DetectorError(f"model not found: {os.path.basename(model_path)}")
    labels = load_labels(labels_path)
    if b == "ultralytics":
        return UltralyticsDetector(model_path, conf, iou, imgsz, device)
    if b == "onnxruntime":
        return OnnxRuntimeDetector(model_path, labels, conf, iou)
    if b == "opencv":
        return OpenCvDnnDetector(model_path, labels, conf, iou, imgsz, cuda=(device == "cuda"))
    if b == "tflite":
        return TFLiteDetector(model_path, labels, conf, iou, label_offset)
    raise DetectorError(f"unknown detector backend: {backend}")
