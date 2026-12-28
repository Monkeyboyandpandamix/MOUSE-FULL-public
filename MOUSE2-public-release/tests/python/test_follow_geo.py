"""Target geolocation math for scripts/companion/follow (pure Python, no hardware).

Run: python3 -m unittest discover -s tests/python
"""
import math
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts" / "companion"))

from follow.geo import (  # noqa: E402
    CameraIntrinsics, TargetEstimator, bearing_rad, camera_attitude_fixed, camera_attitude_stabilized,
    euler_to_matrix, geolocate_pixel, height_above_ground, ne_offset_m, offset_latlon, pixel_ray_ned,
    project_ned_to_pixel, quaternion_to_euler,
)

LAT, LON = -35.363261, 149.165230  # ArduPilot SITL default home
D = math.radians


class FramesTest(unittest.TestCase):
    def test_offset_roundtrip(self):
        la, lo = offset_latlon(LAT, LON, 120.0, -75.0)
        n, e = ne_offset_m(LAT, LON, la, lo)
        self.assertAlmostEqual(n, 120.0, places=3)
        self.assertAlmostEqual(e, -75.0, places=3)

    def test_bearing(self):
        la, lo = offset_latlon(LAT, LON, 0.0, 50.0)
        self.assertAlmostEqual(bearing_rad(LAT, LON, la, lo), math.pi / 2, places=4)

    def test_quaternion_to_euler(self):
        # q for roll=10, pitch=-30, yaw=45 deg (ZYX)
        r, p, y = D(10), D(-30), D(45)
        cr, sr, cp, sp, cy, sy = (math.cos(r / 2), math.sin(r / 2), math.cos(p / 2), math.sin(p / 2),
                                  math.cos(y / 2), math.sin(y / 2))
        q = (cr * cp * cy + sr * sp * sy, sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy,
             cr * cp * sy - sr * sp * cy)
        rr, pp, yy = quaternion_to_euler(*q)
        self.assertAlmostEqual(rr, r, places=6)
        self.assertAlmostEqual(pp, p, places=6)
        self.assertAlmostEqual(yy, y, places=6)


class IntrinsicsTest(unittest.TestCase):
    def test_from_fov(self):
        k = CameraIntrinsics.from_fov(1280, 720, 90.0)
        self.assertAlmostEqual(k.fx, 640.0, places=6)
        self.assertAlmostEqual(math.degrees(k.hfov_rad), 90.0, places=6)

    def test_scaled(self):
        k = CameraIntrinsics.from_fov(1920, 1080, 80.0).scaled_to(640, 360)
        self.assertAlmostEqual(math.degrees(k.hfov_rad), 80.0, places=6)
        self.assertEqual((k.cx, k.cy), (320.0, 180.0))

    def test_rejects_bad_fov(self):
        with self.assertRaises(ValueError):
            CameraIntrinsics.from_fov(640, 480, 0.0)


class GeolocateTest(unittest.TestCase):
    K = CameraIntrinsics.from_fov(1280, 720, 80.0)

    def test_centre_pixel_fixed_camera_level_vehicle(self):
        # Vehicle heading north, level, camera tilted 45 deg down: centre pixel hits
        # the ground at range = height.
        r = camera_attitude_fixed(0, 0, 0, D(-45))
        g = geolocate_pixel(self.K, r, 640, 360, 20.0)
        self.assertAlmostEqual(g.north_m, 20.0, places=6)
        self.assertAlmostEqual(g.east_m, 0.0, places=6)
        self.assertAlmostEqual(math.degrees(g.depression_rad), 45.0, places=6)

    def test_heading_rotates_ground_point(self):
        r = camera_attitude_fixed(0, 0, D(90), D(-45))  # heading east
        g = geolocate_pixel(self.K, r, 640, 360, 20.0)
        self.assertAlmostEqual(g.north_m, 0.0, places=6)
        self.assertAlmostEqual(g.east_m, 20.0, places=6)

    def test_vehicle_pitch_adds_to_fixed_mount(self):
        # nose-down 10 deg + mount -35 deg = 45 deg depression
        r = camera_attitude_fixed(0, D(-10), 0, D(-35))
        g = geolocate_pixel(self.K, r, 640, 360, 20.0)
        self.assertAlmostEqual(g.north_m, 20.0, places=5)

    def test_stabilized_gimbal_ignores_vehicle_tilt(self):
        r = camera_attitude_stabilized(D(30), 0.0, D(-60), D(-30), yaw_in_earth_frame=False)
        g = geolocate_pixel(self.K, r, 640, 360, 30.0)
        self.assertAlmostEqual(g.ground_range_m, 30.0 / math.tan(D(60)), places=5)
        self.assertAlmostEqual(math.atan2(g.east_m, g.north_m), 0.0, places=6)  # 30 - 30 = north

    def test_earth_frame_gimbal_yaw(self):
        r = camera_attitude_stabilized(D(170), 0.0, D(-45), D(-90), yaw_in_earth_frame=True)
        g = geolocate_pixel(self.K, r, 640, 360, 10.0)
        self.assertAlmostEqual(g.north_m, 0.0, places=5)
        self.assertAlmostEqual(g.east_m, -10.0, places=5)  # due west

    def test_offset_pixel_right_is_east_of_track(self):
        r = camera_attitude_fixed(0, 0, 0, D(-45))
        g = geolocate_pixel(self.K, r, 1000, 360, 20.0)
        self.assertGreater(g.east_m, 0.0)

    def test_projection_roundtrip_many_poses(self):
        # project a ground point, then geolocate the pixel: must return the same point
        for roll, pitch, yaw, mount in [(0, 0, 0, -45), (5, -8, 123, -30), (-12, 4, -77, -60), (3, 3, 200, -80)]:
            r = camera_attitude_fixed(D(roll), D(pitch), D(yaw), D(mount))
            h = 25.0
            d = pixel_ray_ned(self.K, r, 700, 450)
            t = h / d[2]
            gt = (d[0] * t, d[1] * t)
            px = project_ned_to_pixel(self.K, r, (gt[0], gt[1], h))
            self.assertAlmostEqual(px[0], 700, places=4)
            self.assertAlmostEqual(px[1], 450, places=4)
            g = geolocate_pixel(self.K, r, px[0], px[1], h)
            self.assertAlmostEqual(g.north_m, gt[0], places=4)
            self.assertAlmostEqual(g.east_m, gt[1], places=4)

    def test_above_horizon_returns_none(self):
        r = camera_attitude_fixed(0, 0, 0, D(0))  # looking at the horizon
        self.assertIsNone(geolocate_pixel(self.K, r, 640, 100, 20.0))  # above centre = sky
        self.assertIsNone(geolocate_pixel(self.K, r, 640, 360, 20.0))  # horizon itself

    def test_max_range(self):
        r = camera_attitude_fixed(0, 0, 0, D(-5))
        self.assertIsNone(geolocate_pixel(self.K, r, 640, 360, 50.0, max_range_m=300.0))

    def test_on_ground_returns_none(self):
        r = camera_attitude_fixed(0, 0, 0, D(-45))
        self.assertIsNone(geolocate_pixel(self.K, r, 640, 360, 0.2))

    def test_height_error_propagation(self):
        # 10 % height error -> 10 % range error on flat ground (documented sensitivity)
        r = camera_attitude_fixed(0, 0, 0, D(-30))
        g1 = geolocate_pixel(self.K, r, 640, 360, 20.0)
        g2 = geolocate_pixel(self.K, r, 640, 360, 22.0)
        self.assertAlmostEqual(g2.ground_range_m / g1.ground_range_m, 1.1, places=6)


class HeightTest(unittest.TestCase):
    def test_rangefinder_preferred_and_tilt_corrected(self):
        r_nb = euler_to_matrix(D(20), 0, 0)
        h, src = height_above_ground(30.0, 10.0, r_nb)
        self.assertEqual(src, "rangefinder")
        self.assertAlmostEqual(h, 10.0 * math.cos(D(20)), places=6)

    def test_out_of_range_rangefinder_falls_back(self):
        h, src = height_above_ground(30.0, 45.0, None, rangefinder_max_m=40.0)
        self.assertEqual((h, src), (30.0, "relative_alt"))

    def test_no_height(self):
        self.assertEqual(height_above_ground(None, None), (None, "none"))


class EstimatorTest(unittest.TestCase):
    def test_converges_to_constant_velocity(self):
        est = TargetEstimator()
        for k in range(60):
            t = k * 0.1
            est.update(t, 3.0 * t, -1.0 * t)
        self.assertAlmostEqual(est.vn, 3.0, delta=0.05)
        self.assertAlmostEqual(est.ve, -1.0, delta=0.05)
        n, e = est.predict(6.9)
        self.assertAlmostEqual(n, 3.0 * 6.9, delta=0.3)

    def test_rejects_single_outlier(self):
        est = TargetEstimator()
        for k in range(10):
            est.update(k * 0.1, 0.0, 0.0)
        self.assertFalse(est.update(1.0, 200.0, 0.0))
        self.assertLess(abs(est.n), 1.0)

    def test_reinitialises_after_consistent_jump(self):
        est = TargetEstimator()
        for k in range(10):
            est.update(k * 0.1, 0.0, 0.0)
        for k in range(3):
            est.update(1.0 + k * 0.1, 200.0, 0.0)
        self.assertAlmostEqual(est.n, 200.0, delta=1.0)

    def test_speed_cap(self):
        est = TargetEstimator(max_speed_mps=10.0, gate_m=1000.0)
        for k in range(10):
            est.update(k * 0.1, 50.0 * k * 0.1, 0.0)
        self.assertLessEqual(est.speed(), 10.0 + 1e-9)


if __name__ == "__main__":
    unittest.main()
