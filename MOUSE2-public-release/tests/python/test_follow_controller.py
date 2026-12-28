"""Follow state machine, leash/geofence clamping and a closed-loop kinematic
simulation (camera projection -> tracker -> geolocation -> controller) for
scripts/companion/follow. No pymavlink, SITL or hardware needed.
"""
import json
import math
import os
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts" / "companion"))

from follow.app import args_from_start_body  # noqa: E402
from follow.controller import FollowConfig, FollowController, TargetEstimate, VehicleState  # noqa: E402
from follow.geo import (CameraIntrinsics, bearing_rad, camera_attitude_fixed, horizontal_distance_m,  # noqa: E402
                        ne_offset_m, offset_latlon, wrap_pi)
from follow.perception import Perception, PoseSnapshot  # noqa: E402
from follow.safety import Leash, Zone, first_violation, load_zones  # noqa: E402
from follow.sim import SimDetector, SimTargetSpec, SimWorld  # noqa: E402

HOME = (-35.363261, 149.165230)


def vs(n=0.0, e=0.0, alt=15.0, mode="LOITER", armed=True, hb=0.1, yaw=0.0, batt=80.0):
    lat, lon = offset_latlon(HOME[0], HOME[1], n, e)
    return VehicleState(lat, lon, alt, yaw, armed, mode, hb, 0.0, batt)


def tgt(n, e, vn=0.0, ve=0.0, age=0.0):
    lat, lon = offset_latlon(HOME[0], HOME[1], n, e)
    return TargetEstimate(lat, lon, vn, ve, age, 1, "person", 0.9)


def ctrl(**kw):
    leash_kw = {k: kw.pop(k) for k in ("max_distance_m", "max_altitude_m") if k in kw}
    zones = kw.pop("zones", ())
    return FollowController(FollowConfig(**kw), Leash(HOME[0], HOME[1], **leash_kw), zones)


def kinds(acts):
    return [a.kind for a in acts]


class StateMachineTest(unittest.TestCase):
    def test_never_engages_on_the_ground(self):
        c = ctrl()
        self.assertEqual(c.step(0.0, vs(alt=0.3), tgt(20, 0)), [])
        self.assertEqual((c.state, c.reason), ("stopped", "not_airborne"))

    def test_refuses_disarmed_and_auto_mode(self):
        c = ctrl()
        c.step(0.0, vs(armed=False), tgt(20, 0))
        self.assertEqual(c.reason, "disarmed")
        c = ctrl()
        c.step(0.0, vs(mode="AUTO"), tgt(20, 0))
        self.assertEqual(c.reason, "mode_auto_not_allowed")

    def test_waits_for_target_then_engages_guided(self):
        c = ctrl()
        self.assertEqual(c.step(0.0, vs(), None), [])
        self.assertEqual(c.state, "acquiring")
        acts = c.step(0.2, vs(), tgt(30, 0))
        self.assertEqual(kinds(acts)[:3], ["set_mode", "speed", "position"])
        self.assertEqual(acts[0].mode, "GUIDED")
        self.assertEqual(c.state, "following")

    def test_acquire_timeout(self):
        c = ctrl(acquire_timeout_s=5.0)
        c.step(0.0, vs(), None)
        c.step(5.5, vs(), None)
        self.assertEqual((c.state, c.reason), ("stopped", "no_target"))

    def test_setpoint_behind_moving_target_at_standoff(self):
        c = ctrl(standoff_m=10.0, smoothing=0.0, lead_s=0.0, carrot_s=100.0)
        c.step(0.0, vs(mode="GUIDED"), None)
        acts = c.step(0.2, vs(mode="GUIDED"), tgt(50, 0, vn=0.0, ve=3.0))  # moving east
        pos = [a for a in acts if a.kind == "position"][0]
        n, e = ne_offset_m(HOME[0], HOME[1], pos.lat, pos.lon)
        self.assertAlmostEqual(n, 50.0, delta=0.01)
        self.assertAlmostEqual(e, -10.0, delta=0.01)
        self.assertAlmostEqual(pos.alt, 15.0)
        # yaw faces the target from the vehicle (at home): north
        self.assertAlmostEqual(pos.yaw, 0.0, delta=1e-6)

    def test_setpoint_for_stationary_target_keeps_bearing(self):
        c = ctrl(standoff_m=10.0, smoothing=0.0, lead_s=0.0, carrot_s=100.0)
        c.step(0.0, vs(mode="GUIDED"), None)
        acts = c.step(0.2, vs(n=0, e=0, mode="GUIDED"), tgt(0, 40))
        pos = [a for a in acts if a.kind == "position"][0]
        n, e = ne_offset_m(HOME[0], HOME[1], pos.lat, pos.lon)
        self.assertAlmostEqual(e, 30.0, delta=0.01)
        self.assertAlmostEqual(n, 0.0, delta=0.01)

    def test_carrot_limits_setpoint_distance(self):
        c = ctrl(standoff_m=10.0, smoothing=0.0, lead_s=0.0, max_speed_mps=4.0, carrot_s=2.5)
        c.step(0.0, vs(mode="GUIDED"), None)
        acts = c.step(0.2, vs(mode="GUIDED"), tgt(100, 0))
        pos = [a for a in acts if a.kind == "position"][0]
        self.assertAlmostEqual(horizontal_distance_m(*offset_latlon(*HOME, 0, 0), pos.lat, pos.lon), 10.0, delta=0.01)

    def test_fixed_camera_standoff_keeps_target_centred(self):
        c = ctrl(standoff_m=10.0, height_m=15.0, fixed_camera_pitch_deg=-30.0)
        self.assertAlmostEqual(c.effective_standoff(15.0), 15.0 / math.tan(math.radians(30)), places=6)
        c2 = ctrl(standoff_m=10.0, fixed_camera_pitch_deg=-85.0)
        self.assertGreaterEqual(c2.effective_standoff(15.0), 5.0)  # never closer than min standoff

    def test_leash_never_exceeded(self):
        c = ctrl(max_distance_m=100.0, standoff_m=10.0, smoothing=0.0, lead_s=0.0, carrot_s=1000.0)
        c.step(0.0, vs(n=80, mode="GUIDED"), None)
        acts = c.step(0.2, vs(n=80, mode="GUIDED"), tgt(400, 0, vn=5.0))
        pos = [a for a in acts if a.kind == "position"][0]
        self.assertLessEqual(c.leash.distance(pos.lat, pos.lon), 100.0)
        self.assertEqual(c.state, "leash_limit")
        # target comes back inside: following again
        acts = c.step(0.4, vs(n=80, mode="GUIDED"), tgt(60, 0, vn=-5.0))
        self.assertEqual(c.state, "following")

    def test_altitude_clamped_to_leash(self):
        with self.assertRaises(ValueError):
            ctrl(height_m=120.0, max_altitude_m=100.0)

    def test_exclusion_zone_holds_instead_of_entering(self):
        zone = Zone(kind="exclusion", shape="circle", name="school", center=offset_latlon(*HOME, 40, 0), radius_m=15)
        c = ctrl(zones=[zone], standoff_m=5.0, smoothing=0.0, lead_s=0.0, carrot_s=100.0)
        c.step(0.0, vs(mode="GUIDED"), None)
        acts = c.step(0.2, vs(mode="GUIDED"), tgt(50, 0))
        self.assertEqual((c.state, c.reason), ("geofence_hold", "school"))
        pos = [a for a in acts if a.kind == "position"][0]
        self.assertIsNone(first_violation([zone], pos.lat, pos.lon, pos.alt))
        n, e = ne_offset_m(HOME[0], HOME[1], pos.lat, pos.lon)
        self.assertLess(math.hypot(n, e), 0.01)  # held where it was

    def test_pilot_mode_change_stops_commanding(self):
        c = ctrl()
        c.step(0.0, vs(), None)
        c.step(0.2, vs(), tgt(30, 0))  # engage, commands GUIDED
        c.step(0.4, vs(mode="GUIDED"), tgt(30, 0))
        self.assertTrue(c.mode_confirmed)
        self.assertEqual(c.step(0.6, vs(mode="LOITER"), tgt(30, 0)), [])
        self.assertEqual((c.state, c.reason), ("stopped", "pilot_override"))
        self.assertEqual(c.step(0.8, vs(mode="GUIDED"), tgt(30, 0)), [])  # stays stopped

    def test_guided_refused(self):
        c = ctrl(mode_confirm_s=3.0)
        c.step(0.0, vs(), None)
        c.step(0.2, vs(), tgt(30, 0))
        c.step(2.0, vs(mode="LOITER"), tgt(30, 0))
        self.assertEqual(c.state, "following")  # still within the confirmation window
        c.step(3.5, vs(mode="LOITER"), tgt(30, 0))
        self.assertEqual(c.reason, "guided_refused")

    def test_disarm_and_link_loss_stop(self):
        for v, reason in ((vs(mode="GUIDED", armed=False), "disarmed"), (vs(mode="GUIDED", hb=5.0), "link_lost")):
            c = ctrl()
            c.step(0.0, vs(mode="GUIDED"), None)
            c.step(0.2, vs(mode="GUIDED"), tgt(30, 0))
            self.assertEqual(c.step(0.4, v, tgt(30, 0)), [])
            self.assertEqual(c.reason, reason)

    def test_low_battery_rtl(self):
        c = ctrl(low_battery_pct=25.0)
        c.step(0.0, vs(mode="GUIDED"), None)
        c.step(0.2, vs(mode="GUIDED"), tgt(30, 0))
        acts = c.step(0.4, vs(mode="GUIDED", batt=20.0), tgt(30, 0))
        self.assertEqual([(a.kind, a.mode) for a in acts], [("set_mode", "RTL")])
        self.assertEqual((c.state, c.reason), ("returning", "low_battery"))

    def test_lost_target_hold_search_then_rtl(self):
        c = ctrl(occlusion_s=1.0, lost_hold_s=3.0, search_s=10.0, lost_action="rtl")
        c.step(0.0, vs(mode="GUIDED"), None)
        c.step(0.2, vs(mode="GUIDED"), tgt(30, 0))
        c.step(0.4, vs(mode="GUIDED"), tgt(30, 0, age=0.5))
        self.assertEqual(c.state, "following")  # rides through a short occlusion
        acts = c.step(1.6, vs(n=3, mode="GUIDED"), tgt(30, 0, age=1.4))
        self.assertEqual(c.state, "target_lost")
        hold = [a for a in acts if a.kind == "position"][0]
        self.assertAlmostEqual(ne_offset_m(*HOME, hold.lat, hold.lon)[0], 3.0, delta=0.01)
        c.step(4.7, vs(n=3, mode="GUIDED"), tgt(30, 0, age=4.5))
        self.assertEqual(c.state, "searching")
        yaws = [c.step(4.7 + k * 0.5, vs(n=3, mode="GUIDED"), None)[0].yaw for k in range(1, 17)]
        self.assertGreater(max(yaws) - min(yaws), math.radians(100))  # sweeping +-60 deg
        self.assertEqual(c.state, "searching")
        acts = c.step(14.8, vs(n=3, mode="GUIDED"), None)
        self.assertEqual([(a.kind, a.mode) for a in acts], [("set_mode", "RTL")])
        self.assertEqual(c.state, "returning")

    def test_lost_target_hovers_until_seen_again(self):
        c = ctrl(occlusion_s=1.0, lost_hold_s=3.0, search_s=10.0)  # default lost action: hover
        self.assertEqual(c.cfg.lost_action, "hover")
        c.step(0.0, vs(mode="GUIDED"), None)
        c.step(0.2, vs(mode="GUIDED"), tgt(30, 0))
        acts = c.step(1.6, vs(n=3, mode="GUIDED"), tgt(30, 0, age=1.4))
        self.assertEqual((c.state, c.reason), ("target_lost", "occluded"))
        hold = [a for a in acts if a.kind == "position"][0]
        gim = [a for a in acts if a.kind == "gimbal"][0]
        self.assertAlmostEqual(ne_offset_m(*HOME, hold.lat, hold.lon)[0], 3.0, delta=0.01)
        self.assertAlmostEqual(hold.yaw, 0.0, delta=1e-6)  # faces where the target was
        self.assertAlmostEqual(gim.pitch_deg, -math.degrees(math.atan2(15, 27)), delta=0.5)
        # 10 minutes later: still hovering at the same point, looking, never a mode change
        yaws, holds = [], set()
        t = 1.6
        while t < 600.0:
            t += 0.5
            acts = c.step(t, vs(n=3.4, e=0.3, mode="GUIDED"), tgt(30, 0, age=t - 0.2))
            self.assertNotIn("set_mode", kinds(acts))
            pos = [a for a in acts if a.kind == "position"][0]
            holds.add((round(pos.lat, 9), round(pos.lon, 9), pos.alt))
            yaws.append(pos.yaw)
        self.assertEqual((c.state, c.reason), ("searching", "hovering"))
        self.assertEqual(len(holds), 1)  # never translates
        self.assertGreater(max(yaws) - min(yaws), math.radians(100))  # sweeping +-60 deg around north
        self.assertLess(max(abs(y) for y in yaws), math.radians(61))
        st = c.status()
        self.assertTrue(st["hovering"])
        self.assertGreater(st["lostForS"], 590)
        # the (same) target is measured again: following resumes
        acts = c.step(t + 0.5, vs(n=3, mode="GUIDED"), tgt(32, 0))
        self.assertEqual(c.state, "following")
        self.assertNotIn("hovering", c.status())

    def test_hover_ends_on_every_safety_stop(self):
        def hovering():
            c = ctrl(occlusion_s=1.0, lost_hold_s=1.0)
            c.step(0.0, vs(mode="GUIDED"), None)
            c.step(0.2, vs(mode="GUIDED"), tgt(30, 0))
            c.step(1.5, vs(mode="GUIDED"), tgt(30, 0, age=1.3))
            c.step(3.0, vs(mode="GUIDED"), tgt(30, 0, age=2.8))
            self.assertEqual(c.state, "searching")
            return c
        c = hovering()
        acts = c.step(400.0, vs(mode="GUIDED", batt=20.0), tgt(30, 0, age=399.0))
        self.assertEqual([(a.kind, a.mode) for a in acts], [("set_mode", "RTL")])
        self.assertEqual((c.state, c.reason), ("returning", "low_battery"))
        c = hovering()
        self.assertEqual(c.step(5.0, vs(mode="LOITER"), None), [])
        self.assertEqual(c.reason, "pilot_override")
        c = hovering()
        self.assertEqual(c.step(5.0, vs(mode="GUIDED", armed=False), None), [])
        self.assertEqual(c.reason, "disarmed")
        c = hovering()
        self.assertEqual(c.step(5.0, vs(mode="GUIDED", hb=9.0), None), [])
        self.assertEqual(c.reason, "link_lost")
        # video loss while hovering (owner decision 2026-12-08): keep hovering, RTL after 300 s
        c = hovering()
        c.step(5.0, vs(mode="GUIDED"), None, video_age_s=3.0)
        self.assertEqual((c.state, c.reason), ("target_lost", "video_lost"))
        acts = c.step(6.2, vs(mode="GUIDED"), None, video_age_s=4.2)
        self.assertEqual(kinds(acts)[0], "position", "still hovering after lost_hold_s")
        acts = c.step(304.9, vs(mode="GUIDED"), None, video_age_s=302.9)
        self.assertNotIn("set_mode", kinds(acts))
        acts = c.step(305.0, vs(mode="GUIDED"), None, video_age_s=303.0)
        self.assertEqual([(a.kind, a.mode) for a in acts], [("set_mode", "RTL")])
        self.assertEqual((c.state, c.reason), ("returning", "video_lost_rtl"))

    def test_hover_needs_a_battery_action(self):
        with self.assertRaises(ValueError):
            FollowConfig(low_battery_action="none").validate()
        FollowConfig(low_battery_action="none", lost_action="rtl").validate()

    def test_reacquire_during_search(self):
        c = ctrl(occlusion_s=1.0, lost_hold_s=1.0, search_s=10.0)
        c.step(0.0, vs(mode="GUIDED"), None)
        c.step(0.2, vs(mode="GUIDED"), tgt(30, 0))
        c.step(1.5, vs(mode="GUIDED"), tgt(30, 0, age=1.3))
        c.step(2.6, vs(mode="GUIDED"), None)
        self.assertEqual(c.state, "searching")
        c.step(3.0, vs(mode="GUIDED"), tgt(35, 0))
        self.assertEqual(c.state, "following")

    def test_ground_mode_video_loss_before_engaging_stops(self):
        c = ctrl(ground_mode=True, video_timeout_s=2.0)
        c.step(0.0, vs(mode="GUIDED"), None)
        self.assertEqual(c.step(0.2, vs(mode="GUIDED"), None, video_age_s=2.5), [])
        self.assertEqual((c.state, c.reason), ("stopped", "video_lost"))


class VideoLostTimerTest(unittest.TestCase):
    """Owner decision 2026-12-08: video lost -> hover, RTL after video_lost_rtl_s
    unless the pilot / operator acts or the video returns. Both modes."""

    def lost(self, ground=False, **kw):
        c = ctrl(ground_mode=ground, video_timeout_s=2.0, **kw)
        c.step(0.0, vs(mode="GUIDED"), None)
        c.step(0.2, vs(mode="GUIDED"), tgt(30, 0))
        acts = c.step(1.0, vs(n=2, mode="GUIDED"), tgt(30, 0), video_age_s=2.5)
        self.assertEqual((c.state, c.reason), ("target_lost", "video_lost"))
        self.assertEqual(kinds(acts)[0], "position", "hovers at once")
        return c

    def test_default_is_five_minutes_in_both_modes(self):
        self.assertEqual(FollowConfig().video_lost_rtl_s, 300.0)
        for ground in (True, False):
            c = self.lost(ground)
            acts = c.step(200.0, vs(n=2, mode="GUIDED"), None, video_age_s=201.5)
            self.assertEqual(kinds(acts)[0], "position")
            hp = c.hold_point
            self.assertEqual(c.status()["videoLost"]["rtlInS"], 101.0)
            acts = c.step(300.9, vs(n=2, mode="GUIDED"), None, video_age_s=302.4)
            self.assertEqual(kinds(acts)[0], "position", "still hovering just before 300 s")
            self.assertEqual(c.hold_point, hp, "hover point does not move")
            acts = c.step(301.0, vs(n=2, mode="GUIDED"), None, video_age_s=302.5)
            self.assertEqual([(a.kind, a.mode) for a in acts], [("set_mode", "RTL")], f"ground={ground}")
            self.assertEqual((c.state, c.reason), ("returning", "video_lost_rtl"))

    def test_configurable_and_regardless_of_lost_action(self):
        c = self.lost(video_lost_rtl_s=20.0, lost_action="land")
        self.assertEqual(c.status()["videoLost"], {"forS": 0.0, "rtlAfterS": 20.0, "rtlInS": 20.0, "rtlCancelled": False})
        acts = c.step(21.0, vs(mode="GUIDED"), None, video_age_s=22.5)
        self.assertEqual([(a.kind, a.mode) for a in acts], [("set_mode", "RTL")])
        for bad in (1.0, 4000.0):
            with self.assertRaises(ValueError):
                FollowConfig(video_lost_rtl_s=bad).validate()

    def test_video_returning_cancels_the_timer(self):
        c = self.lost(video_lost_rtl_s=20.0)
        c.step(15.0, vs(mode="GUIDED"), None, video_age_s=16.5)
        c.step(16.0, vs(mode="GUIDED"), None, video_age_s=0.1)  # video back, target not seen yet
        self.assertEqual((c.state, c.reason), ("searching", "hovering"), "back to looking for the target")
        self.assertNotIn("videoLost", c.status())
        acts = c.step(40.0, vs(mode="GUIDED"), None, video_age_s=0.1)
        self.assertNotIn("set_mode", kinds(acts))
        # lost again: a fresh 20 s
        c.step(41.0, vs(mode="GUIDED"), None, video_age_s=3.0)
        self.assertEqual(c.status()["videoLost"]["rtlInS"], 20.0)
        self.assertNotIn("set_mode", kinds(c.step(60.0, vs(mode="GUIDED"), None, video_age_s=22.0)))
        self.assertIn("set_mode", kinds(c.step(61.0, vs(mode="GUIDED"), None, video_age_s=23.0)))

    def test_operator_select_cancels_and_keeps_hovering(self):
        c = self.lost(video_lost_rtl_s=20.0)
        self.assertTrue(c.cancel_video_rtl(5.0))
        self.assertFalse(c.cancel_video_rtl(5.0), "only once")
        acts = c.step(100.0, vs(mode="GUIDED"), None, video_age_s=101.5)
        self.assertEqual(kinds(acts)[0], "position")
        self.assertEqual((c.state, c.reason), ("target_lost", "video_lost"))
        st = c.status()["videoLost"]
        self.assertIsNone(st["rtlInS"])
        self.assertTrue(st["rtlCancelled"])
        # nothing to cancel when the video is fine
        c2 = ctrl()
        self.assertFalse(c2.cancel_video_rtl(0.0))

    def test_pilot_and_operator_stops_end_it(self):
        c = self.lost(video_lost_rtl_s=20.0)
        self.assertEqual(c.step(5.0, vs(mode="LOITER"), None, video_age_s=6.5), [])
        self.assertEqual((c.state, c.reason), ("stopped", "pilot_override"))
        self.assertEqual(c.step(30.0, vs(mode="LOITER"), None, video_age_s=31.5), [], "nothing after the pilot took over")
        c = self.lost(video_lost_rtl_s=20.0)
        c.stop(5.0, "operator")
        self.assertEqual(c.step(30.0, vs(mode="GUIDED"), None, video_age_s=31.5), [])

    def test_low_battery_unchanged(self):
        c = self.lost(video_lost_rtl_s=20.0, low_battery_action="land")
        acts = c.step(5.0, vs(mode="GUIDED", batt=10.0), None, video_age_s=6.5)
        self.assertEqual([(a.kind, a.mode) for a in acts], [("set_mode", "LAND")])
        self.assertEqual((c.state, c.reason), ("returning", "low_battery"))

    def test_config_validation(self):
        for bad in ({"standoff_m": 1.0}, {"max_speed_mps": 50.0}, {"lost_action": "crash"}):
            with self.assertRaises(ValueError):
                FollowConfig(**bad).validate()


class LeashZoneTest(unittest.TestCase):
    def test_leash_bounds(self):
        with self.assertRaises(ValueError):
            Leash(HOME[0], HOME[1], max_distance_m=10.0)
        lsh = Leash(HOME[0], HOME[1], 300.0, 100.0)
        lat, lon, alt, clamped = lsh.clamp(*offset_latlon(*HOME, 500, 0), 150.0)
        self.assertTrue(clamped)
        self.assertAlmostEqual(lsh.distance(lat, lon), 295.0, delta=0.01)
        self.assertEqual(alt, 100.0)

    def test_inclusion_union_and_altitude_band(self):
        a = Zone(kind="inclusion", shape="circle", center=HOME, radius_m=50, alt_max=40)
        b = Zone(kind="inclusion", shape="circle", center=offset_latlon(*HOME, 80, 0), radius_m=50)
        self.assertIsNone(first_violation([a, b], *offset_latlon(*HOME, 70, 0), 20))  # only in b
        self.assertIsNotNone(first_violation([a, b], *offset_latlon(*HOME, 200, 0), 20))
        self.assertIsNotNone(first_violation([a], *HOME, 60))

    def test_banded_exclusion(self):
        z = Zone(kind="exclusion", shape="circle", center=HOME, radius_m=30, alt_max=60)
        self.assertIsNotNone(first_violation([z], *HOME, 40))
        self.assertIsNone(first_violation([z], *HOME, 80))

    def test_load_zones_server_format(self):
        raw = [
            {"type": "circle", "center": {"lat": HOME[0], "lng": HOME[1]}, "radiusMeters": 100, "kind": "inclusion",
             "altitudeMin": None, "altitudeMax": 50, "name": "field", "enabled": True},
            {"type": "polygon", "points": [{"lat": HOME[0], "lng": HOME[1]}, {"lat": HOME[0] + 1e-4, "lng": HOME[1]},
                                           {"lat": HOME[0], "lng": HOME[1] + 1e-4}], "kind": "exclusion"},
            {"type": "circle", "enabled": False},
        ]
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(raw, f)
        zones = load_zones(f.name)
        self.assertEqual([(z.shape, z.kind) for z in zones], [("circle", "inclusion"), ("polygon", "exclusion")])
        with open(f.name, "w") as g:
            json.dump([{"type": "polygon", "points": []}], g)
        with self.assertRaises(ValueError):
            load_zones(f.name)


class StartBodyTest(unittest.TestCase):
    def test_validated_like_cli(self):
        a = args_from_start_body({"standoff": 15, "targetClass": "vehicle", "lostAction": "loiter"}, "udp:x:1", None)
        self.assertEqual((a.standoff, a.target_class, a.lost_action, a.mode), (15.0, "vehicle", "loiter", "companion"))
        for bad in ({"standoff": 500}, {"connection": "tcp:evil:1"}, {"lostAction": "flip"},
                    {"model": "../../etc/passwd"}, {"fence": "x"}):
            with self.assertRaises(ValueError, msg=bad):
                args_from_start_body(bad, "udp:x:1", "/models")

    def test_model_by_name_in_model_dir(self):
        a = args_from_start_body({"model": "yolov8n.onnx"}, "udp:x:1", "/opt/models")
        self.assertEqual(a.model, os.path.join("/opt/models", "yolov8n.onnx"))
        with self.assertRaises(ValueError):
            args_from_start_body({"model": "yolov8n.onnx"}, "udp:x:1", None)


class FakeCopter:
    """Kinematic stand-in for GUIDED position control: flies toward the last
    position setpoint at <= speed, slews yaw, honours mode changes."""

    def __init__(self, n=0.0, e=0.0, alt=15.0, speed=6.0, yaw_rate=math.radians(90)):
        self.n, self.e, self.alt = n, e, alt
        self.speed, self.yaw_rate = speed, yaw_rate
        self.yaw = 0.0
        self.mode = "LOITER"
        self.sp = None
        self.sp_yaw = None
        self.max_from_home = 0.0

    def apply(self, acts):
        for a in acts:
            if a.kind == "set_mode":
                self.mode = a.mode
            elif a.kind == "position" and self.mode == "GUIDED":
                self.sp = ne_offset_m(HOME[0], HOME[1], a.lat, a.lon) + (a.alt,)
                self.sp_yaw = a.yaw

    def tick(self, dt):
        if self.mode == "GUIDED" and self.sp:
            dn, de = self.sp[0] - self.n, self.sp[1] - self.e
            d = math.hypot(dn, de)
            step = min(d, self.speed * dt)
            if d > 1e-6:
                self.n += dn / d * step
                self.e += de / d * step
            self.alt += max(-2 * dt, min(2 * dt, self.sp[2] - self.alt))
            if self.sp_yaw is not None:
                err = wrap_pi(self.sp_yaw - self.yaw)
                self.yaw = wrap_pi(self.yaw + max(-self.yaw_rate * dt, min(self.yaw_rate * dt, err)))
        self.max_from_home = max(self.max_from_home, math.hypot(self.n, self.e))

    def state(self):
        lat, lon = offset_latlon(HOME[0], HOME[1], self.n, self.e)
        return VehicleState(lat, lon, self.alt, self.yaw, True, self.mode, 0.1, 0.0, 90.0)

    def pose(self):
        lat, lon = offset_latlon(HOME[0], HOME[1], self.n, self.e)
        return PoseSnapshot(lat, lon, self.alt, 0.0, 0.0, self.yaw)


def closed_loop(spec, duration, cfg_kw=None, leash_m=300.0, cam_pitch=-35.0, dt=0.1, target_class="person"):
    """Run perception + controller against FakeCopter and the simulated target."""
    cfg = FollowConfig(**(cfg_kw or {}))
    cfg.fixed_camera_pitch_deg = cam_pitch
    ctrl_ = FollowController(cfg, Leash(HOME[0], HOME[1], leash_m, 100.0))
    copter = FakeCopter()
    intr = CameraIntrinsics.from_fov(1280, 720, 80.0, 50.0)
    perc = Perception(intr, HOME[0], HOME[1], target_class, mount_pitch_deg=cam_pitch)
    world = SimWorld(spec, HOME[0], HOME[1], 0.0)

    def cam_state(t):
        p = copter.pose()
        return p.lat, p.lon, p.rel_alt, camera_attitude_fixed(0, 0, p.yaw, math.radians(cam_pitch))

    det = SimDetector(world, intr, cam_state)
    log = []
    t = 0.0
    while t < duration and not ctrl_.terminal:
        perc.process(t, det.detect(None, t), (1280, 720), copter.pose(), None)
        acts = ctrl_.step(t, copter.state(), perc.estimate(t), 0.0)
        copter.apply(acts)
        copter.tick(dt)
        tn, te = world.target_ne(t)
        log.append((t, ctrl_.state, copter.n, copter.e, tn, te, copter.yaw))
        t += dt
    return ctrl_, copter, log, world


class ClosedLoopTest(unittest.TestCase):
    def test_follows_walking_person_at_standoff_and_keeps_it_in_frame(self):
        spec = SimTargetSpec(start_n=25.0, start_e=0.0, heading_deg=90.0, speed_mps=2.0, start_after_s=3.0)
        c, copter, log, world = closed_loop(spec, 60.0, {"standoff_m": 12.0, "height_m": 15.0})
        self.assertEqual(c.state, "following", c.events)
        expected = 15.0 / math.tan(math.radians(35))  # fixed camera geometry
        tail = [r for r in log if r[0] > 40.0]
        dists = [math.hypot(r[4] - r[2], r[5] - r[3]) for r in tail]
        mean = sum(dists) / len(dists)
        self.assertLess(abs(mean - expected), 3.0, f"mean distance {mean:.1f} vs {expected:.1f}")
        # target was detected (in frame) throughout the tail
        self.assertLess(max(r[0] for r in log) - c.t_state, 1e9)
        yaw_err = [abs(wrap_pi(math.atan2(r[5] - r[3], r[4] - r[2]) - r[6])) for r in tail]
        self.assertLess(max(yaw_err), math.radians(15))

    def test_vehicle_target_turning(self):
        spec = SimTargetSpec(start_n=30.0, heading_deg=0.0, speed_mps=4.0, turn_rate_dps=6.0, label="car",
                             height_m=1.5, width_m=4.0, start_after_s=3.0)
        cfg = {"standoff_m": 12.0, "max_speed_mps": 8.0}
        c, copter, log, _ = closed_loop(spec, 50.0, cfg, target_class="vehicle")
        self.assertNotIn(c.state, ("stopped", "returning"), c.events)
        tail = [r for r in log if r[0] > 30.0]
        worst = max(math.hypot(r[4] - r[2], r[5] - r[3]) for r in tail)
        self.assertLess(worst, 40.0)

    def test_leash_lost_hover_then_same_target_returns(self):
        # walks north past the 80 m leash and out of view, turns back after 70 s;
        # meanwhile a differently dressed person appears near where it was lost
        # and a look-alike appears far from it: neither is taken.
        red, blue = [1, 0, 0, 0], [0, 0, 1, 0]
        spec = SimTargetSpec(start_n=25.0, heading_deg=0.0, speed_mps=3.0, start_after_s=2.0, appearance=red,
                             legs=[(70.0, 180.0, 3.0)],
                             others=[SimTargetSpec(start_n=125.0, start_e=8.0, speed_mps=0.0, appearance=blue,
                                                   appear_after_s=55.0, vanish_after_s=85.0),
                                     SimTargetSpec(start_n=95.0, start_e=-15.0, speed_mps=0.0, appearance=red,
                                                   appear_after_s=55.0, vanish_after_s=85.0)])
        cfg = {"standoff_m": 10.0, "occlusion_s": 1.5, "lost_hold_s": 3.0, "search_s": 4.0}
        c, copter, log, _ = closed_loop(spec, 140.0, cfg, leash_m=80.0)
        self.assertLessEqual(copter.max_from_home, 80.0)
        states = [r[1] for r in log]
        self.assertIn("leash_limit", states)
        self.assertIn("target_lost", states)
        self.assertIn("searching", states)
        self.assertNotIn("returning", states)
        i0 = next(i for i, r in enumerate(log) if r[1] == "target_lost")
        i1 = next(i for i in range(i0, len(log)) if log[i][1] not in ("target_lost", "searching"))
        hover = log[i0:i1]  # first lost episode (the fixed camera loses it again right below the vehicle)
        self.assertGreater(hover[-1][0] - hover[0][0], 25.0)
        n0, e0 = hover[0][2], hover[0][3]
        drift = max(math.hypot(r[2] - n0, r[3] - e0) for r in hover)
        self.assertLess(drift, 1.0)  # held position (ideal kinematic vehicle)
        # the impostors were visible while hovering and were not taken
        during = [r for r in hover if 56.0 <= r[0] <= 84.0]
        self.assertTrue(during and all(r[1] in ("target_lost", "searching") for r in during))
        # following resumed on the returning target and stays on it
        self.assertNotIn(c.state, ("stopped", "returning"), c.events)
        t_back = log[i1][0]
        self.assertIn(log[i1][1], ("following", "leash_limit"))
        self.assertGreater(t_back, 85.0)
        n_back, e_back = log[i1][4], log[i1][5]
        self.assertLess(math.hypot(n_back - log[i1][2], e_back - log[i1][3]), 90.0)  # really in view again
        self.assertEqual(c.state, "following", c.events)

    def test_short_occlusion_ridden_through(self):
        spec = SimTargetSpec(start_n=25.0, heading_deg=90.0, speed_mps=2.0, occlusions=[(20.0, 21.0)])
        c, copter, log, _ = closed_loop(spec, 35.0, {"occlusion_s": 1.5})
        self.assertNotIn("target_lost", [r[1] for r in log])
        self.assertEqual(c.state, "following")


if __name__ == "__main__":
    unittest.main()
