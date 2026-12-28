"""End-to-end flows of the safety-relevant MAVLink bridges against a simulated
flight controller: vehicle actions (arm, disarm, takeoff, mode changes,
geofence aliases), fence upload/download and rally upload/download.

The simulated FC answers PARAM_SET / PARAM_REQUEST_READ / FENCE_* / RALLY_* /
COMMAND_LONG the way ArduPilot does over a lossless link, and can be told to
refuse, drop or corrupt replies. No pymavlink, network or hardware is used.
Wait loops run on a fake clock (each time() call advances it), so timeouts
cost no wall time.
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


def load(name):
    spec = importlib.util.spec_from_file_location(f"flows_{name}", SCRIPTS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


vc = load("mavlink_vehicle_control")
fence = load("mavlink_fence")
rally = load("mavlink_rally")
import mavlink_common  # noqa: E402  (the module the bridges import their helpers from)

ML = SimpleNamespace(
    MAV_CMD_COMPONENT_ARM_DISARM=400, MAV_CMD_NAV_TAKEOFF=22, MAV_CMD_DO_MOUNT_CONTROL=205, MAV_CMD_MISSION_START=300,
    MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN=246, MAV_MOUNT_MODE_MAVLINK_TARGETING=2, MAV_PARAM_TYPE_REAL32=9,
)
MAVUTIL = SimpleNamespace(mavlink=ML)
SQUARE = [
    {"lat": 29.0, "lng": -95.0},
    {"lat": 29.0, "lng": -94.99},
    {"lat": 29.01, "lng": -94.99},
    {"lat": 29.01, "lng": -95.0},
]


class TickClock:
    """time() advances 50 ms per call; sleep() advances by its argument."""

    def __init__(self):
        self.now = 0.0

    def time(self):
        self.now += 0.05
        return self.now

    def sleep(self, dt):
        self.now += dt


def fake_clock(stack):
    clock = TickClock()
    for mod in (vc, fence, rally, mavlink_common):
        stack.enter_context(mock.patch.object(mod, "time", clock))
    return clock


class Msg(SimpleNamespace):
    def __init__(self, kind, src=(1, 1), **kw):
        super().__init__(kind=kind, **kw)
        self._src = src

    def get_type(self):
        return self.kind

    def get_srcSystem(self):
        return self._src[0]

    def get_srcComponent(self):
        return self._src[1]


class SimFC:
    """A flight controller on the other end of the link."""

    target_system = 1
    target_component = 1

    def __init__(self, params=None, armed=False, modes=None):
        self.params = dict(params or {})
        self.armed = armed
        self.modes = modes if modes is not None else {"STABILIZE": 0, "GUIDED": 4, "LOITER": 5, "RTL": 6, "LAND": 9, "BRAKE": 17}
        self.fence = {}
        self.rally = {}
        self.queue = []
        self.sent = []  # (kind, args) of everything the bridge sent
        self.refuse_params = set()
        self.drop_fence_fetch = set()
        self.corrupt_fence = set()
        self.drop_rally_fetch = set()
        self.ack_result = 0
        self.ack = True
        self.mode_confirms = True
        self.custom_mode = 0
        self.mav = self

    # --- link side
    def recv_match(self, type=None, blocking=True, timeout=None):
        for i, m in enumerate(self.queue):
            if m.kind == type:
                return self.queue.pop(i)
        if type == "HEARTBEAT":
            return Msg("HEARTBEAT", base_mode=(128 if self.armed else 0) | 81, custom_mode=self.custom_mode, autopilot=3)
        return None

    def mode_mapping(self):
        return self.modes

    def set_mode(self, mode):
        self.sent.append(("set_mode", (mode,)))
        if self.mode_confirms:
            self.custom_mode = mode

    # --- MAVLink messages the bridges send
    def param_set_send(self, ts, tc, name, value, ptype):
        name = name.decode() if isinstance(name, bytes) else name
        self.sent.append(("param_set", (name, value)))
        if name not in self.refuse_params:
            self.params[name] = float(value)
        if name in self.params:
            self.queue.append(Msg("PARAM_VALUE", param_id=name, param_value=self.params[name]))

    def param_request_read_send(self, ts, tc, name, idx):
        name = name.decode() if isinstance(name, bytes) else name
        if name in self.params:
            # pymavlink on Python 3 gives str ids; the bridges also accept bytes.
            self.queue.append(Msg("PARAM_VALUE", param_id=name.encode() + b"\x00", param_value=self.params[name]))

    def fence_point_send(self, ts, tc, idx, count, lat, lng):
        self.sent.append(("fence_point", (idx, count, lat, lng)))
        self.fence[idx] = (lat + (0.001 if idx in self.corrupt_fence else 0.0), lng)

    def fence_fetch_point_send(self, ts, tc, idx):
        if idx in self.fence and idx not in self.drop_fence_fetch:
            lat, lng = self.fence[idx]
            self.queue.append(Msg("FENCE_POINT", idx=idx, lat=lat, lng=lng))

    def rally_point_send(self, ts, tc, idx, count, lat, lng, alt, break_alt, land_dir, flags):
        self.sent.append(("rally_point", (idx, count, lat, lng, alt)))
        self.rally[idx] = dict(idx=idx, lat=lat, lng=lng, alt=alt, break_alt=break_alt, land_dir=land_dir, flags=flags)

    def rally_fetch_point_send(self, ts, tc, idx):
        if idx in self.rally and idx not in self.drop_rally_fetch:
            self.queue.append(Msg("RALLY_POINT", **self.rally[idx]))

    def command_long_send(self, ts, tc, command, confirmation, *params):
        self.sent.append(("command_long", (command,) + tuple(params)))
        if self.ack:
            self.queue.append(Msg("COMMAND_ACK", command=command, result=self.ack_result))

    def manual_control_send(self, target, x, y, z, r, buttons):
        self.sent.append(("manual", (x, y, z, r, buttons)))

    def commands(self):
        return [a for k, a in self.sent if k == "command_long"]

    def param_writes(self):
        return [a for k, a in self.sent if k == "param_set"]


def run(fn, args, patches, stdin=None):
    """Run a bridge command; return (exit code, last JSON line printed)."""
    out = io.StringIO()
    code = 0
    with ExitStack() as stack:
        fake_clock(stack)
        for (mod, attr), value in patches.items():
            stack.enter_context(mock.patch.object(mod, attr, value))
        if stdin is not None:
            stack.enter_context(mock.patch.object(sys, "stdin", io.StringIO(json.dumps(stdin))))
        stack.enter_context(redirect_stdout(out))
        try:
            fn(args)
        except SystemExit as e:
            code = e.code
    lines = out.getvalue().strip().splitlines()
    return code, json.loads(lines[-1]) if lines else None


def p(mod, attr):
    return (mod, attr)


class VehicleActionTests(unittest.TestCase):
    def action(self, fc, action, **kw):
        args = SimpleNamespace(connection="udpout:127.0.0.1:14550", action=action, mode=kw.get("mode"),
                               altitude=kw.get("altitude"), pitch=kw.get("pitch"), yaw=kw.get("yaw"), timeout=1.0)
        return run(vc.cmd_action, args, {p(vc, "connect"): lambda c, t: (MAVUTIL, fc)})

    def test_arm_and_disarm_send_component_arm_disarm(self):
        fc = SimFC()
        code, out = self.action(fc, "arm")
        self.assertEqual((code, out["success"], out["ackName"]), (0, True, "ACCEPTED"))
        self.assertEqual(fc.commands()[-1][:2], (400, 1))
        code, out = self.action(fc, "disarm")
        self.assertEqual((code, out["success"]), (0, True))
        self.assertEqual(fc.commands()[-1][:2], (400, 0))

    def test_refused_or_unacknowledged_arm_is_a_failure(self):
        fc = SimFC()
        fc.ack_result = 2  # DENIED (e.g. pre-arm checks failed)
        code, out = self.action(fc, "arm")
        self.assertEqual(code, 3)
        self.assertFalse(out["success"])
        self.assertIn("DENIED", out["error"])
        fc = SimFC()
        fc.ack = False
        code, out = self.action(fc, "arm")
        self.assertEqual((code, out["ackName"]), (3, "NO_ACK"))

    def test_takeoff_altitude_bounds_are_checked_before_anything_is_sent(self):
        for bad in (0.1, vc.MAX_TAKEOFF_ALT_M + 1, 10000):
            fc = SimFC()
            code, out = self.action(fc, "takeoff", altitude=bad)
            self.assertEqual(code, 1, bad)
            self.assertIn("takeoff altitude", out["error"])
            self.assertEqual(fc.sent, [], f"nothing may be sent for altitude {bad}")
        fc = SimFC()
        code, out = self.action(fc, "takeoff", altitude=15)
        self.assertEqual(code, 0)
        cmd = fc.commands()[-1]
        self.assertEqual((cmd[0], cmd[-1]), (22, 15.0))  # NAV_TAKEOFF, param7 = altitude

    def test_set_mode_confirmed_from_heartbeat(self):
        fc = SimFC()
        code, out = self.action(fc, "set_mode", mode="guided")
        self.assertEqual((code, out["ackName"]), (0, "MODE_CONFIRMED"))
        self.assertEqual(fc.sent, [("set_mode", (4,))])

    def test_mission_start_sends_mission_start_and_confirms_auto(self):
        # COV7-MSTART: MAV_CMD_MISSION_START (300), then a heartbeat in AUTO.
        class StartingFC(SimFC):
            def command_long_send(self, ts, tc, command, confirmation, *params):
                super().command_long_send(ts, tc, command, confirmation, *params)
                if command == 300 and self.ack_result == 0 and self.mode_confirms:
                    self.custom_mode = self.modes["AUTO"]
        modes = {"STABILIZE": 0, "AUTO": 3, "GUIDED": 4, "RTL": 6, "LAND": 9}
        fc = StartingFC(modes=dict(modes))
        code, out = self.action(fc, "mission_start")
        self.assertEqual((code, out["success"], out["mode"]), (0, True, "AUTO"))
        self.assertEqual(fc.commands()[-1][0], 300)
        # Accepted but the vehicle never reports AUTO: a failure.
        fc = StartingFC(modes=dict(modes))
        fc.mode_confirms = False
        code, out = self.action(fc, "mission_start")
        self.assertEqual((code, out["ackName"]), (3, "MODE_NOT_CONFIRMED"))
        # Refused (e.g. no mission on board).
        fc = StartingFC(modes=dict(modes))
        fc.ack_result = 4  # FAILED
        code, out = self.action(fc, "mission_start")
        self.assertEqual(code, 3)
        self.assertFalse(out["success"])
        # PX4 names the mode MISSION.
        fc = SimFC(modes={"POSCTL": 0, "MISSION": 7, "RTL": 8})
        fc.command_long_send = lambda ts, tc, command, confirmation, *pr: (SimFC.command_long_send(fc, ts, tc, command, confirmation, *pr), setattr(fc, "custom_mode", 7))
        code, out = self.action(fc, "mission_start")
        self.assertEqual((code, out["mode"]), (0, "MISSION"))
        # No mission mode at all: refused before anything is sent.
        fc = SimFC()
        code, out = self.action(fc, "mission_start")
        self.assertEqual(code, 1)
        self.assertEqual(fc.commands(), [])

    def test_set_mode_not_reflected_in_heartbeat_is_a_failure(self):
        fc = SimFC()
        fc.mode_confirms = False
        code, out = self.action(fc, "set_mode", mode="RTL")
        self.assertEqual((code, out["ackName"]), (3, "MODE_NOT_CONFIRMED"))

    def test_unknown_or_missing_mode_is_refused_without_sending(self):
        fc = SimFC()
        code, out = self.action(fc, "set_mode", mode="ACRO_TURBO")
        self.assertEqual(code, 1)
        self.assertIn("Unknown mode", out["error"])
        code, out = self.action(fc, "set_mode", mode="")
        self.assertEqual(code, 1)
        self.assertEqual(fc.sent, [])

    def test_geofence_aliases(self):
        fc = SimFC()
        self.assertEqual(self.action(fc, "rtl")[0], 0)
        self.assertEqual(self.action(fc, "land")[0], 0)
        self.assertEqual(self.action(fc, "hold")[0], 0)
        self.assertEqual([a[0] for k, a in fc.sent], [6, 9, 17])  # RTL, LAND, BRAKE
        # Without BRAKE (e.g. a plane or PX4 mapping), hold falls back to a position hold.
        fc = SimFC(modes={"LOITER": 12, "RTL": 11})
        code, out = self.action(fc, "hold")
        self.assertEqual((code, out["mode"]), (0, "LOITER"))

    def test_gimbal_and_unknown_action(self):
        fc = SimFC()
        code, _ = self.action(fc, "gimbal", pitch=-30, yaw=10)
        self.assertEqual(code, 0)
        cmd = fc.commands()[-1]
        self.assertEqual((cmd[0], cmd[1], cmd[3], cmd[-1]), (205, -30.0, 10.0, 2))
        code, out = self.action(fc, "self_destruct")
        self.assertEqual(code, 1)
        self.assertIn("action must be", out["error"])

    def test_reboot_when_disarmed_sends_reboot(self):
        fc = SimFC(armed=False)
        code, _ = self.action(fc, "reboot")
        self.assertEqual(code, 0)
        self.assertEqual(fc.commands()[-1][:2], (246, 1))

    def test_connection_failure_is_reported(self):
        def boom(conn, timeout):
            raise RuntimeError("No heartbeat received")

        args = SimpleNamespace(connection="udpout:127.0.0.1:14550", action="arm", mode=None, altitude=None,
                               pitch=None, yaw=None, timeout=1.0)
        code, out = run(vc.cmd_action, args, {p(vc, "connect"): boom})
        self.assertEqual((code, out["success"]), (1, False))
        self.assertIn("No heartbeat", out["error"])

    def test_connect_requires_a_connection_and_a_heartbeat(self):
        fake_mav = SimpleNamespace(wait_heartbeat=lambda timeout: None)
        with mock.patch.object(vc, "require_mavutil", return_value=MAVUTIL), \
             mock.patch.object(mavlink_common, "open_mavlink", return_value=fake_mav):
            with self.assertRaisesRegex(RuntimeError, "Connection string required"):
                vc.connect("  ", 1.0)
            with self.assertRaisesRegex(RuntimeError, "No heartbeat"):
                vc.connect("udpout:127.0.0.1:14550", 1.0)

    def test_manual_clamps_sticks(self):
        fc = SimFC()
        args = SimpleNamespace(connection="x", timeout=1.0, x=5000, y=-5000, z=-1, r=3, buttons=-4, duration_ms=300)
        code, out = run(vc.cmd_manual, args, {p(vc, "connect"): lambda c, t: (MAVUTIL, fc)})
        self.assertEqual(code, 0)
        self.assertEqual((out["x"], out["y"], out["z"], out["buttons"]), (1000, -1000, 0, 0))
        sends = [a for k, a in fc.sent if k == "manual"]
        self.assertEqual(len(sends), 3)  # 300 ms at 10 Hz
        self.assertTrue(all(s == (1000, -1000, 0, 3, 0) for s in sends))


class FenceFlowTests(unittest.TestCase):
    def upload(self, fc, payload):
        return run(fence.cmd_upload, SimpleNamespace(connection="x", timeout=1.0), stdin=payload,
                   patches={p(fence, "require_mavutil"): lambda: MAVUTIL, p(fence, "connect_mav"): lambda m, c, t: fc})

    def download(self, fc):
        return run(fence.cmd_download, SimpleNamespace(connection="x", timeout=1.0),
                   patches={p(fence, "require_mavutil"): lambda: MAVUTIL, p(fence, "connect_mav"): lambda m, c, t: fc})

    def test_upload_writes_verifies_and_enables(self):
        fc = SimFC(params={"FENCE_ENABLE": 0.0, "FENCE_TYPE": 0.0})
        code, out = self.upload(fc, {"points": SQUARE, "action": "rtl", "minAltitude": 5, "maxAltitude": 100})
        self.assertEqual(code, 0, out)
        self.assertEqual((out["uploadedPoints"], out["fenceTotal"], out["enabled"]), (4, 6, True))
        writes = fc.param_writes()
        self.assertEqual(writes[0], ("FENCE_ENABLE", 0))  # disabled while rewriting
        self.assertEqual(writes[-1], ("FENCE_ENABLE", 1))
        self.assertEqual(fc.params["FENCE_ACTION"], 1.0)
        self.assertEqual(fc.params["FENCE_TYPE"], 1 | 4 | 8)  # alt max, polygon, alt min
        self.assertEqual((fc.params["FENCE_ALT_MIN"], fc.params["FENCE_ALT_MAX"]), (5.0, 100.0))
        self.assertEqual(fc.fence[1], (29.0, -95.0))
        self.assertEqual(fc.fence[5], fc.fence[1])  # closed polygon

        # Download returns the polygon without the return point or closing vertex.
        code, out = self.download(fc)
        self.assertEqual(code, 0, out)
        self.assertEqual(out["points"], SQUARE)
        self.assertEqual(out["count"], 4)
        self.assertEqual((out["action"], out["enabled"], out["maxAltitude"]), (1, True, 100.0))
        self.assertAlmostEqual(out["returnPoint"]["lat"], 29.005)

    def test_upload_disabled_keeps_previous_enable_state(self):
        fc = SimFC(params={"FENCE_ENABLE": 1.0, "FENCE_TYPE": 2.0})
        code, out = self.upload(fc, {"points": SQUARE, "enable": False})
        self.assertEqual(code, 0, out)
        self.assertEqual(fc.params["FENCE_ENABLE"], 1.0)
        self.assertEqual(fc.params["FENCE_TYPE"], 2 | 4)  # keeps the existing circle bit
        self.assertTrue(out["enabled"])

    def test_corrupted_point_fails_and_reenables(self):
        fc = SimFC(params={"FENCE_ENABLE": 1.0, "FENCE_TYPE": 0.0})
        fc.corrupt_fence.add(2)
        code, out = self.upload(fc, {"points": SQUARE})
        self.assertEqual(code, 1)
        self.assertIn("Fence point 2 did not verify", out["error"])
        self.assertEqual(fc.params["FENCE_ENABLE"], 1.0, "the fence must not be left disabled")
        self.assertNotIn("FENCE_ACTION", fc.params)

    def test_dropped_readback_fails(self):
        fc = SimFC(params={"FENCE_ENABLE": 0.0, "FENCE_TYPE": 0.0})
        fc.drop_fence_fetch.add(3)
        code, out = self.upload(fc, {"points": SQUARE})
        self.assertEqual(code, 1)
        self.assertIn("did not verify", out["error"])

    def test_invalid_payloads_are_refused_before_touching_the_vehicle(self):
        for payload, msg in (
            ({"points": SQUARE, "action": "explode"}, "unknown fence action"),
            ({"points": SQUARE, "minAltitude": 50, "maxAltitude": 10}, "below maxAltitude"),
            ({"points": SQUARE, "maxAltitude": "nan"}, "finite"),
            ({"points": SQUARE[:2]}, "at least 3"),
        ):
            fc = SimFC(params={"FENCE_ENABLE": 1.0})
            code, out = self.upload(fc, payload)
            self.assertEqual(code, 1, payload)
            self.assertIn(msg, out["error"])
            self.assertEqual(fc.sent, [], payload)

    def test_unreadable_fence_enable_aborts(self):
        fc = SimFC(params={})
        code, out = self.upload(fc, {"points": SQUARE})
        self.assertEqual(code, 1)
        self.assertIn("FENCE_ENABLE", out["error"])
        self.assertEqual(fc.param_writes(), [])

    def test_refused_param_write_is_a_failure(self):
        fc = SimFC(params={"FENCE_ENABLE": 1.0, "FENCE_TYPE": 0.0, "FENCE_ACTION": 0.0})
        fc.refuse_params.add("FENCE_ACTION")
        code, out = self.upload(fc, {"points": SQUARE, "action": "land"})
        self.assertEqual(code, 1)
        self.assertIn("did not confirm FENCE_ACTION", out["error"])
        self.assertEqual(fc.params["FENCE_ENABLE"], 1.0)

    def test_download_errors(self):
        code, out = self.download(SimFC(params={}))
        self.assertEqual(code, 1)
        self.assertIn("FENCE_TOTAL", out["error"])
        fc = SimFC(params={"FENCE_TOTAL": 3.0})
        fc.fence = {0: (29.0, -95.0), 1: (29.0, -94.99)}
        code, out = self.download(fc)
        self.assertEqual(code, 1)
        self.assertIn("Missing fence points [2]", out["error"])

    def test_connect_mav(self):
        hb = SimpleNamespace()
        good = SimpleNamespace(wait_heartbeat=lambda timeout: hb)
        silent = SimpleNamespace(wait_heartbeat=lambda timeout: None)
        for mod in (fence, rally):
            with self.assertRaisesRegex(RuntimeError, "required"):
                mod.connect_mav(MAVUTIL, "", 1.0)
            with mock.patch.object(mavlink_common, "open_mavlink", return_value=good) as om:
                self.assertIs(mod.connect_mav(MAVUTIL, "serial:/dev/ttyUSB0:", 1.0), good)
                self.assertEqual(om.call_args[0][1], "/dev/ttyUSB0,57600")
            with mock.patch.object(mavlink_common, "open_mavlink", return_value=silent):
                with self.assertRaisesRegex(RuntimeError, "No heartbeat"):
                    mod.connect_mav(MAVUTIL, "udpout:127.0.0.1:14550", 1.0)


class RallyFlowTests(unittest.TestCase):
    POINTS = [
        {"lat": 29.7174, "lng": -95.4018, "alt": 40, "landDir": 90},
        {"lat": 29.72, "lng": -95.40, "altitude": 30},
    ]

    def upload(self, fc, payload):
        return run(rally.cmd_upload, SimpleNamespace(connection="x", timeout=1.0), stdin=payload,
                   patches={p(rally, "require_mavutil"): lambda: MAVUTIL, p(rally, "connect_mav"): lambda m, c, t: fc})

    def download(self, fc):
        return run(rally.cmd_download, SimpleNamespace(connection="x", timeout=1.0),
                   patches={p(rally, "require_mavutil"): lambda: MAVUTIL, p(rally, "connect_mav"): lambda m, c, t: fc})

    def test_upload_and_download_round_trip(self):
        fc = SimFC(params={"RALLY_TOTAL": 0.0})
        code, out = self.upload(fc, {"points": self.POINTS})
        self.assertEqual((code, out["uploadedRallyPoints"]), (0, 2))
        self.assertEqual(fc.params["RALLY_TOTAL"], 2.0)
        self.assertEqual(fc.rally[0]["lat"], 297174000)
        code, out = self.download(fc)
        self.assertEqual(code, 0, out)
        self.assertEqual(out["count"], 2)
        self.assertAlmostEqual(out["points"][0]["lat"], 29.7174)
        self.assertEqual(out["points"][0]["landDir"], 90.0)
        self.assertEqual(out["points"][1]["altitude"], 30.0)

    def test_invalid_points_refused_before_connecting(self):
        connected = []
        for payload, msg in (
            ({"points": "nope"}, "points array required"),
            ({"points": [dict(self.POINTS[0])] * 11}, "maximum is 10"),
            ({"points": [{"lat": 0, "lng": 0, "alt": 5}]}, "null-island"),
        ):
            code, out = run(rally.cmd_upload, SimpleNamespace(connection="x", timeout=1.0), stdin=payload,
                            patches={p(rally, "require_mavutil"): lambda: MAVUTIL,
                               p(rally, "connect_mav"): lambda m, c, t: connected.append(1)})
            self.assertEqual(code, 1, payload)
            self.assertIn(msg, out["error"])
        self.assertEqual(connected, [])

    def test_unconfirmed_total_or_lost_point_fails(self):
        fc = SimFC(params={"RALLY_TOTAL": 0.0})
        fc.refuse_params.add("RALLY_TOTAL")
        code, out = self.upload(fc, {"points": self.POINTS})
        self.assertEqual(code, 1)
        self.assertIn("RALLY_TOTAL", out["error"])
        self.assertEqual([k for k, _ in fc.sent if k == "rally_point"], [])
        fc = SimFC(params={"RALLY_TOTAL": 0.0})
        fc.drop_rally_fetch.add(1)
        code, out = self.upload(fc, {"points": self.POINTS})
        self.assertEqual(code, 1)
        self.assertIn("Rally point 2 did not verify", out["error"])

    def test_download_errors(self):
        code, out = self.download(SimFC(params={}))
        self.assertEqual(code, 1)
        self.assertIn("RALLY_TOTAL", out["error"])
        fc = SimFC(params={"RALLY_TOTAL": 2.0})
        fc.rally = {0: dict(idx=0, lat=297174000, lng=-954018000, alt=40, break_alt=40, land_dir=0, flags=0)}
        code, out = self.download(fc)
        self.assertEqual(code, 1)
        self.assertIn("Missing rally points [1]", out["error"])

    def test_legacy_set_param_sends_real32(self):
        fc = SimFC(params={})
        with ExitStack() as stack:
            fake_clock(stack)
            rally.set_param(fc, MAVUTIL, "RALLY_LIMIT_KM", 2)
        self.assertEqual(fc.param_writes(), [("RALLY_LIMIT_KM", 2.0)])


class SigningSetupTests(unittest.TestCase):
    """open_mavlink turns on MAVLink2 signing whenever a key is configured."""

    class Proto:
        def __init__(self):
            self.signing = SimpleNamespace(timestamp=0)
            self.sent = []

        def send(self, msg, *a, **kw):
            self.sent.append((msg, self.signing.timestamp))

    def fake_mavutil(self):
        conns = []
        proto = self.Proto()

        def connection(conn_str, autoreconnect=True):
            m = SimpleNamespace(mav=proto, setups=[])
            m.setup_signing = lambda key, **kw: m.setups.append((key, kw))
            conns.append((conn_str, autoreconnect, m))
            return m

        mu = SimpleNamespace(mavlink20=lambda: True, mavlink_connection=connection)
        return mu, conns, proto

    def test_no_key_means_no_signing(self):
        mu, conns, _ = self.fake_mavutil()
        m = mavlink_common.open_mavlink(mu, "udpout:127.0.0.1:14550", env={})
        self.assertEqual(m.setups, [])
        self.assertFalse(conns[0][1], "bridges must not auto-reconnect")

    def test_key_enables_signing_and_rejects_unsigned(self):
        mu, _, proto = self.fake_mavutil()
        key = "ab" * 32
        with mock.patch.dict("os.environ", {mavlink_common.SIGNING_KEY_ENV: key}):
            m = mavlink_common.open_mavlink(mu, "udpout:127.0.0.1:14550", link_id=mavlink_common.LINK_ID_INSPECTOR)
        (got_key, kw), = m.setups
        self.assertEqual(got_key, bytes.fromhex(key))
        self.assertTrue(kw["sign_outgoing"])
        self.assertIsNone(kw["allow_unsigned_callback"], "unsigned messages from the vehicle must be dropped")
        self.assertEqual(kw["link_id"], mavlink_common.LINK_ID_INSPECTOR)
        # Each send pulls the signing timestamp up to the wall clock.
        m.mav.send("MSG")
        self.assertGreater(proto.sent[0][1], 0)

    def test_short_passphrase_is_refused(self):
        mu, conns, _ = self.fake_mavutil()
        with self.assertRaises(ValueError):
            mavlink_common.open_mavlink(mu, "udpout:127.0.0.1:14550", env={mavlink_common.SIGNING_KEY_ENV: "short"})
        self.assertEqual(conns, [], "no link may open with a bad key")


if __name__ == "__main__":
    unittest.main()
