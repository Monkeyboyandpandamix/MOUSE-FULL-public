"""mavlink_mission upload/download commands end to end against a simulated
autopilot that speaks the MAVLink mission protocol (clear, count, request,
item, ack; request_list, count, request_int, item_int).

No pymavlink, network or hardware. Wait loops run on a fake clock.
Run: python3 -m unittest discover -s tests/python
"""
import importlib.util
import io
import json
import pathlib
import sys
import unittest
from contextlib import ExitStack, redirect_stdout
from types import SimpleNamespace
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

spec = importlib.util.spec_from_file_location("flows_mavlink_mission", SCRIPTS / "mavlink_mission.py")
mission = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mission)

ML = SimpleNamespace(**vars(mission._COMMON), MAV_MISSION_TYPE_MISSION=0, MAV_PARAM_TYPE_REAL32=9)
MAVUTIL = SimpleNamespace(mavlink=ML)
HOU = {"lat": 29.7174, "lng": -95.4018}


class TickClock:
    def __init__(self):
        self.now = 0.0

    def time(self):
        self.now += 0.05
        return self.now

    def sleep(self, dt):
        self.now += dt


class Msg(SimpleNamespace):
    def get_type(self):
        return self.kind


class SimAutopilot:
    """Stores what is uploaded and serves it back on download."""

    target_system = 1
    target_component = 1

    def __init__(self, autopilot=3, reject_with=None, drop_download=()):
        self.mouse_autopilot = autopilot  # set by connect_mav from the heartbeat
        self.reject_with = reject_with
        self.drop_download = set(drop_download)
        self.stored = []
        self.pending = []
        self.expected = 0
        self.queue = []
        self.sent = []
        self.answer_count = True
        self.mav = self

    def recv_match(self, type=None, blocking=True, timeout=None):
        types = type if isinstance(type, list) else [type]
        for i, m in enumerate(self.queue):
            if m.kind in types:
                return self.queue.pop(i)
        return None

    # upload side
    def mission_clear_all_send(self, ts, tc):
        self.sent.append("clear")
        self.stored = []
        self.queue.append(Msg(kind="MISSION_ACK", type=0))

    def mission_count_send(self, ts, tc, n):
        self.sent.append(("count", n))
        self.expected = n
        self.pending = [None] * n
        self.queue.append(Msg(kind="MISSION_REQUEST_INT", seq=0))

    def mission_item_int_send(self, ts, tc, seq, frame, command, current, autocontinue, p1, p2, p3, p4, x, y, z, mtype):
        self.sent.append(("item", seq))
        self.pending[seq] = dict(seq=seq, frame=frame, command=command, current=current, autocontinue=autocontinue,
                                 param1=p1, param2=p2, param3=p3, param4=p4, x=x, y=y, z=z)
        if self.reject_with is not None and seq == 1:
            self.queue.append(Msg(kind="MISSION_ACK", type=self.reject_with))
        elif seq + 1 < self.expected:
            self.queue.append(Msg(kind="MISSION_REQUEST_INT", seq=seq + 1))
        else:
            self.stored = list(self.pending)
            self.queue.append(Msg(kind="MISSION_ACK", type=0))

    # download side
    def mission_request_list_send(self, ts, tc, mtype):
        if self.answer_count:
            self.queue.append(Msg(kind="MISSION_COUNT", count=len(self.stored)))

    def mission_request_int_send(self, ts, tc, seq, mtype):
        if seq not in self.drop_download:
            self.queue.append(Msg(kind="MISSION_ITEM_INT", **self.stored[seq]))


def run(fn, sim, payload=None, connected=None):
    out = io.StringIO()
    code = 0

    def connect(mavutil, conn, timeout):
        if connected is not None:
            connected.append(conn)
        return sim

    with ExitStack() as stack:
        stack.enter_context(mock.patch.object(mission, "time", TickClock()))
        stack.enter_context(mock.patch.object(mission, "require_mavutil", lambda: MAVUTIL))
        stack.enter_context(mock.patch.object(mission, "connect_mav", connect))
        if payload is not None:
            stack.enter_context(mock.patch.object(sys, "stdin", io.StringIO(json.dumps(payload))))
        stack.enter_context(redirect_stdout(out))
        try:
            fn(SimpleNamespace(connection="udpout:127.0.0.1:14550", timeout=2.0))
        except SystemExit as e:
            code = e.code
    return code, json.loads(out.getvalue().strip().splitlines()[-1])


def wp(**kw):
    base = dict(HOU, altitude=30, action="flythrough")
    base.update(kw)
    return base


MISSION = [
    wp(action="takeoff", altitude=20),
    wp(lat=29.718, altitude=40, action="hover", actionParams={"hoverTime": 12}),
    wp(lat=29.719, altitude=40, action="loiter_turns", actionParams={"turns": 2, "radius": 30}),
    wp(lat=29.720, altitude=45, action="do_set_servo", actionParams={"servoChannel": 10, "servoPwm": 1900}),
    wp(lat=29.721, altitude=45, action="do_change_speed", actionParams={"speedMps": 7}),
    wp(lat=29.722, altitude=50, action="condition_delay", actionParams={"delaySec": 3}),
    wp(lat=29.723, altitude=50, action="do_jump", actionParams={"targetSeq": 2, "repeatCount": 1}),
    wp(lat=29.724, altitude=50, action="rtl"),
]


class MissionUploadDownloadTests(unittest.TestCase):
    def test_round_trip_on_ardupilot(self):
        sim = SimAutopilot(autopilot=3)
        code, out = run(mission.cmd_upload, sim, {"waypoints": MISSION})
        self.assertEqual(code, 0, out)
        self.assertEqual((out["success"], out["uploadedItems"]), (True, len(MISSION) + 1))  # + home at seq 0
        self.assertEqual(sim.sent[0], "clear")
        self.assertEqual(len(sim.stored), len(MISSION) + 1)

        code, out = run(mission.cmd_download, sim)
        self.assertEqual(code, 0, out)
        self.assertEqual(out["count"], len(MISSION))
        self.assertIsNotNone(out["home"], "ArduPilot seq 0 is home, not a waypoint")
        got = out["waypoints"]
        self.assertEqual([w["action"] for w in got], [w["action"] for w in MISSION])
        for sent, back in zip(MISSION, got):
            if sent["action"] in mission.POSITIONED_ACTIONS:
                self.assertAlmostEqual(back["lat"], sent["lat"], places=6)
                self.assertAlmostEqual(back["altitude"], sent["altitude"])
                self.assertEqual(back["actionParams"]["frame"], "relative")
            else:
                # DO_* / CONDITION_* / RTL items carry no position (MAV_FRAME_MISSION or 0,0).
                self.assertEqual((back["lat"], back["lng"]), (0.0, 0.0))
        self.assertEqual(got[1]["actionParams"]["hoverTime"], 12)
        self.assertEqual((got[2]["actionParams"]["turns"], got[2]["actionParams"]["radius"]), (2.0, 30.0))
        self.assertEqual((got[3]["actionParams"]["servoChannel"], got[3]["actionParams"]["servoPwm"]), (10, 1900))
        self.assertEqual(got[4]["actionParams"]["speedMps"], 7.0)
        self.assertEqual(got[5]["actionParams"]["delaySec"], 3)
        # DO_JUMP target comes back as the planner's waypoint number.
        self.assertEqual(got[6]["actionParams"]["targetSeq"], 2)

    def test_round_trip_on_generic_autopilot_has_no_home_item(self):
        sim = SimAutopilot(autopilot=12)  # PX4
        code, out = run(mission.cmd_upload, sim, {"waypoints": MISSION[:3] + [MISSION[6]]})
        self.assertEqual((code, out["uploadedItems"]), (0, 4))
        code, out = run(mission.cmd_download, sim)
        self.assertEqual(code, 0, out)
        self.assertIsNone(out["home"])
        self.assertEqual(out["waypoints"][3]["actionParams"]["targetSeq"], 2)

    def test_invalid_mission_never_opens_the_link(self):
        for payload in (
            {"waypoints": []},
            {"waypoints": "nope"},
            {"waypoints": [wp(altitude=500)]},  # above the 120 m AGL ceiling
            {"waypoints": [wp(lat=0, lng=0)]},
            {"waypoints": [wp(), wp(action="hover", actionParams={"hoverTime": -1})]},
        ):
            connected = []
            sim = SimAutopilot()
            code, out = run(mission.cmd_upload, sim, payload, connected)
            self.assertEqual(code, 1, payload)
            self.assertFalse(out["success"])
            self.assertEqual(connected, [], payload)
            self.assertEqual(sim.sent, [])

    def test_rejected_upload_exits_3(self):
        sim = SimAutopilot(reject_with=4)  # NO_SPACE
        code, out = run(mission.cmd_upload, sim, {"waypoints": MISSION[:3]})
        self.assertEqual(code, 3)
        self.assertEqual(out["ack"], "NO_SPACE")

    def test_ardupilot_refuses_change_alt_after_connecting(self):
        # Validation before connecting is generic; the ArduPilot-specific rule is applied once the autopilot is known.
        sim = SimAutopilot(autopilot=3)
        payload = {"waypoints": [wp(), wp(action="condition_change_alt", actionParams={"targetAltM": 30})]}
        code, out = run(mission.cmd_upload, sim, payload)
        self.assertEqual(code, 1)
        self.assertEqual(sim.sent, [], "nothing may be sent once the mission is invalid for this autopilot")

    def test_partial_download_is_never_presented_as_the_mission(self):
        sim = SimAutopilot(autopilot=3)
        self.assertEqual(run(mission.cmd_upload, sim, {"waypoints": MISSION[:4]})[0], 0)
        sim.drop_download = {2}
        code, out = run(mission.cmd_download, sim)
        self.assertEqual(code, 3)
        self.assertFalse(out["success"])
        self.assertEqual(out["missing"], [2])
        self.assertNotIn("waypoints", out)

    def test_no_mission_count_is_an_error(self):
        sim = SimAutopilot()
        sim.answer_count = False
        code, out = run(mission.cmd_download, sim)
        self.assertEqual(code, 1)
        self.assertIn("mission count", out["error"])

    def test_download_decodes_frames_and_unknown_commands(self):
        sim = SimAutopilot(autopilot=12)
        base = dict(current=0, autocontinue=1, param1=0, param2=0, param3=0, param4=0, x=297174000, y=-954018000, z=30.0)
        sim.stored = [
            dict(base, seq=0, frame=0, command=16),  # AMSL
            dict(base, seq=1, frame=10, command=16),  # terrain
            dict(base, seq=2, frame=3, command=31000, param1=1.5),  # not in the planner's list
            dict(base, seq=3, frame=3, command=201),  # ROI at the item position
            dict(base, seq=4, frame=2, command=115, param1=90, param2=10, param3=-1, param4=1, x=0, y=0, z=0),
        ]
        code, out = run(mission.cmd_download, sim)
        self.assertEqual(code, 0, out)
        w = out["waypoints"]
        self.assertEqual([x["actionParams"]["frame"] for x in w[:2]], ["amsl", "terrain"])
        self.assertEqual(w[2]["action"], "custom_command")
        self.assertEqual((w[2]["actionParams"]["command"], w[2]["actionParams"]["param1"]), (31000, 1.5))
        self.assertAlmostEqual(w[3]["actionParams"]["roiLat"], 29.7174)
        self.assertEqual(w[4]["action"], "condition_yaw")
        self.assertEqual(w[4]["actionParams"]["yawDeg"], 90.0)

    def test_validate_command_reports_without_a_vehicle(self):
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps({"waypoints": MISSION}))), redirect_stdout(out):
            mission.cmd_validate(SimpleNamespace())
        r = json.loads(out.getvalue())
        self.assertTrue(r["valid"])
        self.assertEqual(r["items"], len(MISSION) + 1)
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps({"waypoints": [wp(altitude=900)]}))), redirect_stdout(out):
            mission.cmd_validate(SimpleNamespace())
        r = json.loads(out.getvalue())
        self.assertFalse(r["valid"])
        self.assertIn("error", r)

    def test_connect_mav_records_the_autopilot(self):
        hb = SimpleNamespace(autopilot=3)
        link = SimpleNamespace(wait_heartbeat=lambda timeout: hb)
        import mavlink_common
        with mock.patch.object(mavlink_common, "open_mavlink", return_value=link):
            self.assertEqual(mission.connect_mav(MAVUTIL, "tcp:127.0.0.1:5760", 1.0).mouse_autopilot, 3)
        with mock.patch.object(mavlink_common, "open_mavlink", return_value=SimpleNamespace(wait_heartbeat=lambda timeout: None)):
            with self.assertRaisesRegex(RuntimeError, "No heartbeat"):
                mission.connect_mav(MAVUTIL, "tcp:127.0.0.1:5760", 1.0)
        with self.assertRaisesRegex(RuntimeError, "required"):
            mission.connect_mav(MAVUTIL, "", 1.0)


if __name__ == "__main__":
    unittest.main()
