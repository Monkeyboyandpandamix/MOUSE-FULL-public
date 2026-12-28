"""Multi-object tracker and detector selection for scripts/companion/follow."""
import pathlib
import sys
import types
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts" / "companion"))

from follow import detectors  # noqa: E402
from follow.camera import CameraError, validate_source  # noqa: E402
from follow.tracker import Detection, MultiObjectTracker, class_allowed, label_category  # noqa: E402


def det(x, y, w=40, h=80, label="person", c=0.9):
    return Detection(x, y, w, h, c, label)


class TrackerTest(unittest.TestCase):
    def test_stable_ids_for_two_crossing_objects(self):
        tr = MultiObjectTracker()
        ids = None
        for k in range(30):
            t = k * 0.1
            a = det(100 + 10 * k, 300)
            b = det(700 - 10 * k, 300, label="car", w=120, h=60)
            tracks = tr.update([a, b], t, 1280, 720)
            if k == 0:
                ids = {x.label: x.id for x in tracks}
        now = {x.label: x.id for x in tr.tracks.values()}
        self.assertEqual(ids, now)
        self.assertEqual(len(tr.tracks), 2)

    def test_velocity_px_per_s_and_prediction_through_occlusion(self):
        tr = MultiObjectTracker()
        for k in range(10):
            tr.update([det(100 + 20 * k, 300)], k * 0.1, 1280, 720)
        (t0,) = tr.tracks.values()
        self.assertAlmostEqual(t0.vx, 200.0, delta=5.0)
        tr.lock(t0.id)
        x_before = t0.x
        tr.update([], 1.0 + 0.5, 1280, 720)  # 0.6 s unseen
        self.assertTrue(t0.predicted)
        self.assertAlmostEqual(t0.x - x_before, 200.0 * 0.6, delta=10.0)
        # reappears where predicted: same id
        tr.update([det(t0.x, 300)], 1.6, 1280, 720)
        self.assertEqual(list(tr.tracks), [t0.id])
        self.assertFalse(t0.predicted)

    def test_locked_track_survives_longer(self):
        tr = MultiObjectTracker(max_missing_s=1.0, locked_max_missing_s=3.0)
        tr.update([det(100, 100), det(600, 100)], 0.0, 1280, 720)
        a, b = sorted(tr.tracks)
        tr.lock(a)
        tr.update([], 2.0, 1280, 720)
        self.assertIn(a, tr.tracks)
        self.assertNotIn(b, tr.tracks)
        tr.update([], 3.5, 1280, 720)
        self.assertNotIn(a, tr.tracks)

    def test_select_nearest_centre_by_class(self):
        tr = MultiObjectTracker()
        for k in range(4):
            tr.update([det(600, 320, label="person"), det(620, 330, label="dog"), det(100, 100, label="car", w=100)],
                      k * 0.1, 1280, 720)
        self.assertEqual(tr.select_nearest_centre("vehicle").label, "car")
        self.assertEqual(tr.select_nearest_centre("person").label, "person")
        self.assertEqual(tr.select_nearest_centre("any").label, "person")  # dog is never a follow target

    def test_unconfirmed_tracks_not_auto_selected(self):
        tr = MultiObjectTracker()
        tr.update([det(600, 320)], 0.0, 1280, 720)
        self.assertIsNone(tr.select_nearest_centre("person", min_frames=3))

    def test_select_at_point_prefers_smallest_box(self):
        tr = MultiObjectTracker()
        tr.update([det(500, 200, w=300, h=300, label="truck"), det(600, 300, w=40, h=80)], 0.0, 1280, 720)
        hit = tr.select_at_point(620 / 1280, 340 / 720)
        self.assertEqual(hit.label, "person")
        self.assertIsNone(tr.select_at_point(0.01, 0.01))

    def test_class_helpers(self):
        self.assertEqual(label_category("motorcycle"), "vehicle")
        self.assertTrue(class_allowed("truck", "vehicle"))
        self.assertFalse(class_allowed("person", "vehicle"))
        self.assertFalse(class_allowed("cat", "any"))
        self.assertTrue(class_allowed("boat", "boat"))


class BackendSelectionTest(unittest.TestCase):
    ALL = {"ultralytics": True, "onnxruntime": True, "opencv": True, "tflite": True, "numpy": True}

    def test_by_model_type(self):
        c = detectors.choose_backend
        self.assertEqual(c("m.pt", self.ALL), "ultralytics")
        self.assertEqual(c("m.engine", self.ALL), "ultralytics")  # TensorRT via Ultralytics
        self.assertEqual(c("m.onnx", self.ALL), "onnxruntime")
        self.assertEqual(c("m_edgetpu.tflite", self.ALL), "tflite")
        self.assertEqual(c("yolo_openvino_model/", self.ALL), "ultralytics")

    def test_falls_back_to_what_is_installed(self):
        c = detectors.choose_backend
        self.assertEqual(c("m.onnx", {"opencv": True, "numpy": True}), "opencv")
        self.assertEqual(c("m.onnx", {"ultralytics": True}), "ultralytics")
        self.assertEqual(c("m.tflite", {"ultralytics": True}), "ultralytics")
        with self.assertRaises(detectors.DetectorError):
            c("m.onnx", {})
        with self.assertRaises(detectors.DetectorError):
            c("m.onnx", {"onnxruntime": True})  # needs numpy too

    def test_model_required_no_download(self):
        with self.assertRaises(detectors.DetectorError):
            detectors.choose_backend(None, self.ALL)
        with self.assertRaises(detectors.DetectorError):
            detectors.choose_backend("weights.bin", self.ALL)

    def test_module_not_imported_until_used(self):
        # importing detectors must not have imported any ML runtime
        for name in ("onnxruntime", "tflite_runtime", "tensorflow"):
            self.assertNotIn(name, sys.modules)

    def test_ultralytics_backend_with_fake_module(self):
        class Box:
            def __init__(self):
                self.xyxy = [types.SimpleNamespace(tolist=lambda: [10.0, 20.0, 50.0, 100.0])]
                self.cls = [0]
                self.conf = [0.8]

        class Res:
            names = {0: "person"}
            boxes = [Box()]

        class YOLO:
            def __init__(self, path):
                self.path = path

            def predict(self, frame, **kw):
                assert kw["conf"] == 0.35
                return [Res()]

        fake = types.ModuleType("ultralytics")
        fake.YOLO = YOLO
        saved = sys.modules.get("ultralytics")
        sys.modules["ultralytics"] = fake
        try:
            d = detectors.UltralyticsDetector("model.pt")
            (out,) = d.detect(object(), 0.0)
        finally:
            if saved is None:
                del sys.modules["ultralytics"]
            else:
                sys.modules["ultralytics"] = saved
        self.assertEqual((out.x, out.y, out.w, out.h, out.label), (10.0, 20.0, 40.0, 80.0, "person"))

    def test_replay(self):
        import json
        import tempfile

        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as f:
            f.write(json.dumps({"t": 0.0, "detections": [{"bbox": [1, 2, 3, 4], "label": "car"}]}) + "\n")
            f.write(json.dumps({"t": 1.0, "detections": []}) + "\n")
        r = detectors.ReplayDetector(f.name)
        self.assertEqual(r.detect(None, 10.0)[0].label, "car")
        self.assertEqual(r.detect(None, 11.5), [])


@unittest.skipUnless(detectors.module_available("numpy"), "numpy not installed")
class YoloDecodeTest(unittest.TestCase):
    def test_v8_layout_and_letterbox_undo(self):
        import numpy as np

        labels = ["person", "car"]
        out = np.zeros((1, 6, 3), dtype=np.float32)  # (1, 4+nc, N)
        # box 0: person at letterboxed centre (320, 320) 64x128, conf .9
        out[0, :, 0] = [320, 320, 64, 128, 0.9, 0.0]
        # box 1: duplicate with lower conf (suppressed by NMS)
        out[0, :, 1] = [322, 321, 64, 128, 0.6, 0.0]
        # box 2: below threshold
        out[0, :, 2] = [100, 100, 10, 10, 0.1, 0.2]
        # frame 1280x720 letterboxed into 640: scale .5, pad_y = 140
        dets = detectors.decode_yolo(out, labels, 0.35, 0.5, 0.5, 0, 140, 1280, 720)
        self.assertEqual(len(dets), 1)
        d = dets[0]
        self.assertEqual(d.label, "person")
        self.assertAlmostEqual(d.x, (320 - 32) / 0.5)
        self.assertAlmostEqual(d.y, (320 - 64 - 140) / 0.5)
        self.assertAlmostEqual(d.w, 128.0)

    def test_v5_layout_objectness(self):
        import numpy as np

        out = np.array([[[100, 100, 20, 20, 0.5, 0.9, 0.1]]], dtype=np.float32)  # (1, N, 5+nc)
        dets = detectors.decode_yolo(out, ["person", "car"], 0.4, 0.5, 1.0, 0, 0, 640, 640)
        self.assertEqual(len(dets), 1)
        self.assertAlmostEqual(dets[0].confidence, 0.45, places=5)

    def test_wrong_shape(self):
        import numpy as np

        with self.assertRaises(detectors.DetectorError):
            detectors.decode_yolo(np.zeros((1, 9, 9)), ["a"], 0.3, 0.5, 1, 0, 0, 10, 10)


class CameraSourceValidationTest(unittest.TestCase):
    def test_accepts(self):
        self.assertEqual(validate_source("0")[0], "index")
        self.assertEqual(validate_source("/dev/video2")[0], "device")
        self.assertEqual(validate_source("rtsp://192.168.1.10:554/stream")[0], "url")
        self.assertEqual(validate_source("udp://0.0.0.0:5600")[0], "url")
        self.assertEqual(validate_source("synthetic")[0], "synthetic")
        self.assertEqual(validate_source("gst:libcamerasrc ! videoconvert ! appsink")[0], "gst")

    def test_rejects(self):
        for bad in ("", "../etc/passwd", "file:///etc/passwd", "gst:videotestsrc ! filesink location=/tmp/x",
                    "gst:v4l2src ! tee name=t ! appsink t. ! udpsink host=1.2.3.4", "gst:v4l2src ! fakesink",
                    "rtsp://x\nfoo", "/dev/sda"):
            with self.assertRaises(CameraError, msg=bad):
                validate_source(bad)


if __name__ == "__main__":
    unittest.main()
