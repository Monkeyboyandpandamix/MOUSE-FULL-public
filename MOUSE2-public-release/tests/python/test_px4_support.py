"""PX4 support for GPS-denied navigation and AI follow (no pymavlink, no hardware).

GPS-denied: the stream monitor (scripts/gps_nav_monitor.py) never sends
MAV_CMD_SET_EKF_SOURCE_SET or asks for EK3_* parameters on PX4 and reports what
EKF2 fuses; the probe (scripts/mavlink_gps_denied.py) decodes PX4's byte-wise
integer parameters and ESTIMATOR_SENSOR_FUSION_STATUS; the VIO bridge refuses
VISION_POSITION_ESTIMATE on PX4, drops failed samples and answers TIMESYNC.
Follow: PX4 mode mapping, offboard entry after a setpoint, AMSL frame,
offboard-loss preflight refusal, release to Hold (scripts/companion/follow/vehicle_px4.py).
"""
import pathlib
import struct
import sys
import unittest
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "companion"))

import gps_nav_monitor as gnm  # noqa: E402
import mavlink_gps_denied as gd  # noqa: E402
import providers as prov  # noqa: E402
import vio_bridge as vb  # noqa: E402
from follow import vehicle_px4 as vp  # noqa: E402


def msg(kind, src=(1, 1), **kw):
    m = SimpleNamespace(**kw)
    m.get_type = lambda: kind
    m.get_srcSystem = lambda: src[0]
    m.get_srcComponent = lambda: src[1]
    return m


def fusion_msg(intended, active, sysid=1, compid=1):
    """A raw MAVLink2 ESTIMATOR_SENSOR_FUSION_STATUS frame as pymavlink's MAVLink_unknown carries it."""
    payload = struct.pack("<9f", *([float("nan")] * 9)) + bytes(intended) + bytes(active)
    payload = payload.rstrip(b"\x00")  # MAVLink2 trailing-zero truncation
    hdr = bytes([0xFD, len(payload), 0, 0, 7, sysid, compid, 514 & 0xFF, (514 >> 8) & 0xFF, 0])
    m = SimpleNamespace(data=bytearray(hdr + payload + b"\x00\x00"))
    m.get_type = lambda: "UNKNOWN_514"
    m.get_srcSystem = lambda: 0  # pymavlink does not fill the header of unknown messages
    m.get_srcComponent = lambda: 0
    return m


def flags(gps=0, of=0, ev=0, baro=1, rng=0, mag=1):
    return [gps, of, ev, 0, baro, rng, mag, 0, 0]


class Px4NavMonitorTests(unittest.TestCase):
    def setUp(self):
        self.sent, self.requested = [], []
        self.m = gnm.NavMonitor(1, self.sent.append, self.requested.append, autopilot=12)
        self.t = 100.0

    def feed(self, seconds, fix=3, sats=12, active=None, est=1 | 2 | 8 | 16, step=0.25):
        events = []
        end = self.t + seconds
        while self.t < end:
            self.t += step
            self.m.handle(msg("GPS_RAW_INT", fix_type=fix, satellites_visible=sats), self.t)
            if active is not None:
                self.m.handle(fusion_msg(flags(gps=1, of=1), active), self.t)
            self.m.handle(msg("ESTIMATOR_STATUS", flags=est), self.t)
            events += self.m.tick(self.t)
        return events

    def test_never_switches_or_asks_for_ek3_params_on_px4(self):
        self.feed(5, active=flags(gps=1, of=1, rng=1))
        ev = self.feed(20, fix=0, sats=0, active=flags(of=1, rng=1))
        self.assertEqual(self.sent, [], "no MAV_CMD_SET_EKF_SOURCE_SET on PX4")
        self.assertEqual(self.requested, [], "no EK3_* parameter requests on PX4")
        lost = [e for e in ev if e["event"] == "gps_lost"]
        self.assertEqual(len(lost), 1)
        self.assertIn("optical flow", lost[0]["message"])
        self.assertEqual(lost[0]["severity"], "warning")
        self.assertIn("fusion_stopped", [e["event"] for e in ev])
        row = self.m.row_fields(self.t)
        self.assertEqual(row["navSourceAuthority"], "px4_ekf2")
        self.assertIsNone(row["navSourceSet"])
        self.assertEqual(row["fusedSources"], ["baro", "mag", "of", "rng"])
        self.assertTrue(row["nonGpsReady"])
        self.assertTrue(row["ekfPositionOk"])

    def test_gps_lost_with_nothing_fused_is_critical(self):
        self.feed(3, active=flags(gps=1))
        ev = self.feed(3, fix=0, sats=0, active=flags(), est=1 | 2)
        lost = [e for e in ev if e["event"] == "gps_lost"]
        self.assertEqual(lost[0]["severity"], "critical")
        self.assertIn("ekf_position_lost", [e["event"] for e in ev])

    def test_no_gps_restored_event_on_start_and_any_gps_instance_counts(self):
        ev = self.feed(3, active=flags(gps=2))  # GPS instance 1 only (bitmask 0b10)
        self.assertNotIn("gps_restored", [e["event"] for e in ev])
        self.assertIn("gps", self.m.row_fields(self.t)["fusedSources"])
        self.feed(3, fix=0, sats=0, active=flags())
        ev = self.feed(3, active=flags(gps=1))
        self.assertIn("gps_restored", [e["event"] for e in ev])

    def test_estimator_gps_glitch_bit_is_not_read_as_uninitialised(self):
        self.assertEqual(gnm.px4_estimator_flags_to_ekf(1024 | 16 | 8), 32768 | 16 | 8)
        self.assertTrue(gnm.ekf_position_ok(gnm.px4_estimator_flags_to_ekf(1024 | 16)))

    def test_px4_detected_from_heartbeat_when_not_given(self):
        m = gnm.NavMonitor(1, self.sent.append, self.requested.append)
        m.handle(msg("HEARTBEAT", autopilot=12, type=2), 1.0)
        self.assertTrue(m.px4)
        m2 = gnm.NavMonitor(1, self.sent.append, self.requested.append)
        m2.handle(msg("HEARTBEAT", src=(1, 190), autopilot=8, type=6), 1.0)
        m2.handle(msg("HEARTBEAT", autopilot=3, type=2), 1.1)
        self.assertFalse(m2.px4)

    def test_fusion_status_from_another_system_is_ignored(self):
        self.m.handle(fusion_msg(flags(gps=1), flags(gps=1), sysid=2), 1.0)
        self.assertIsNone(self.m.fusion)


class Px4ProbeTests(unittest.TestCase):
    def test_bytewise_int_params_and_px4_messages(self):
        c = gd.ProbeCollector(1, start=0)
        c.handle(msg("HEARTBEAT", autopilot=12, type=2), 0.1)
        enc = gd.px4_encode_param(8191, 6)
        c.handle(msg("PARAM_VALUE", param_id=b"EKF2_SENS_EN", param_value=enc, param_type=6), 0.2)
        c.handle(msg("PARAM_VALUE", param_id=b"COM_POS_FS_EPH", param_value=5.0, param_type=9), 0.2)
        c.handle(msg("OPTICAL_FLOW_RAD", quality=200), 0.3)
        c.handle(msg("ESTIMATOR_STATUS", flags=0x1F), 0.3)
        c.handle(msg("ODOMETRY"), 0.4)  # PX4's own estimate on its stream: not VIO
        c.handle(fusion_msg(flags(gps=1, ev=1), flags(gps=1)), 0.5)
        s = c.snapshot(1.0)
        self.assertEqual(s["autopilot"], "px4")
        self.assertEqual(s["params"], {"EKF2_SENS_EN": 8191.0, "COM_POS_FS_EPH": 5.0})
        self.assertEqual(s["messages"]["opticalFlow"]["quality"], 200)
        self.assertEqual(s["messages"]["estimator"]["flags"], 0x1F)
        self.assertIsNone(s["messages"]["extNav"])
        self.assertEqual(s["messages"]["fusion"]["intended"][2], 1)
        self.assertEqual(s["messages"]["fusion"]["active"][:3], [1, 0, 0])
        c.handle(msg("ODOMETRY", src=(1, 197)), 0.6)
        self.assertEqual(c.snapshot(1.0)["messages"]["extNav"]["count"], 1)

    def test_param_encoding_round_trip(self):
        for v in (0, 1, 5, 7, 8191, -1):
            self.assertEqual(gd.px4_decode_param(gd.px4_encode_param(v, 6), 6), v)
        self.assertEqual(gd.px4_decode_param(0.95, 9), 0.95)
        self.assertEqual(vp.decode_param(gd.px4_encode_param(5, 6), 6), 5)

    def test_param_list_validation(self):
        self.assertEqual(gd.parse_param_list('[{"name": "ekf2_of_ctrl", "value": 1}]'), [("EKF2_OF_CTRL", 1.0)])
        for bad in ("[]", '[{"name": "", "value": 1}]', '[{"name": "X", "value": "nan"}]', "{}"):
            with self.assertRaises(Exception):
                gd.parse_param_list(bad)


class FakeMav:
    def __init__(self):
        self.calls = []
        self.mav = self
        self.srcSystem, self.srcComponent = 255, 190

    def __getattr__(self, name):
        if name.endswith("_send"):
            return lambda *a: self.calls.append((name, a))
        raise AttributeError(name)


class Px4VioBridgeTests(unittest.TestCase):
    def test_vpe_refused_and_failed_quality_dropped_on_px4(self):
        s = vb.VisionSender(FakeMav(), message="vpe")
        self.assertIsNotNone(s.set_autopilot(12))
        self.assertIsNone(vb.VisionSender(FakeMav(), message="vpe").set_autopilot(3))
        mav = FakeMav()
        clock = [0.0]
        s = vb.VisionSender(mav, clock=lambda: clock[0])
        self.assertIsNone(s.set_autopilot(12))
        self.assertFalse(s.process(prov.Pose(t=0.0, x=0, y=0, z=0, roll=0, pitch=0, yaw=0, quality=-1)))
        clock[0] = 1.0
        self.assertTrue(s.process(prov.Pose(t=1.0, x=0, y=0, z=0, roll=0, pitch=0, yaw=0, quality=50)))
        name, args = mav.calls[-1]
        self.assertEqual(name, "odometry_send")
        self.assertEqual(args[1:3], (vb.MAV_FRAME_LOCAL_FRD, vb.MAV_FRAME_BODY_FRD))

    def test_timesync_reply(self):
        self.assertEqual(vb.timesync_reply(SimpleNamespace(tc1=0, ts1=123), 456), (456, 123))
        self.assertIsNone(vb.timesync_reply(SimpleNamespace(tc1=9, ts1=123), 456))


class FakeLink:
    def __init__(self):
        self.mav = FakeMav()
        self.cmds = []
        self.mode = "LOITER"
        self.home = (47.0, 8.0, 488.0)
        self.target_system, self.target_component = 1, 1
        self.gimbal_device_id = 0
        self.t = 0.0

    def clock(self):
        return self.t

    def _cmd_long(self, command, *params):
        self.cmds.append((command, params))


class Px4FollowTests(unittest.TestCase):
    def test_mode_names(self):
        self.assertEqual(vp.px4_mode_name(6 << 16), "GUIDED")
        self.assertEqual(vp.px4_mode_name((4 << 16) | (3 << 24)), "LOITER")
        self.assertEqual(vp.px4_mode_name(3 << 16), "POSHOLD")
        self.assertEqual(vp.px4_mode_name(2 << 16), "ALT_HOLD")
        self.assertEqual(vp.px4_mode_name((4 << 16) | (5 << 24)), "RTL")
        self.assertEqual(vp.px4_mode_name((4 << 16) | (4 << 24)), "AUTO")

    def test_preflight_requires_a_holding_offboard_loss_action(self):
        for act in (0, 1, 2, 6, 7):
            refusal, _ = vp.preflight_check({"COM_OBL_RC_ACT": act, "MAV_FWDEXTSP": 1})
            self.assertIsNotNone(refusal, act)
        self.assertIsNotNone(vp.preflight_check({})[0])
        self.assertIsNotNone(vp.preflight_check({"COM_OBL_RC_ACT": 5, "MAV_FWDEXTSP": 0})[0])
        refusal, carrot = vp.preflight_check({"COM_OBL_RC_ACT": 5, "MAV_FWDEXTSP": 1, "MPC_XY_P": 0.5})
        self.assertIsNone(refusal)
        self.assertAlmostEqual(carrot, 2.0)  # max_speed * 2 s at P = 0.5 -> P * d = max_speed

    def test_offboard_requested_only_after_a_setpoint_in_amsl(self):
        link = FakeLink()
        ops = vp.Px4Ops(link)
        ops.set_mode("GUIDED")
        self.assertEqual(link.cmds, [], "no mode change before a setpoint was sent")
        ops.set_speed(4.0)
        ops.position_target(47.0001, 8.0, 15.0, 0.5, 1, 2)
        name, args = link.mav.calls[-1]
        self.assertEqual(name, "set_position_target_global_int_send")
        self.assertEqual(args[3], vp.MAV_FRAME_GLOBAL_INT)
        self.assertAlmostEqual(args[7], 488.0 + 15.0)
        self.assertEqual(link.cmds[-1], (vp.MAV_CMD_DO_SET_MODE, (1, vp.MAIN_OFFBOARD, 0)))
        link.mode = "GUIDED"
        n = len(link.cmds)
        ops.position_target(47.0001, 8.0, 15.0, 0.5, 1, 2)
        self.assertEqual(len(link.cmds), n, "no more mode requests once in offboard")
        ops.release()
        self.assertEqual(link.cmds[-1], (vp.MAV_CMD_DO_SET_MODE, (1, vp.MAIN_AUTO, vp.AUTO_LOITER)))

    def test_release_keeps_a_commanded_rtl(self):
        link = FakeLink()
        link.mode = "GUIDED"
        ops = vp.Px4Ops(link)
        ops.set_mode("RTL")
        n = len(link.cmds)
        ops.release()
        self.assertEqual(len(link.cmds), n)

    def test_offboard_request_window_expires(self):
        link = FakeLink()
        ops = vp.Px4Ops(link)
        ops.set_mode("GUIDED")
        link.t = 5.0
        ops.position_target(47.0, 8.0, 15.0, None, 1, 2)
        self.assertEqual(link.cmds, [])


if __name__ == "__main__":
    unittest.main()
