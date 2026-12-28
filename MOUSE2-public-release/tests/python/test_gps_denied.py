"""Unit tests for GPS-denied navigation: the stream's GPS-health monitor
(scripts/gps_nav_monitor.py), the capability probe collector
(scripts/mavlink_gps_denied.py) and the companion VIO bridge
(scripts/companion/). No pymavlink or hardware needed."""
import csv
import math
import os
import pathlib
import sys
import tempfile
import unittest
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "companion"))

import gps_nav_monitor as gnm  # noqa: E402
import mavlink_gps_denied as gd  # noqa: E402
import providers as prov  # noqa: E402
import vio_bridge as vb  # noqa: E402


def msg(kind, src=(1, 1), **kw):
    m = SimpleNamespace(**kw)
    m.get_type = lambda: kind
    m.get_srcSystem = lambda: src[0]
    m.get_srcComponent = lambda: src[1]
    return m


def param(name, value):
    return msg("PARAM_VALUE", param_id=name.encode(), param_value=float(value))


FLOW_SET2 = {"EK3_SRC1_POSXY": 3, "EK3_SRC1_VELXY": 3, "EK3_SRC2_POSXY": 0, "EK3_SRC2_VELXY": 5}


class Harness:
    def __init__(self, params=FLOW_SET2, **kw):
        self.sent = []
        self.requested = []
        self.m = gnm.NavMonitor(1, self.sent.append, self.requested.append, **kw)
        self.t = 100.0
        for k, v in params.items():
            self.m.handle(param(k, v), self.t)

    def feed(self, seconds, fix=3, sats=12, flow_q=100, rng=2.0, ekf=8 | 16, lua=None, step=0.25):
        events = []
        end = self.t + seconds
        while self.t < end:
            self.t += step
            self.m.handle(msg("GPS_RAW_INT", fix_type=fix, satellites_visible=sats), self.t)
            if flow_q is not None:
                self.m.handle(msg("OPTICAL_FLOW", quality=flow_q), self.t)
            if rng is not None:
                self.m.handle(msg("DISTANCE_SENSOR", orientation=25, current_distance=int(rng * 100)), self.t)
            if ekf is not None:
                self.m.handle(msg("EKF_STATUS_REPORT", flags=ekf), self.t)
            if lua is not None:
                self.m.handle(msg("NAMED_VALUE_FLOAT", name=b"GDN_SRC", value=float(lua)), self.t)
            events += self.m.tick(self.t)
        return events

    def ack(self, result=0):
        self.m.handle(msg("COMMAND_ACK", command=gnm.MAV_CMD_SET_EKF_SOURCE_SET, result=result), self.t)
        return self.m.tick(self.t)


class NavMonitorTests(unittest.TestCase):
    def test_switches_to_flow_after_gps_loss_and_back_with_hysteresis(self):
        h = Harness()
        h.feed(3)
        self.assertEqual(h.sent, [])
        ev = h.feed(1.0, fix=0, sats=0)
        self.assertEqual([e["event"] for e in ev], ["gps_lost"])
        self.assertEqual(h.sent, [], "waits LOST_S before switching")
        h.feed(1.5, fix=0, sats=0)
        self.assertEqual(h.sent, [2])
        ev = h.ack(0)
        self.assertEqual(ev[0]["event"], "switched")
        self.assertEqual(h.m.row_fields(h.t)["navSourceSet"], 2)
        # GPS back: not before RETURN_S (10 s)
        h.feed(5)
        self.assertEqual(h.sent, [2])
        h.feed(6)
        self.assertEqual(h.sent, [2, 1])

    def test_no_switch_without_a_healthy_non_gps_source(self):
        h = Harness()
        h.feed(1)
        ev = h.feed(5, fix=1, flow_q=10)  # flow quality too low
        self.assertEqual(h.sent, [])
        self.assertEqual(ev[0]["event"], "gps_lost")
        h2 = Harness()
        h2.feed(5, fix=0, rng=None)  # no rangefinder
        self.assertEqual(h2.sent, [])

    def test_no_switch_when_set2_is_not_configured_non_gps(self):
        h = Harness(params={"EK3_SRC1_POSXY": 3, "EK3_SRC1_VELXY": 3, "EK3_SRC2_POSXY": 3, "EK3_SRC2_VELXY": 3})
        h.feed(1)
        ev = h.feed(5, fix=0)
        self.assertEqual(h.sent, [])
        self.assertEqual(ev[0]["severity"], "critical")
        self.assertIn("no non-GPS navigation", ev[0]["message"])

    def test_defers_to_the_onboard_switcher(self):
        h = Harness()
        h.feed(1, lua=1)
        h.feed(5, fix=0, lua=2)
        self.assertEqual(h.sent, [])
        f = h.m.row_fields(h.t)
        self.assertEqual(f["navSourceAuthority"], "onboard_script")
        self.assertEqual(f["navSourceSet"], 2)

    def test_auto_switch_off_only_reports(self):
        h = Harness(auto_switch=False)
        h.feed(1)
        h.feed(5, fix=0)
        self.assertEqual(h.sent, [])

    def test_unacknowledged_switch_is_retried_then_reported(self):
        h = Harness()
        h.feed(1)
        ev = h.feed(8, fix=0)
        self.assertEqual(h.sent, [2, 2, 2])
        self.assertIn("switch_failed", [e["event"] for e in ev])

    def test_unknown_set_after_restart_is_confirmed_once_gps_is_steady(self):
        h = Harness()
        h.feed(9)
        self.assertEqual(h.sent, [], "waits RETURN_S of healthy GPS")
        self.assertIsNone(h.m.row_fields(h.t)["navSourceSet"], "unknown, not assumed")
        h.feed(1.5)
        self.assertEqual(h.sent, [1])
        ev = h.ack(0)
        self.assertEqual([(e["event"], e["severity"]) for e in ev], [("source_confirmed", "info")])
        self.assertEqual(h.m.row_fields(h.t)["navSourceSet"], 1)
        h.feed(30)
        self.assertEqual(h.sent, [1], "only once")

    def test_known_set_is_not_reconfirmed(self):
        h = Harness()
        h.m.handle(msg("STATUSTEXT", text=b"Using EKF Source Set 1"), h.t)
        h.feed(30)
        self.assertEqual(h.sent, [])

    def test_no_confirmation_with_auto_switch_off_or_onboard_switcher(self):
        h = Harness(auto_switch=False)
        h.feed(30)
        self.assertEqual(h.sent, [])
        h2 = Harness()
        h2.feed(30, lua=2)
        self.assertEqual(h2.sent, [])

    def test_ekf_position_loss_is_reported(self):
        h = Harness()
        h.feed(1)
        ev = h.feed(1, ekf=1 | 2)
        self.assertIn("ekf_position_lost", [e["event"] for e in ev])

    def test_position_present_is_not_gps_health(self):
        """Old client logic called GPS healthy whenever a position arrived; fix type decides here."""
        h = Harness()
        h.feed(1, fix=1)
        self.assertFalse(h.m.gps_usable(h.t))


class ProbeCollectorTests(unittest.TestCase):
    def test_collects_sensors_params_and_ignores_other_systems(self):
        c = gd.ProbeCollector(1, start=0)
        c.handle(msg("HEARTBEAT", autopilot=3, type=2), 0.1)
        c.handle(msg("HEARTBEAT", src=(1, 197), autopilot=8, type=18), 0.2)
        c.handle(param("FLOW_TYPE", 10), 0.3)
        c.handle(msg("PARAM_VALUE", src=(2, 1), param_id=b"VISO_TYPE", param_value=2.0), 0.3)
        c.handle(msg("OPTICAL_FLOW", quality=51), 0.4)
        c.handle(msg("DISTANCE_SENSOR", orientation=25, current_distance=150, min_distance=20, max_distance=4000), 0.5)
        c.handle(msg("GPS_RAW_INT", fix_type=0, satellites_visible=255, eph=65535, vel_acc=0), 0.6)
        c.handle(msg("NAMED_VALUE_FLOAT", name=b"GDN_SRC", value=2.0), 0.7)
        s = c.snapshot(1.0)
        self.assertEqual(s["autopilot"], "ardupilot")
        self.assertEqual(s["params"], {"FLOW_TYPE": 10.0})
        self.assertTrue(s["messages"]["vioHeartbeat"])
        self.assertEqual(s["messages"]["opticalFlow"]["quality"], 51)
        self.assertEqual(s["messages"]["distanceSensors"][0]["currentM"], 1.5)
        self.assertIsNone(s["messages"]["gpsRaw"]["satellites"])
        self.assertEqual(s["messages"]["luaScript"]["activeSet"], 2)
        self.assertEqual(s["messages"]["luaScript"]["ageMs"], 300)


class FakeMav:
    def __init__(self):
        self.calls = []
        self.mav = self

    def __getattr__(self, name):
        if name.endswith("_send"):
            return lambda *a: self.calls.append((name, a))
        raise AttributeError(name)


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def write_replay(rows):
    fd, path = tempfile.mkstemp(suffix=".csv")
    os.close(fd)
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["t", "x", "y", "z", "roll", "pitch", "yaw", "quality", "reset"])
        w.writeheader()
        w.writerows(rows)
    return path


class VioBridgeTests(unittest.TestCase):
    def test_replay_to_odometry_with_finite_difference_velocity(self):
        # 1 m/s north, yawed 90 deg (facing east): body-forward velocity is 0, body-left... FRD y = -1.
        rows = [{"t": i * 0.05, "x": i * 0.05, "y": 0, "z": -1, "roll": 0, "pitch": 0, "yaw": math.pi / 2,
                 "quality": 80, "reset": 0} for i in range(20)]
        path = write_replay(rows)
        try:
            p = prov.ReplayProvider(path, realtime=False)
            mav, clock = FakeMav(), Clock()
            s = vb.VisionSender(mav, rate_hz=30, clock=clock)
            while True:
                try:
                    pose = p.read()
                except EOFError:
                    break
                clock.t += 0.05
                s.process(pose)
            p.close()
        finally:
            os.unlink(path)
        odo = [a for n, a in mav.calls if n == "odometry_send"]
        self.assertEqual(len(odo), 20)
        last = odo[-1]
        self.assertEqual(last[1], vb.MAV_FRAME_LOCAL_FRD)
        self.assertEqual(last[2], vb.MAV_FRAME_BODY_FRD)
        self.assertAlmostEqual(last[3], 0.95, places=6)
        vx, vy = last[7], last[8]
        self.assertAlmostEqual(vx, 0.0, places=6)  # body forward (east) speed
        self.assertAlmostEqual(vy, -1.0, places=6)  # north = body left = -FRD y
        self.assertEqual(last[17], 80)  # quality
        self.assertEqual(last[15], 0)   # reset counter
        self.assertTrue(math.isnan(odo[0][7]), "no velocity on the first sample")

    def test_rate_limit(self):
        mav, clock = FakeMav(), Clock()
        s = vb.VisionSender(mav, rate_hz=10, clock=clock)
        for i in range(30):  # 30 samples at 100 Hz
            clock.t = i * 0.01
            s.process(prov.Pose(t=i * 0.01, x=0, y=0, z=0, roll=0, pitch=0, yaw=0))
        self.assertEqual(len(mav.calls), 3)

    def test_unannounced_jump_bumps_reset_counter_and_provider_reset_passes_through(self):
        mav, clock = FakeMav(), Clock()
        s = vb.VisionSender(mav, rate_hz=100, clock=clock)
        poses = [(0, 0.0, 0), (1, 0.01, 0), (2, 5.0, 0), (3, 5.01, 0), (4, 0.0, 7)]
        for i, x, reset in poses:
            clock.t = i * 0.02
            s.process(prov.Pose(t=i * 0.02, x=x, y=0, z=0, roll=0, pitch=0, yaw=0, reset_counter=reset))
        resets = [a[15] for n, a in mav.calls]
        self.assertEqual(resets, [0, 0, 1, 1, 8])

    def test_vpe_mode_skips_failed_quality_and_sends_speed(self):
        mav, clock = FakeMav(), Clock()
        s = vb.VisionSender(mav, rate_hz=100, message="vpe", clock=clock)
        s.process(prov.Pose(t=0, x=0, y=0, z=0, roll=0, pitch=0, yaw=0, vx=1, vy=0, vz=0, quality=-1))
        self.assertEqual(mav.calls, [])
        clock.t = 0.1
        s.process(prov.Pose(t=0.1, x=0.1, y=0, z=0, roll=0, pitch=0, yaw=0, vx=1, vy=0, vz=0, quality=50))
        self.assertEqual([n for n, _ in mav.calls], ["vision_position_estimate_send", "vision_speed_estimate_send"])

    def test_non_finite_pose_rejected(self):
        mav = FakeMav()
        s = vb.VisionSender(mav)
        self.assertFalse(s.process(prov.Pose(t=0, x=float("nan"), y=0, z=0, roll=0, pitch=0, yaw=0)))
        self.assertIsNone(prov.pose_from_json(b'{"x": "nan", "y": 0, "z": 0}'))
        self.assertIsNone(prov.pose_from_json(b"not json"))
        self.assertEqual(prov.pose_from_json(b'{"x":1,"y":2,"z":-3,"quality":40}').z, -3.0)

    def test_t265_frame_conversion(self):
        # Camera moved 1 m forward (T265 -z) and 0.5 m up (T265 +y), identity attitude.
        (n, e, d), (roll, pitch, yaw) = prov.t265_to_ned(0.0, 0.5, -1.0, 1, 0, 0, 0)
        self.assertEqual((n, e, d), (1.0, 0.0, -0.5))
        self.assertAlmostEqual(roll, 0, places=6)
        self.assertAlmostEqual(pitch, 0, places=6)
        self.assertAlmostEqual(yaw, 0, places=6)
        # Camera yawed 90 deg right (about T265 -y): NED yaw +90 deg.
        half = math.radians(90) / 2
        q = (math.cos(half), 0.0, -math.sin(half), 0.0)
        _, (roll, pitch, yaw) = prov.t265_to_ned(0, 0, 0, *q)
        self.assertAlmostEqual(math.degrees(yaw), 90.0, places=4)
        self.assertAlmostEqual(roll, 0, places=6)

    def test_mavlink_odometry_passthrough(self):
        q = prov.euler_to_quat(0, 0, math.pi / 2)
        m = msg("ODOMETRY", frame_id=20, time_usec=2_000_000, x=1, y=2, z=-1, q=q, vx=1.0, vy=0.0, vz=0.0,
                quality=70, reset_counter=3)
        p = prov.pose_from_mavlink(m)
        self.assertAlmostEqual(p.vy, 1.0, places=6)  # body forward while facing east = east
        self.assertAlmostEqual(p.yaw, math.pi / 2, places=6)
        self.assertEqual((p.quality, p.reset_counter), (70, 3))
        self.assertIsNone(prov.pose_from_mavlink(msg("ODOMETRY", frame_id=8, time_usec=0, x=0, y=0, z=0,
                                                     q=q, vx=0, vy=0, vz=0)))


if __name__ == "__main__":
    unittest.main()
