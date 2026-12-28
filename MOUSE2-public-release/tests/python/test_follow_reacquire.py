"""Re-acquisition of a lost target (scripts/companion/follow/perception.py):
only the *same* target is taken back, never another object of its class.

A hovering camera (15 m, facing north, fixed -35 deg tilt) watches simulated
people projected through the camera model; the target disappears and
something re-appears.
"""
import math
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts" / "companion"))

from follow.geo import CameraIntrinsics, camera_attitude_fixed, ne_offset_m, offset_latlon  # noqa: E402
from follow.perception import Perception, PoseSnapshot, appearance_feature  # noqa: E402
from follow.sim import SimDetector, SimTargetSpec, SimWorld  # noqa: E402
from follow.tracker import Detection, feature_similarity  # noqa: E402

HOME = (-35.363261, 149.165230)
PITCH = -35.0
RED, BLUE = [1, 0, 0, 0], [0, 0, 1, 0]


def run(spec, duration, dt=0.1):
    intr = CameraIntrinsics.from_fov(1280, 720, 80.0, 50.0)
    perc = Perception(intr, HOME[0], HOME[1], "person", mount_pitch_deg=PITCH)
    world = SimWorld(spec, HOME[0], HOME[1], 0.0)
    pose = PoseSnapshot(HOME[0], HOME[1], 15.0, 0.0, 0.0, 0.0)
    r_nc = camera_attitude_fixed(0, 0, 0, math.radians(PITCH))
    det = SimDetector(world, intr, lambda t: (HOME[0], HOME[1], 15.0, r_nc))
    log = []
    t = 0.0
    while t < duration:
        perc.process(t, det.detect(None, t), (1280, 720), pose, None)
        est = perc.estimate(t)
        log.append((round(t, 2), est.age_s if est else None, perc.tracker.locked_id,
                    ne_offset_m(HOME[0], HOME[1], est.lat, est.lon) if est else None))
        t += dt
    return perc, log


def age_at(log, t):
    return min(log, key=lambda r: abs(r[0] - t))[1]


class ReacquireTest(unittest.TestCase):
    def test_same_target_returning_is_reacquired(self):
        # walks east at 1 m/s, hidden for 20 s (keeps walking), seen again 20 m further on
        spec = SimTargetSpec(start_n=30, start_e=-10, heading_deg=90, speed_mps=1.0, appearance=RED,
                             occlusions=[(5.0, 25.0)])
        perc, log = run(spec, 30.0)
        self.assertGreater(age_at(log, 24.5), 15.0)  # lost during the gap
        self.assertLess(age_at(log, 29.5), 0.5)  # measured again
        self.assertEqual(perc.identity["reacquired"], 1, perc.identity)
        n, e = log[-1][3]
        self.assertAlmostEqual(n, 30.0, delta=3.0)
        self.assertAlmostEqual(e, 20.0, delta=3.0)

    def test_different_person_same_place_different_clothes_is_not_taken(self):
        spec = SimTargetSpec(start_n=30, start_e=0, speed_mps=0.0, appearance=RED, vanish_after_s=5.0,
                             others=[SimTargetSpec(start_n=31, start_e=1, speed_mps=0.0, appearance=BLUE,
                                                   appear_after_s=8.0)])
        perc, log = run(spec, 25.0)
        self.assertGreater(log[-1][1], 19.0)  # still lost
        self.assertIsNone(perc.tracker.locked())
        self.assertEqual(perc.identity["reacquired"], 0)
        self.assertIn("appearance", perc.identity["lastReject"])

    def test_lookalike_far_from_where_the_target_was_is_not_taken(self):
        spec = SimTargetSpec(start_n=25, start_e=-10, speed_mps=0.0, appearance=RED, vanish_after_s=5.0,
                             others=[SimTargetSpec(start_n=70, start_e=20, speed_mps=0.0, appearance=RED,
                                                   appear_after_s=8.0)])
        perc, log = run(spec, 40.0)  # long enough for the gate to reach its 30 m cap
        self.assertGreater(log[-1][1], 34.0)
        self.assertEqual(perc.identity["reacquired"], 0)
        self.assertIn("position", perc.identity["lastReject"])

    def test_different_size_is_not_taken_without_appearance(self):
        spec = SimTargetSpec(start_n=30, start_e=0, speed_mps=0.0, height_m=1.8, vanish_after_s=5.0,
                             others=[SimTargetSpec(start_n=30.5, start_e=0.5, speed_mps=0.0, height_m=1.0,
                                                   width_m=0.4, appear_after_s=8.0)])
        perc, log = run(spec, 20.0)
        self.assertEqual(perc.identity["reacquired"], 0)
        self.assertIn("size", perc.identity["lastReject"])
        self.assertGreater(log[-1][1], 14.0)

    def test_other_class_is_never_considered(self):
        spec = SimTargetSpec(start_n=30, start_e=0, speed_mps=0.0, vanish_after_s=5.0,
                             others=[SimTargetSpec(start_n=30, start_e=0, speed_mps=0.0, label="car", height_m=1.5,
                                                   width_m=4.0, appear_after_s=8.0)])
        perc, log = run(spec, 20.0)
        self.assertEqual(perc.identity["reacquired"], 0)
        self.assertGreater(log[-1][1], 14.0)

    def test_tracker_id_reattached_to_someone_else_is_dropped(self):
        # target vanishes; 1 s later a different person stands exactly where its
        # box is predicted, so the tracker gives them the target's track id
        spec = SimTargetSpec(start_n=30, start_e=0, speed_mps=0.0, appearance=RED, vanish_after_s=5.0,
                             others=[SimTargetSpec(start_n=30, start_e=0, speed_mps=0.0, appearance=BLUE,
                                                   appear_after_s=6.0)])
        perc, log = run(spec, 15.0)
        first_id = log[40][2]
        self.assertIsNotNone(first_id)
        self.assertGreater(log[-1][1], 9.0)  # never measured again
        self.assertNotEqual(perc.tracker.locked_id, first_id)
        self.assertGreaterEqual(perc.identity["rejected"], 1)
        self.assertEqual(perc.identity["reacquired"], 0)

    def test_operator_selection_overrides_the_rule(self):
        spec = SimTargetSpec(start_n=30, start_e=0, speed_mps=0.0, appearance=RED, vanish_after_s=5.0,
                             others=[SimTargetSpec(start_n=31, start_e=1, speed_mps=0.0, appearance=BLUE,
                                                   appear_after_s=8.0)])
        perc, _ = run(spec, 12.0)
        other = [t for t in perc.tracker.tracks.values() if not t.predicted][0]
        self.assertTrue(perc.select_track(other.id))
        self.assertEqual(perc.tracker.locked_id, other.id)

    def test_prediction_is_bounded_in_time(self):
        spec = SimTargetSpec(start_n=30, start_e=-15, heading_deg=90, speed_mps=2.0, vanish_after_s=6.0)
        perc, log = run(spec, 60.0)
        n, e = log[-1][3]
        self.assertLess(e, -15 + 2.0 * (6.0 + perc.predict_horizon_s) + 3.0)  # not 2 m/s x 54 s further on


class AppearanceFeatureTest(unittest.TestCase):
    def test_colour_histogram(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest("numpy not installed")
        img = np.zeros((200, 200, 3), dtype=np.uint8)
        img[:, :100] = (0, 0, 255)  # red (BGR) left half
        img[:, 100:] = (255, 0, 0)  # blue right half
        a = appearance_feature(img, Detection(10, 10, 60, 150, 0.9, "person"))
        b = appearance_feature(img, Detection(120, 10, 60, 150, 0.9, "person"))
        a2 = appearance_feature(img, Detection(20, 30, 50, 120, 0.9, "person"))
        self.assertAlmostEqual(sum(a), 1.0, places=6)
        self.assertGreater(feature_similarity(a, a2), 0.99)
        self.assertLess(feature_similarity(a, b), 0.01)
        self.assertIsNone(appearance_feature(None, Detection(0, 0, 10, 10, 0.9, "person")))


if __name__ == "__main__":
    unittest.main()
