"""Tests for scripts/mavlink_vehicle_control.py ACK handling (AUD-SAF-002).

Uses a fake MAVLink connection; no pymavlink or hardware required.
Run: python3 -m unittest discover -s tests/python
"""
import importlib.util
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "mavlink_vehicle_control.py"
spec = importlib.util.spec_from_file_location("vehicle_control", SCRIPT)
vc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vc)


class Msg:
    def __init__(self, **kw):
        self.__dict__.update(kw)
        self._src = kw.get("src", (1, 1))

    def get_type(self):
        return self.kind

    def get_srcSystem(self):
        return self._src[0]

    def get_srcComponent(self):
        return self._src[1]


class FakeMav:
    target_system = 1
    target_component = 1

    def __init__(self, messages):
        self.messages = list(messages)

    def recv_match(self, type=None, blocking=True, timeout=None):
        while self.messages:
            m = self.messages.pop(0)
            if m.kind == type or (isinstance(type, (list, tuple)) and m.kind in type):
                return m
        return None


def ack(command, result):
    return Msg(kind="COMMAND_ACK", command=command, result=result)


def hb(custom_mode, src=(1, 1), autopilot=3):
    # autopilot 3 = MAV_AUTOPILOT_ARDUPILOTMEGA; 8 = INVALID (GCS, gimbal, camera)
    return Msg(kind="HEARTBEAT", custom_mode=custom_mode, src=src, autopilot=autopilot)


class AckTests(unittest.TestCase):
    def test_matching_ack_returned(self):
        self.assertEqual(vc.wait_command_ack(FakeMav([ack(400, 0)]), 0.5, 400), 0)

    def test_unrelated_ack_ignored(self):
        # An ACK for a different command (e.g. another GCS) must not confirm ours.
        self.assertIsNone(vc.wait_command_ack(FakeMav([ack(176, 0)]), 0.3, 400))
        self.assertEqual(vc.wait_command_ack(FakeMav([ack(176, 0), ack(400, 2)]), 0.5, 400), 2)

    def test_timeout_returns_none(self):
        self.assertIsNone(vc.wait_command_ack(FakeMav([]), 0.2, 400))

    def test_classify(self):
        self.assertEqual(vc.classify_ack(0), (True, "ACCEPTED"))
        self.assertEqual(vc.classify_ack(5), (True, "IN_PROGRESS"))
        for refused, name in [(1, "TEMPORARILY_REJECTED"), (2, "DENIED"), (3, "UNSUPPORTED"), (4, "FAILED")]:
            self.assertEqual(vc.classify_ack(refused), (False, name))
        self.assertEqual(vc.classify_ack(None), (False, "NO_ACK"))
        self.assertEqual(vc.classify_ack(99), (False, "UNKNOWN_99"))


class ModeTests(unittest.TestCase):
    def test_ardupilot_int_mode(self):
        self.assertEqual(vc.expected_custom_mode(6), 6)

    def test_px4_tuple_mode(self):
        # PX4 AUTO.RTL: main_mode 4, sub_mode 5 -> (4 << 16) | (5 << 24)
        self.assertEqual(vc.expected_custom_mode((1, 4, 5)), (4 << 16) | (5 << 24))

    def test_mode_confirmed_from_autopilot_heartbeat(self):
        self.assertTrue(vc.wait_mode(FakeMav([hb(0), hb(6)]), 6, 0.5))

    def test_mode_confirmed_when_target_component_unset(self):
        # Real pymavlink leaves target_component = 0 after wait_heartbeat();
        # ArduPilot's heartbeats come from component 1. Found in SITL.
        mav = FakeMav([hb(6, src=(1, 1))])
        mav.target_component = 0
        self.assertTrue(vc.wait_mode(mav, 6, 0.5))

    def test_non_autopilot_heartbeat_ignored_when_target_component_unset(self):
        mav = FakeMav([hb(6, src=(1, 154), autopilot=8), hb(6, src=(2, 1))])
        mav.target_component = 0
        self.assertFalse(vc.wait_mode(mav, 6, 0.3))

    def test_mode_from_other_component_ignored(self):
        # A GCS/gimbal heartbeat that happens to carry the value must not count.
        self.assertFalse(vc.wait_mode(FakeMav([hb(6, src=(255, 190)), hb(6, src=(1, 154))]), 6, 0.3))


class ConnectionTests(unittest.TestCase):
    def test_parse_connection(self):
        self.assertEqual(vc.parse_connection("serial:/dev/ttyACM0:115200"), "/dev/ttyACM0,115200")
        self.assertEqual(vc.parse_connection("udpout:127.0.0.1:14550"), "udpout:127.0.0.1:14550")
        self.assertEqual(vc.parse_connection("  "), "")

    def test_takeoff_ceiling_constant(self):
        self.assertLessEqual(vc.max_takeoff_alt_m({}), 121.92)  # 400 ft by default

    def test_takeoff_ceiling_follows_server_setting(self):
        self.assertEqual(vc.max_takeoff_alt_m({"MOUSE_MAX_TAKEOFF_ALT_M": "400"}), 400.0)
        for bad in ("", "abc", "-5", "0", "inf", "nan"):
            self.assertEqual(vc.max_takeoff_alt_m({"MOUSE_MAX_TAKEOFF_ALT_M": bad}), 120.0, bad)

    def test_armed_state_from_autopilot_only(self):
        armed_gcs = Msg(kind="HEARTBEAT", base_mode=128, src=(1, 190), autopilot=8)
        disarmed_fc = Msg(kind="HEARTBEAT", base_mode=81, src=(1, 1), autopilot=3)
        self.assertIs(vc.autopilot_armed(FakeMav([armed_gcs, disarmed_fc]), 0.5), False)
        armed_fc = Msg(kind="HEARTBEAT", base_mode=128 | 81, src=(1, 1), autopilot=3)
        self.assertIs(vc.autopilot_armed(FakeMav([armed_fc]), 0.5), True)
        self.assertIsNone(vc.autopilot_armed(FakeMav([armed_gcs]), 0.2))

    def test_hold_prefers_brake_then_position_hold(self):
        # RI-S7: geofence "hover" -> hold; BRAKE (ArduPilot Copter) first.
        self.assertEqual(vc.HOLD_MODE_PREFERENCE[0], "BRAKE")
        self.assertIn("LOITER", vc.HOLD_MODE_PREFERENCE)


class ManualSessionTests(unittest.TestCase):
    def test_setpoint_clamped_and_expiring(self):
        sp = vc.parse_setpoint('{"x": 5000, "y": -5000, "z": -3, "r": 10, "ttl_ms": 50}', 100.0)
        self.assertEqual((sp["x"], sp["y"], sp["z"], sp["r"]), (1000, -1000, 0, 10))
        self.assertAlmostEqual(sp["expires"], 100.1)  # ttl clamped up to 100 ms

    def test_bad_lines_ignored_and_stop(self):
        self.assertIsNone(vc.parse_setpoint("not json", 0))
        self.assertIsNone(vc.parse_setpoint("[1,2]", 0))
        self.assertIsNone(vc.parse_setpoint('{"x": "abc"}', 0))
        self.assertEqual(vc.parse_setpoint('{"stop": true}', 0), {"stop": True})


class ManualSessionLoopTests(unittest.TestCase):
    """Run cmd_manual_session against a fake link fed through a real pipe."""

    def test_resends_until_expiry_then_stops(self):
        # Runs on a virtual clock: the module's `time` is replaced, so
        # time.sleep(period) advances virtual time instead of waiting. The old
        # version used wall-clock sleeps and counted real sends, which failed
        # under heavy load (3 sends < 4 at load average ~57) although the
        # behaviour was right. The behaviour checked is unchanged: the latest
        # setpoint is re-sent at --rate-hz until its ttl expires, nothing is
        # sent after expiry while input stays open, and the session ends when
        # stdin closes.
        import io
        import sys
        import threading
        import types
        from contextlib import redirect_stdout

        class Clock:
            def __init__(self):
                self.now = 1000.0
                self.cv = threading.Condition()
                self.processed = threading.Event()

            def time(self):
                with self.cv:
                    return self.now

            def sleep(self, dt):
                # Virtual time starts only once the reader thread has handled
                # the setpoint, so thread scheduling cannot shift the window.
                if not self.processed.wait(10):
                    raise AssertionError("reader never consumed the setpoint")
                with self.cv:
                    self.now += dt
                    self.cv.notify_all()

            def wait_until(self, t):
                with self.cv:
                    if not self.cv.wait_for(lambda: self.now >= t, timeout=10):
                        raise AssertionError("virtual clock stalled")

        clock = Clock()
        T0 = clock.now

        class Stdin:
            """One setpoint line, then open but silent until virtual T0+0.5 s, then EOF."""

            def __init__(self):
                self.calls = 0

            def __iter__(self):
                return self

            def __next__(self):
                self.calls += 1
                if self.calls == 1:
                    return '{"x": 100, "y": 0, "z": 500, "r": 0, "ttl_ms": 300}\n'
                # The reader asks for the next line only after it has stored the first.
                clock.processed.set()
                clock.wait_until(T0 + 0.5)
                raise StopIteration

        sent = []
        fake = types.SimpleNamespace(target_system=1)
        fake.mav = types.SimpleNamespace(manual_control_send=lambda *a: sent.append((clock.time(), a)))
        orig_connect, orig_stdin, orig_time = vc.connect, sys.stdin, vc.time
        vc.connect = lambda conn, timeout: (None, fake)
        vc.time = types.SimpleNamespace(time=clock.time, sleep=clock.sleep)
        sys.stdin = Stdin()
        args = types.SimpleNamespace(connection="udpout:127.0.0.1:14550", timeout=1, rate_hz=20.0, idle_exit_ms=600)
        out = io.StringIO()
        try:
            with redirect_stdout(out):
                vc.cmd_manual_session(args)
        finally:
            vc.connect, sys.stdin, vc.time = orig_connect, orig_stdin, orig_time
        self.assertIn('"ready": true', out.getvalue())
        self.assertIn('"ended": true', out.getvalue())
        # 20 Hz (50 ms) for a 300 ms ttl: 6 or 7 sends (the t=0 send depends
        # only on whether the reader stored the setpoint before the first loop
        # pass), all within the ttl, none after it.
        self.assertGreaterEqual(len(sent), 6)
        self.assertLessEqual(len(sent), 7)
        self.assertTrue(all(ts - T0 <= 0.3 + 1e-9 for ts, _ in sent))
        # The loop kept running after expiry (until stdin closed at 0.5 s) without sending.
        self.assertGreaterEqual(clock.now - T0, 0.5)
        self.assertEqual(sent[0][1], (1, 100, 0, 500, 0, 0))


if __name__ == "__main__":
    unittest.main()


class DisarmedGuard(unittest.TestCase):
    """require_disarmed (airframe workflows) and reboot refuse an armed vehicle."""

    def run_action(self, action, beats):
        import io, json, types
        from contextlib import redirect_stdout
        from unittest import mock

        class Sent(FakeMav):
            def __init__(self, msgs):
                super().__init__(msgs)
                self.sent = []
                self.mav = types.SimpleNamespace(command_long_send=lambda *a: self.sent.append(a))

        mav = Sent(beats)
        mavutil = types.SimpleNamespace(mavlink=types.SimpleNamespace(MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN=246))
        args = types.SimpleNamespace(connection="udpout:127.0.0.1:14550", action=action, mode=None,
                                     altitude=None, pitch=None, yaw=None, timeout=0.5)
        out = io.StringIO()
        with mock.patch.object(vc, "connect", return_value=(mavutil, mav)), redirect_stdout(out):
            try:
                vc.cmd_action(args)
                code = 0
            except SystemExit as e:
                code = e.code
        return code, json.loads(out.getvalue().strip().splitlines()[-1]), mav.sent

    def fc(self, armed):
        return Msg(kind="HEARTBEAT", base_mode=(128 if armed else 0) | 81, src=(1, 1), autopilot=3, custom_mode=0)

    def test_require_disarmed(self):
        code, msg, _ = self.run_action("require_disarmed", [self.fc(False)])
        self.assertEqual((code, msg["success"]), (0, True))
        code, msg, _ = self.run_action("require_disarmed", [self.fc(True)])
        self.assertEqual(code, 3)
        self.assertIn("armed", msg["error"])
        code, msg, _ = self.run_action("require_disarmed", [])
        self.assertEqual(code, 3)
        self.assertIn("Could not confirm", msg["error"])

    def test_reboot_refused_while_armed(self):
        code, msg, sent = self.run_action("reboot", [self.fc(True)])
        self.assertNotEqual(code, 0)
        self.assertIn("armed", msg["error"])
        self.assertEqual(sent, [], "no reboot command may be sent to an armed vehicle")


class Px4ModeChange(unittest.TestCase):
    """PX4 v1.18 SITL: every set_mode failed with "required argument is not a
    float" because pymavlink's PX4 mode tuple was passed to set_mode() whole;
    and the server's ArduPilot names (GUIDED, AUTO) were "Unknown mode"."""

    # pymavlink's px4_map entries: (base_mode, main_mode, sub_mode)
    PX4_MAP = {"LOITER": (1, 4, 3), "MISSION": (1, 4, 4), "LAND": (1, 4, 6), "RTL": (1, 4, 5), "POSCTL": (1, 3, 0)}

    def run_set_mode(self, mode, mapping, autopilot):
        import io, json, types
        from contextlib import redirect_stdout
        from unittest import mock

        calls = []

        class Link(FakeMav):
            def mode_mapping(self):
                return mapping

            def set_mode(self, mode, custom_mode=0, custom_sub_mode=0):
                # pymavlink's set_mode_px4 sends these as COMMAND_LONG float params.
                for v in (mode, custom_mode, custom_sub_mode):
                    if not isinstance(v, (int, float)):
                        raise TypeError("required argument is not a float")
                calls.append((mode, custom_mode, custom_sub_mode))

        target = mapping.get(mode) or mapping.get(getattr(vc, "MODE_ALIASES", {}).get(mode, ""))
        cm = vc.expected_custom_mode(target) if target is not None else 0
        link = Link([Msg(kind="HEARTBEAT", custom_mode=cm, src=(1, 1), autopilot=autopilot)])
        args = types.SimpleNamespace(connection="udpin:0.0.0.0:14550", action="set_mode", mode=mode,
                                     altitude=None, pitch=None, yaw=None, timeout=0.5)
        out = io.StringIO()
        with mock.patch.object(vc, "connect", return_value=(types.SimpleNamespace(), link)), redirect_stdout(out):
            try:
                vc.cmd_action(args)
            except SystemExit:
                pass
        return json.loads(out.getvalue().strip().splitlines()[-1]), calls

    def test_px4_mode_sent_as_three_numbers_and_confirmed(self):
        res, calls = self.run_set_mode("LAND", self.PX4_MAP, autopilot=12)
        self.assertTrue(res["success"], res)
        self.assertEqual(calls, [(1, 4, 6)])

    def test_ardupilot_names_alias_to_px4_modes(self):
        for asked, actual in (("GUIDED", "LOITER"), ("AUTO", "MISSION"), ("BRAKE", "LOITER")):
            res, calls = self.run_set_mode(asked, self.PX4_MAP, autopilot=12)
            self.assertTrue(res["success"], (asked, res))
            self.assertEqual((res["mode"], res["requestedMode"]), (actual, asked))
            self.assertEqual(calls, [self.PX4_MAP[actual]])

    def test_ardupilot_modes_unchanged(self):
        ap_map = {"GUIDED": 4, "AUTO": 3, "BRAKE": 17, "LOITER": 5}
        res, calls = self.run_set_mode("GUIDED", ap_map, autopilot=3)
        self.assertTrue(res["success"], res)
        self.assertEqual((res["mode"], calls), ("GUIDED", [(4, 0, 0)]))
        self.assertNotIn("requestedMode", res)

    def test_unknown_mode_still_refused(self):
        res, calls = self.run_set_mode("ACRO_TURBO", self.PX4_MAP, autopilot=12)
        self.assertFalse(res["success"])
        self.assertEqual(calls, [])


class TakeoffAltitude(unittest.TestCase):
    """PX4 v1.18 SITL accepted "take off to 15 m" and stayed on the ground: it
    reads NAV_TAKEOFF param7 as AMSL (home was 489 m) and param5/6 as lat/lon."""

    def run_takeoff(self, autopilot, beats, altitude=15):
        import io, json, types
        from contextlib import redirect_stdout
        from unittest import mock

        sent = []
        link = FakeMav(beats)
        link.mouse_autopilot = autopilot
        link.mav = types.SimpleNamespace(command_long_send=lambda *a: sent.append(a))
        ml = types.SimpleNamespace(MAV_CMD_NAV_TAKEOFF=22, MAV_CMD_REQUEST_MESSAGE=512, MAVLINK_MSG_ID_HOME_POSITION=242)
        args = types.SimpleNamespace(connection="udpin:0.0.0.0:14550", action="takeoff", mode=None,
                                     altitude=altitude, pitch=None, yaw=None, timeout=0.5)
        out = io.StringIO()
        with mock.patch.object(vc, "connect", return_value=(types.SimpleNamespace(mavlink=ml), link)), redirect_stdout(out):
            try:
                vc.cmd_action(args)
            except SystemExit:
                pass
        takeoffs = [a for a in sent if a[2] == 22]
        return json.loads(out.getvalue().strip().splitlines()[-1]), takeoffs

    def test_px4_takeoff_altitude_is_home_amsl_plus_height(self):
        home = Msg(kind="HOME_POSITION", altitude=489_400)  # mm AMSL
        _, takeoffs = self.run_takeoff(12, [home, ack(22, 0)])
        self.assertEqual(len(takeoffs), 1)
        p = takeoffs[0][4:]
        self.assertAlmostEqual(p[6], 504.4, places=3)
        for v in p[3:6]:
            self.assertNotEqual(v, v, "yaw/lat/lon must be NaN (PX4 uses finite lat/lon as the target)")

    def test_px4_home_from_global_position_when_no_home_position(self):
        gpi = Msg(kind="GLOBAL_POSITION_INT", alt=489_000, relative_alt=-100)
        _, takeoffs = self.run_takeoff(12, [gpi, ack(22, 0)])
        self.assertAlmostEqual(takeoffs[0][4:][6], 504.1, places=3)

    def test_px4_takeoff_refused_without_home_altitude(self):
        res, takeoffs = self.run_takeoff(12, [ack(22, 0)])
        self.assertFalse(res["success"])
        self.assertEqual(takeoffs, [], "no takeoff with an altitude PX4 would misread")

    def test_ardupilot_takeoff_unchanged(self):
        res, takeoffs = self.run_takeoff(3, [ack(22, 0)])
        self.assertTrue(res["success"], res)
        self.assertEqual(list(takeoffs[0][4:]), [0, 0, 0, 0, 0, 0, 15.0])


class Px4Hold(unittest.TestCase):
    """PX4 v1.18 SITL: a go-to flies inside Hold (LOITER), so the geofence
    "hold" (set LOITER) changed nothing and the vehicle kept flying out of the
    zone. On PX4 hold is now DO_REPOSITION "pause": change-mode flag, NaN position."""

    LOITER = (1, 4, 3)

    def run_hold(self, autopilot, beats):
        import io, json, types
        from contextlib import redirect_stdout
        from unittest import mock

        sent, modes = [], []

        class Link(FakeMav):
            def mode_mapping(self):
                return {"LOITER": Px4Hold.LOITER, "RTL": (1, 4, 5)} if autopilot == 12 else {"BRAKE": 17, "LOITER": 5}

            def set_mode(self, *a):
                modes.append(a)

        link = Link(beats)
        link.mouse_autopilot = autopilot
        link.mav = types.SimpleNamespace(command_long_send=lambda *a: sent.append(a))
        ml = types.SimpleNamespace(MAV_CMD_DO_REPOSITION=192)
        args = types.SimpleNamespace(connection="udpin:0.0.0.0:14550", action="hold", mode=None,
                                     altitude=None, pitch=None, yaw=None, timeout=0.5)
        out = io.StringIO()
        with mock.patch.object(vc, "connect", return_value=(types.SimpleNamespace(mavlink=ml), link)), redirect_stdout(out):
            try:
                vc.cmd_action(args)
            except SystemExit:
                pass
        return json.loads(out.getvalue().strip().splitlines()[-1]), sent, modes

    def px4_loiter_hb(self):
        return Msg(kind="HEARTBEAT", custom_mode=vc.expected_custom_mode(self.LOITER), src=(1, 1), autopilot=12)

    def test_px4_hold_is_a_reposition_pause(self):
        res, sent, modes = self.run_hold(12, [ack(192, 0), self.px4_loiter_hb()])
        self.assertTrue(res["success"], res)
        self.assertEqual((res["action"], res["mode"]), ("hold", "LOITER"))
        self.assertEqual(len(sent), 1)
        p = sent[0][4:]
        self.assertEqual(sent[0][2], 192)
        self.assertEqual(p[1], 1, "MAV_DO_REPOSITION_FLAGS_CHANGE_MODE")
        self.assertTrue(all(v != v for v in p[3:7]), "yaw/lat/lon/alt NaN = stop where possible")
        self.assertEqual(modes, [], "not just a request for the mode it is already in")

    def test_px4_hold_needs_ack_and_hold_mode(self):
        res, _, _ = self.run_hold(12, [ack(192, 4), self.px4_loiter_hb()])
        self.assertFalse(res["success"])
        res, _, _ = self.run_hold(12, [ack(192, 0)])
        self.assertFalse(res["success"])
        self.assertEqual(res["ackName"], "MODE_NOT_CONFIRMED")

    def test_ardupilot_hold_still_brake(self):
        res, sent, modes = self.run_hold(3, [Msg(kind="HEARTBEAT", custom_mode=17, src=(1, 1), autopilot=3)])
        self.assertTrue(res["success"], res)
        self.assertEqual((res["mode"], modes, sent), ("BRAKE", [(17,)], []))
