"""Mission / fence / rally bridge logic (RI-S1..S4). Fake link; no pymavlink or hardware."""
import importlib.util
import io
import json
import os
import pathlib
import sys
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


mission = load("mavlink_mission")
fence = load("mavlink_fence")
rally = load("mavlink_rally")
common = load("mavlink_common")

# Real values from MAVLink common.xml
ML = SimpleNamespace(
    MAV_CMD_NAV_WAYPOINT=16, MAV_CMD_NAV_LOITER_TURNS=18, MAV_CMD_NAV_LOITER_TIME=19,
    MAV_CMD_NAV_RETURN_TO_LAUNCH=20, MAV_CMD_NAV_LAND=21, MAV_CMD_NAV_TAKEOFF=22,
    MAV_CMD_NAV_SPLINE_WAYPOINT=82, MAV_CMD_CONDITION_DELAY=112, MAV_CMD_CONDITION_CHANGE_ALT=113,
    MAV_CMD_CONDITION_DISTANCE=114, MAV_CMD_CONDITION_YAW=115, MAV_CMD_DO_JUMP=177,
    MAV_CMD_DO_CHANGE_SPEED=178, MAV_CMD_DO_SET_HOME=179, MAV_CMD_DO_SET_SERVO=183,
    MAV_CMD_DO_SET_ROI=201, MAV_CMD_DO_MOUNT_CONTROL=205, MAV_CMD_DO_SET_CAM_TRIGG_DIST=206,
    MAV_FRAME_GLOBAL=0, MAV_FRAME_GLOBAL_RELATIVE_ALT=3, MAV_FRAME_GLOBAL_TERRAIN_ALT=10,
    MAV_MISSION_TYPE_MISSION=0, MAV_PARAM_TYPE_REAL32=9,
)
MAVUTIL = SimpleNamespace(mavlink=ML)
HOU = {"lat": 29.7174, "lng": -95.4018}


def wp(**kw):
    base = dict(HOU, altitude=30, action="flythrough")
    base.update(kw)
    return base


class BuildMissionTests(unittest.TestCase):
    def build(self, wps, ardupilot=False):
        return mission.build_mission_items(MAVUTIL, wps, ardupilot)

    def test_positions_rounded_to_e7(self):
        items = self.build([wp(lat=29.71740009, lng=-95.40180009)])
        self.assertEqual(items[0]["x"], 297174001)  # round, not truncate
        self.assertEqual(items[0]["y"], -954018001)
        self.assertEqual(items[0]["frame"], 3)
        self.assertEqual(items[0]["current"], 1)

    def test_ardupilot_gets_home_placeholder_at_seq0(self):
        items = self.build([wp(), wp(altitude=40)], ardupilot=True)
        self.assertEqual(len(items), 3)
        self.assertEqual(items[0]["frame"], 0)
        self.assertEqual(items[1]["z"], 30.0, "operator's first waypoint is preserved at seq 1")
        self.assertEqual([i["seq"] for i in items], [0, 1, 2])

    def test_roi_uses_roi_location_not_waypoint(self):
        items = self.build([wp(action="do_set_roi", actionParams={"roiLat": 30.0, "roiLng": -95.0, "roiAlt": 12})])
        self.assertEqual((items[0]["x"], items[0]["y"], items[0]["z"]), (300000000, -950000000, 12.0))
        # Not ArduPilot (e.g. PX4): DO_SET_ROI_LOCATION. PX4 v1.18 SITL rejects a
        # located DO_SET_ROI with INVALID_PARAM5_X and reads its param1 0 as "no ROI".
        self.assertEqual(items[0]["command"], 195)
        self.assertEqual(items[0]["params"], [0.0, 0.0, 0.0, 0.0])
        ap = self.build([wp(action="do_set_roi", actionParams={"roiLat": 30.0, "roiLng": -95.0, "roiAlt": 12})], ardupilot=True)
        self.assertEqual(ap[1]["command"], 201, "ArduPilot keeps DO_SET_ROI (verified on 4.7.3 SITL)")
        self.assertEqual((ap[1]["x"], ap[1]["y"], ap[1]["z"]), (300000000, -950000000, 12.0))
        self.assertEqual(mission.command_to_action(MAVUTIL, 195), "do_set_roi")

    def test_set_home_explicit_location_is_amsl(self):
        items = self.build([wp(action="do_set_home", actionParams={"useCurrent": 0, "homeLat": 29.5, "homeLng": -95.5, "homeAlt": 15})])
        self.assertEqual(items[0]["frame"], 0)
        self.assertEqual(items[0]["x"], 295000000)

    def test_condition_change_alt_carries_param7(self):
        items = self.build([wp(action="condition_change_alt", actionParams={"rateMps": 2, "targetAltM": 45})])
        self.assertEqual(items[0]["frame"], common.MAV_FRAME_MISSION)
        self.assertEqual(items[0]["z"], 45.0)

    def test_alert_is_a_real_waypoint(self):
        self.assertEqual(self.build([wp(action="alert")])[0]["command"], 16)

    def test_rejections(self):
        bad = [
            [wp(lat=91)], [wp(lng=-181)], [wp(lat=0, lng=0)], [wp(lat="abc")],
            [wp(altitude=None)], [wp(altitude=-1)], [wp(altitude=500)], [wp(altitude=float("nan"))],
            [wp(action="takeoff", altitude=0)], [wp(action="teleport")],
            [wp(action="custom_command", actionParams={"command": 185})],  # flight termination
            [wp(action="custom_command", actionParams={"command": 400})],  # arm/disarm
            [wp(action="custom_command", actionParams={"command": 70000})],
            [], ["not-a-dict"],
        ]
        for wps in bad:
            with self.assertRaises(ValueError, msg=repr(wps)):
                self.build(wps)

    def test_loiter_turns_radius_is_param3(self):
        # MAV_CMD_NAV_LOITER_TURNS: param2 is "heading required", param3 the radius.
        for action, params in (("patrol", {"patrolRadius": 35}), ("loiter_turns", {"turns": 3, "radius": 35})):
            item = self.build([wp(action=action, actionParams=params)])[0]
            self.assertEqual(item["command"], 18)
            self.assertEqual(item["params"][1], 0.0, action)
            self.assertEqual(item["params"][2], 35.0, action)

    def test_condition_change_alt_accepts_planner_frame_string(self):
        # The planner sends the altitude frame as a word.
        item = self.build([wp(action="condition_change_alt", actionParams={"rateMps": 1, "targetAltM": 40, "frame": "relative"})])[0]
        self.assertEqual(item["command"], 113)
        self.assertEqual(item["z"], 40.0)

    def test_change_alt_refused_for_ardupilot(self):
        # ArduPilot 4.7.3 SITL rejects MAV_CMD_CONDITION_CHANGE_ALT as UNSUPPORTED.
        with self.assertRaisesRegex(ValueError, "ArduPilot does not support"):
            self.build([wp(), wp(action="condition_change_alt", actionParams={"targetAltM": 40})], ardupilot=True)

    def test_cleared_fields_are_refused_with_a_message(self):
        # A cleared planner field arrives as null (NaN in JSON); it must be a
        # ValueError naming the field, not a TypeError.
        for action, params in (("hover", {"hoverTime": None}), ("do_jump", {"targetSeq": None}),
                               ("do_change_speed", {"speedMps": ""}), ("do_set_servo", {"servoChannel": True})):
            with self.assertRaises(ValueError, msg=f"{action} {params}"):
                self.build([wp(), wp(action=action, actionParams=params)])

    def test_action_ranges(self):
        bad = [
            ("hover", {"hoverTime": -10}), ("patrol", {"patrolRadius": -20}), ("patrol", {"patrolRadius": 0}),
            ("loiter_turns", {"turns": 0, "radius": 20}),
            ("do_set_servo", {"servoChannel": 0, "servoPwm": 1500}), ("do_set_servo", {"servoChannel": 9, "servoPwm": 99999}),
            ("do_set_servo", {"servoChannel": 9.5, "servoPwm": 1500}),
            ("do_change_speed", {"speedMps": 0}), ("do_change_speed", {"speedMps": -3}), ("do_change_speed", {"speedMps": 500}),
            ("condition_delay", {"delaySec": -1}), ("do_set_cam_trig_dist", {"distanceM": -5}),
            ("do_jump", {"targetSeq": 1, "repeatCount": -1}),  # ArduPilot: -1 repeats forever
            ("do_jump", {"targetSeq": 9, "repeatCount": 1}),   # past the end
            ("do_jump", {"targetSeq": 0, "repeatCount": 1}),
            ("do_jump", {"targetSeq": 2, "repeatCount": 1}),   # itself
        ]
        for action, params in bad:
            with self.assertRaises(ValueError, msg=f"{action} {params}"):
                self.build([wp(), wp(action=action, actionParams=params), wp()])
        ok = self.build([wp(), wp(action="do_set_servo", actionParams={"servoChannel": 9, "servoPwm": 1900}),
                         wp(action="do_change_speed", actionParams={"speedMps": 8})])
        self.assertEqual(ok[1]["params"][:2], [9.0, 1900.0])

    def test_jump_target_is_the_planner_waypoint_number(self):
        wps = [wp(), wp(altitude=40), wp(action="do_jump", actionParams={"targetSeq": 2, "repeatCount": 3})]
        ap = self.build(wps, ardupilot=True)
        self.assertEqual(ap[2]["z"], 40.0)
        self.assertEqual(ap[3]["params"][:2], [2.0, 3.0], "ArduPilot: home placeholder at seq 0, waypoint 2 is seq 2")
        px4 = self.build(wps, ardupilot=False)
        self.assertEqual(px4[1]["z"], 40.0)
        self.assertEqual(px4[2]["params"][:2], [1.0, 3.0], "no placeholder: waypoint 2 is seq 1")

    def test_ceiling_configurable_for_waivers(self):
        with mock.patch.dict(os.environ, {"MOUSE_MAX_MISSION_ALT_M": "200"}):
            self.assertEqual(self.build([wp(altitude=150)])[0]["z"], 150.0)
        with mock.patch.dict(os.environ, {"MOUSE_MAX_MISSION_ALT_M": "garbage"}):
            with self.assertRaises(ValueError):
                self.build([wp(altitude=150)])

    def test_amsl_frame_allows_high_values(self):
        items = self.build([wp(altitude=350, actionParams={"frame": "amsl"})])
        self.assertEqual(items[0]["frame"], 0)


class Msg:
    def __init__(self, kind, **kw):
        self.kind = kind
        self.__dict__.update(kw)

    def get_type(self):
        return self.kind


class FakeMissionLink:
    """Plays a scripted autopilot. `script` is a list of message factories."""

    def __init__(self, script):
        self.script = list(script)
        self.sent = []
        self.target_system = 1
        self.target_component = 1
        self.mav = self

    def mission_clear_all_send(self, *a):
        self.sent.append(("clear",))

    def mission_count_send(self, ts, tc, n):
        self.sent.append(("count", n))

    def mission_item_int_send(self, *a):
        self.sent.append(("item", a[2]))

    def recv_match(self, type=None, blocking=True, timeout=None):
        types = type if isinstance(type, list) else [type]
        while self.script:
            m = self.script.pop(0)
            if m.kind in types:
                return m
        return None


def req(seq):
    return Msg("MISSION_REQUEST_INT", seq=seq)


def ack(t):
    return Msg("MISSION_ACK", type=t)


class OfflineValidateTests(unittest.TestCase):
    def test_builtin_constants_match_spec_table(self):
        for name, value in vars(ML).items():
            if hasattr(mission._COMMON, name):
                self.assertEqual(getattr(mission._COMMON, name), value, name)

    def test_validate_uses_upload_rules(self):
        mu = SimpleNamespace(mavlink=mission._COMMON)
        ok = mission.validate_payload(mu, {"waypoints": [wp(), wp(altitude=60)]})
        self.assertTrue(ok["valid"])
        self.assertEqual(ok["items"], 3, "ArduPilot by default: home placeholder added")
        self.assertEqual(mission.validate_payload(mu, {"waypoints": [wp()], "autopilot": "generic"})["items"], 1)
        for bad in ([wp(altitude=300)], [wp(lat=None)], [wp(lat=0, lng=0)],
                    [wp(), wp(action="hover", actionParams={"hoverTime": -1})]):
            with self.assertRaises(ValueError, msg=repr(bad)):
                mission.validate_payload(mu, {"waypoints": bad})
        # Change-altitude is refused for ArduPilot only.
        ca = [wp(), wp(action="condition_change_alt", actionParams={"targetAltM": 30})]
        with self.assertRaises(ValueError):
            mission.validate_payload(mu, {"waypoints": ca})
        self.assertTrue(mission.validate_payload(mu, {"waypoints": ca, "autopilot": "generic"})["valid"])


class UploadProtocolTests(unittest.TestCase):
    def items(self, n):
        return mission.build_mission_items(MAVUTIL, [wp(altitude=10 + i) for i in range(n)], False)

    def test_success_requires_final_accept(self):
        link = FakeMissionLink([ack(0), req(0), req(1), ack(0)])
        r = mission.run_upload(link, MAVUTIL, self.items(2), 1.0)
        self.assertTrue(r["success"], r)
        self.assertEqual([s for s in link.sent if s[0] == "item"], [("item", 0), ("item", 1)])

    def test_no_final_ack_is_failure(self):
        r = mission.run_upload(FakeMissionLink([ack(0), req(0), req(1)]), MAVUTIL, self.items(2), 0.3)
        self.assertFalse(r["success"])
        self.assertIn("timed out", r["error"])

    def test_rejection_reported_by_name(self):
        r = mission.run_upload(FakeMissionLink([ack(0), req(0), ack(4)]), MAVUTIL, self.items(2), 1.0)
        self.assertFalse(r["success"])
        self.assertEqual(r["ack"], "NO_SPACE")

    def test_repeated_requests_do_not_count_as_new_items(self):
        r = mission.run_upload(FakeMissionLink([ack(0), req(0), req(0), ack(0)]), MAVUTIL, self.items(2), 1.0)
        self.assertFalse(r["success"])
        self.assertIn("1/2", r["error"])

    def test_clear_rejected_stops_upload(self):
        link = FakeMissionLink([ack(14)])
        r = mission.run_upload(link, MAVUTIL, self.items(1), 1.0)
        self.assertFalse(r["success"])
        self.assertNotIn(("count", 1), link.sent)


class FenceTests(unittest.TestCase):
    SQUARE = [{"lat": 29.0, "lng": -95.0}, {"lat": 29.0, "lng": -94.9}, {"lat": 29.1, "lng": -94.9}, {"lat": 29.1, "lng": -95.0}]

    def test_legacy_layout_return_point_and_closure(self):
        pts = fence.build_fence_points(self.SQUARE)
        self.assertEqual(len(pts), 6)  # return + 4 + closing
        self.assertAlmostEqual(pts[0][0], 29.05)
        self.assertAlmostEqual(pts[0][1], -94.95)
        self.assertEqual(pts[1], pts[-1])

    def test_already_closed_polygon_not_double_closed(self):
        self.assertEqual(len(fence.build_fence_points(self.SQUARE + [self.SQUARE[0]])), 6)

    def test_explicit_return_point(self):
        pts = fence.build_fence_points(self.SQUARE, {"lat": 29.02, "lng": -94.98})
        self.assertEqual(pts[0], (29.02, -94.98))

    def test_rejects_bad_polygons(self):
        for bad in ([], self.SQUARE[:2], [{"lat": 99, "lng": 0}] * 3, self.SQUARE[:2] + [self.SQUARE[0]]):
            with self.assertRaises(ValueError):
                fence.build_fence_points(bad)

    def test_action_mapping(self):
        self.assertEqual(fence.FENCE_ACTIONS["hover"], 4)  # Brake, not SmartRTL
        self.assertEqual(fence.FENCE_ACTIONS["rtl"], 1)
        self.assertEqual(fence.FENCE_ACTIONS["land"], 2)

    def test_failed_write_restores_fence_enable(self):
        """If any write fails after FENCE_ENABLE=0, the original value is restored."""
        writes = []

        def fake_set(mav, mavutil, name, value, timeout=3.0):
            writes.append((name, value))
            return name != "FENCE_TOTAL"  # FC refuses FENCE_TOTAL

        params = {"FENCE_ENABLE": 1.0, "FENCE_TYPE": 7.0}
        link = SimpleNamespace(target_system=1, target_component=1, mav=SimpleNamespace(fence_point_send=lambda *a: None),
                               recv_match=lambda **kw: SimpleNamespace(base_mode=0, autopilot=3, type=2))
        args = SimpleNamespace(connection="udpout:127.0.0.1:14550", timeout=1.0)
        stdin = io.StringIO(json.dumps({"points": self.SQUARE, "action": "rtl"}))
        out = io.StringIO()
        with mock.patch.object(fence, "require_mavutil", return_value=MAVUTIL), \
             mock.patch.object(fence, "connect_mav", return_value=link), \
             mock.patch.object(fence, "set_param_verified", side_effect=fake_set), \
             mock.patch.object(fence, "wait_param", side_effect=lambda m, n, t: params.get(n)), \
             mock.patch.object(sys, "stdin", stdin), redirect_stdout(out):
            with self.assertRaises(SystemExit):
                fence.cmd_upload(args)
        self.assertFalse(json.loads(out.getvalue())["success"])
        self.assertEqual(writes[0], ("FENCE_ENABLE", 0))
        self.assertEqual(writes[-1], ("FENCE_ENABLE", 1.0), "fence must be re-enabled after failure")

    def test_a_gcs_heartbeat_is_not_proof_of_disarmed(self):
        """Another GCS or a camera on the same link reports base_mode 0: the
        upload must wait for the flight controller and refuse without it."""
        link = SimpleNamespace(target_system=1, target_component=1,
                               recv_match=lambda **kw: SimpleNamespace(base_mode=0, autopilot=8, type=6))
        out = io.StringIO()
        with mock.patch.object(fence, "require_mavutil", return_value=MAVUTIL), \
             mock.patch.object(fence, "connect_mav", return_value=link), \
             mock.patch.object(fence, "set_param_verified", side_effect=AssertionError("must not write")), \
             mock.patch.object(sys, "stdin", io.StringIO(json.dumps({"points": self.SQUARE}))), redirect_stdout(out):
            with self.assertRaises(SystemExit):
                fence.cmd_upload(SimpleNamespace(connection="udpout:127.0.0.1:14550", timeout=1.0))
        res = json.loads(out.getvalue())
        self.assertFalse(res["success"])
        self.assertIn("Could not confirm the vehicle is disarmed", res["error"])

    def test_refuses_when_armed(self):
        link = SimpleNamespace(target_system=1, target_component=1, recv_match=lambda **kw: SimpleNamespace(base_mode=128 | 1, autopilot=3, type=2))
        out = io.StringIO()
        with mock.patch.object(fence, "require_mavutil", return_value=MAVUTIL), \
             mock.patch.object(fence, "connect_mav", return_value=link), \
             mock.patch.object(sys, "stdin", io.StringIO(json.dumps({"points": self.SQUARE}))), redirect_stdout(out):
            with self.assertRaises(SystemExit):
                fence.cmd_upload(SimpleNamespace(connection="x", timeout=1.0))
        self.assertIn("armed", json.loads(out.getvalue())["error"])


class RallyTests(unittest.TestCase):
    def test_encoding_units(self):
        e = rally.encode_rally_point({"lat": 29.7174, "lng": -95.4018, "alt": 40, "landDir": 270.5}, 0)
        self.assertEqual(e["lat"], 297174000)
        self.assertEqual(e["lng"], -954018000)
        self.assertEqual(e["land_dir"], 27050)  # centidegrees
        self.assertEqual(e["break_alt"], 40)

    def test_land_dir_wraps(self):
        self.assertEqual(rally.encode_rally_point({**HOU, "alt": 10, "landDir": -90}, 0)["land_dir"], 27000)

    def test_decode_round_trip(self):
        e = rally.encode_rally_point({**HOU, "alt": 25, "landDir": 45}, 0)
        d = rally.decode_rally_point(SimpleNamespace(**e))
        self.assertAlmostEqual(d["lat"], HOU["lat"], places=7)
        self.assertAlmostEqual(d["lng"], HOU["lng"], places=7)
        self.assertEqual(d["landDir"], 45.0)

    def test_rejections(self):
        for bad in ({**HOU}, {**HOU, "alt": 40000}, {"lat": 0, "lng": 0, "alt": 5}, {**HOU, "alt": 5, "flags": 300}):
            with self.assertRaises(ValueError):
                rally.encode_rally_point(bad, 0)


if __name__ == "__main__":
    unittest.main()


class ArduPilotOnlyProtocols(unittest.TestCase):
    """Fence and rally use ArduPilot's FENCE_POINT/RALLY_POINT and FENCE_*/RALLY_*
    parameters. Against PX4 v1.18 SITL they failed with a misleading "Unable to
    read FENCE_ENABLE" / "did not confirm RALLY_TOTAL"; now they refuse up front."""

    def run_bridge(self, mod, sub, autopilot, payload=None):
        import mavlink_common as live_common
        sent = []
        hb = SimpleNamespace(autopilot=autopilot, base_mode=0)
        link = SimpleNamespace(
            target_system=1, target_component=1, wait_heartbeat=lambda timeout=None: hb,
            recv_match=lambda **kw: None,
            mav=SimpleNamespace(param_request_read_send=lambda *a: sent.append(("read", a)),
                                param_set_send=lambda *a: sent.append(("set", a)),
                                fence_point_send=lambda *a: sent.append(("fence", a)),
                                rally_point_send=lambda *a: sent.append(("rally", a))))
        out = io.StringIO()
        stdin = io.StringIO(json.dumps(payload or {}))
        with mock.patch.object(mod, "require_mavutil", return_value=MAVUTIL), \
             mock.patch.object(live_common, "open_mavlink", return_value=link), \
             mock.patch.object(sys, "stdin", stdin), redirect_stdout(out):
            with self.assertRaises(SystemExit):
                getattr(mod, sub)(SimpleNamespace(connection="udpin:0.0.0.0:14550", timeout=0.5))
        return json.loads(out.getvalue().strip().splitlines()[-1]), sent

    def test_px4_refused_before_anything_is_sent(self):
        square = [{"lat": 29.71, "lng": -95.40}, {"lat": 29.72, "lng": -95.40}, {"lat": 29.72, "lng": -95.39}]
        cases = [(fence, "cmd_upload", {"points": square}), (fence, "cmd_download", None),
                 (rally, "cmd_upload", {"points": [{"lat": 29.71, "lng": -95.40, "altitude": 20}]}),
                 (rally, "cmd_download", None)]
        for mod, sub, payload in cases:
            res, sent = self.run_bridge(mod, sub, 12, payload)
            self.assertFalse(res["success"])
            self.assertIn("not supported on PX4", res["error"], (mod.__name__, sub))
            self.assertEqual(sent, [], (mod.__name__, sub))

    def test_ardupilot_and_unknown_component_pass_the_check(self):
        self.assertIsNone(common.legacy_fence_rally_refusal(3, "Geofence"))
        self.assertIsNone(common.legacy_fence_rally_refusal(8, "Geofence"))
        self.assertIn("not supported on PX4", common.legacy_fence_rally_refusal(12, "Geofence"))


class ParamIdTypeTests(unittest.TestCase):
    """pymavlink on Python 3 delivers PARAM_VALUE.param_id as str, not bytes.
    The fence and rally readers called .decode() on it and crashed against
    ArduCopter SITL (found when the SITL harness was first run)."""

    def link(self, param_id, value):
        msgs = [SimpleNamespace(param_id=param_id, param_value=value)]
        return SimpleNamespace(
            target_system=1, target_component=1,
            mav=SimpleNamespace(param_request_read_send=lambda *a: None),
            recv_match=lambda **kw: msgs.pop(0) if msgs else None,
        )

    def test_str_and_bytes_param_ids(self):
        for mod in (fence, rally):
            self.assertEqual(mod.wait_param(self.link("FENCE_TYPE", 7.0), "FENCE_TYPE", 0.5), 7.0)
            self.assertEqual(mod.wait_param(self.link(b"RALLY_TOTAL\x00\x00", 2.0), "RALLY_TOTAL", 0.5), 2.0)
