"""End-to-end checks of the pymavlink bridge scripts against ArduPilot or PX4 SITL.

Opt-in: skipped unless MOUSE_SITL_CONNECTION is set, e.g.

    MOUSE_SITL_CONNECTION=tcp:127.0.0.1:5760 python3 -m unittest discover -s tests/sitl -v

Needs pymavlink and a running ArduCopter or PX4 SITL (see tests/sitl/README.md).
The autopilot is read from the vehicle's HEARTBEAT; where ArduPilot and PX4
legitimately differ (home item, mode names, fence/rally protocols) the
expectation follows the autopilot.
The vehicle must be DISARMED on the ground; nothing here arms it or flies.
These tests write the mission, fence, rally points and fence parameters of the
SITL vehicle: never point MOUSE_SITL_CONNECTION at a real aircraft.
"""
import json
import os
import subprocess
import sys
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS = os.path.join(ROOT, "scripts")
CONN = os.environ.get("MOUSE_SITL_CONNECTION", "").strip()
# ArduPilot SITL default home (CMAC, Canberra). PX4 SITL starts elsewhere
# (Zurich by default), so for PX4 the vehicle's own position is used.
HOME_LAT, HOME_LNG = -35.363261, 149.165230
MAV_AUTOPILOT_ARDUPILOTMEGA, MAV_AUTOPILOT_PX4 = 3, 12
_VEHICLE = {}


def vehicle():
    """Autopilot type and position from the vehicle itself (read once)."""
    if not _VEHICLE:
        from pymavlink import mavutil
        mav = mavutil.mavlink_connection(CONN, autoreconnect=False)
        try:
            deadline = time.time() + 30
            while time.time() < deadline and "autopilot" not in _VEHICLE:
                hb = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=1)
                if hb is not None and hb.autopilot != mavutil.mavlink.MAV_AUTOPILOT_INVALID:
                    _VEHICLE["autopilot"] = int(hb.autopilot)
                    mav.target_system = hb.get_srcSystem()
            if "autopilot" not in _VEHICLE:
                raise AssertionError(f"no autopilot heartbeat on {CONN}")
            pos = mav.recv_match(type="GLOBAL_POSITION_INT", blocking=True, timeout=10)
            _VEHICLE["pos"] = (pos.lat / 1e7, pos.lon / 1e7) if pos is not None and pos.lat else None
        finally:
            mav.close()
    return _VEHICLE


def is_px4():
    return vehicle()["autopilot"] == MAV_AUTOPILOT_PX4


def home():
    if is_px4() and vehicle().get("pos"):
        return vehicle()["pos"]
    return HOME_LAT, HOME_LNG


# Wall-clock timeouts assume a simulator running at about real time. On a
# loaded machine SITL can run several times slower (PX4 SIH measured at 0.14x
# while this host was at load ~800); MOUSE_SITL_TIME_SCALE=N stretches every
# wall-clock wait here, and the bridges' --timeout, N times. Default 1.
TIME_SCALE = max(1.0, float(os.environ.get("MOUSE_SITL_TIME_SCALE", "1") or 1))
BRIDGE_TIMEOUTS = {"mavlink_vehicle_control.py": 8.0, "mavlink_mission.py": 12.0,
                   "mavlink_fence.py": 10.0, "mavlink_rally.py": 10.0}


def run(script, args, payload=None, timeout=90):
    extra = []
    if TIME_SCALE > 1 and "--timeout" not in args and script in BRIDGE_TIMEOUTS:
        extra = ["--timeout", str(BRIDGE_TIMEOUTS[script] * TIME_SCALE)]
    proc = subprocess.run(
        [sys.executable, os.path.join(SCRIPTS, script), *args, *extra, "--connection", CONN],
        input=json.dumps(payload) if payload is not None else None,
        capture_output=True,
        text=True,
        timeout=timeout * TIME_SCALE,
    )
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip().startswith("{")]
    if not lines:
        raise AssertionError(f"{script} {args}: no JSON output\nstdout={proc.stdout}\nstderr={proc.stderr}")
    return json.loads(lines[-1]), proc.returncode


def off(dn, de):
    """A point dn/de metres from home."""
    import math
    lat0, lng0 = home()
    return {
        "lat": lat0 + dn / 111_320.0,
        "lng": lng0 + de / (111_320.0 * math.cos(math.radians(lat0))),
    }


@unittest.skipUnless(CONN, "set MOUSE_SITL_CONNECTION to run SITL tests")
class SitlBridgeTests(unittest.TestCase):
    def test_1_mission_round_trip(self):
        wps = [
            {**off(0, 0), "altitude": 20, "action": "takeoff"},
            {**off(50, 0), "altitude": 30, "action": "flythrough"},
            {**off(50, 50), "altitude": 30, "action": "hover", "actionParams": {"seconds": 5}},
            {**off(0, 50), "altitude": 25, "action": "do_set_roi", "actionParams": {"roiLat": off(10, 10)["lat"], "roiLng": off(10, 10)["lng"], "roiAlt": 0}},
            {**off(0, 0), "altitude": 0, "action": "land"},
        ]
        res, code = run("mavlink_mission.py", ["upload"], {"waypoints": wps})
        self.assertTrue(res.get("success"), res)
        self.assertEqual(code, 0)
        down, code = run("mavlink_mission.py", ["download"])
        self.assertTrue(down.get("success"), down)
        got = down["waypoints"]
        self.assertEqual(len(got), len(wps), got)
        if is_px4():
            self.assertIsNone(down.get("home"), "PX4 has no home item at seq 0")
        else:
            self.assertIsNotNone(down.get("home"), "ArduPilot home item returned separately")
        self.assertAlmostEqual(got[1]["lat"], wps[1]["lat"], places=6)
        self.assertAlmostEqual(got[1]["altitude"], 30, places=1)
        self.assertEqual(got[0]["action"], "takeoff", "first operator item not replaced by home")
        self.assertEqual(got[-1]["action"], "land")
        # PX4 rejected a located DO_SET_ROI; it now gets DO_SET_ROI_LOCATION.
        self.assertEqual(got[3]["action"], "do_set_roi", got[3])
        self.assertAlmostEqual(got[3]["actionParams"]["roiLat"], wps[3]["actionParams"]["roiLat"], places=5)

    def test_2_mission_rejects_forbidden_and_invalid(self):
        res, code = run("mavlink_mission.py", ["upload"], {"waypoints": [{**off(0, 0), "altitude": 500, "action": "flythrough"}]})
        self.assertFalse(res.get("success"))
        self.assertNotEqual(code, 0)

    def test_3_fence_round_trip(self):
        poly = [off(-100, -100), off(-100, 100), off(100, 100), off(100, -100)]
        res, _ = run("mavlink_fence.py", ["upload"], {"points": poly, "action": "rtl", "maxAltitude": 100, "enable": True})
        if is_px4():
            # FENCE_POINT and FENCE_* parameters are ArduPilot's; refused up front.
            self.assertFalse(res.get("success"), res)
            self.assertIn("not supported on PX4", res.get("error", ""))
            return
        self.assertTrue(res.get("success"), res)
        down, _ = run("mavlink_fence.py", ["download"])
        self.assertTrue(down.get("success"), down)
        self.assertEqual(down["count"], 4, down)
        self.assertAlmostEqual(down["maxAltitude"], 100, places=0)
        self.assertTrue(down["enabled"])

    def test_4_rally_round_trip(self):
        pts = [{**off(30, 30), "altitude": 20}, {**off(-30, 30), "altitude": 25}]
        res, _ = run("mavlink_rally.py", ["upload"], {"points": pts})
        if is_px4():
            self.assertFalse(res.get("success"), res)
            self.assertIn("not supported on PX4", res.get("error", ""))
            return
        self.assertTrue(res.get("success"), res)
        down, _ = run("mavlink_rally.py", ["download"])
        self.assertTrue(down.get("success"), down)
        self.assertEqual(len(down["points"]), 2)

    def test_5_mode_changes_confirmed_by_heartbeat(self):
        for action in ("loiter_mode", "land", "hold"):
            args = ["action", "--action", "set_mode", "--mode", "LOITER"] if action == "loiter_mode" else ["action", "--action", action]
            res, _ = run("mavlink_vehicle_control.py", args)
            self.assertTrue(res.get("success"), (action, res))
            if action == "hold":
                # BRAKE on ArduCopter; PX4 has none and holds in LOITER (Hold).
                self.assertEqual(res.get("mode"), "LOITER" if is_px4() else "BRAKE", res)


# ---------------------------------------------------------------------------
# Simulated flight (opt-in twice: MOUSE_SITL_CONNECTION and MOUSE_SITL_FLY=1).
# These arm and fly the SIMULATED vehicle. A second link (MOUSE_SITL_MONITOR,
# default SITL's serial1 on tcp:127.0.0.1:5762) watches telemetry while the
# bridge under test holds the main link.
# ---------------------------------------------------------------------------
FLY = os.environ.get("MOUSE_SITL_FLY", "").strip() == "1"
MONITOR = os.environ.get("MOUSE_SITL_MONITOR", "tcp:127.0.0.1:5762").strip()


class Monitor:
    def __init__(self, conn):
        from pymavlink import mavutil
        self.mavutil = mavutil
        # SITL opens its other serial ports only after a client has connected to
        # SERIAL0 (CONN). Touch CONN once if the monitor port is not up yet.
        try:
            self.mav = mavutil.mavlink_connection(conn, autoreconnect=False)
        except OSError:
            first = mavutil.mavlink_connection(CONN, autoreconnect=False)
            first.wait_heartbeat(timeout=30)
            first.close()
            time.sleep(1)
            self.mav = mavutil.mavlink_connection(conn, autoreconnect=True)
        if self.mav.wait_heartbeat(timeout=30) is None:
            raise AssertionError(f"no heartbeat on monitor link {conn}")
        for msg_id in (33, 74, 0):  # GLOBAL_POSITION_INT, VFR_HUD, HEARTBEAT
            self.mav.mav.command_long_send(
                self.mav.target_system, self.mav.target_component,
                mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0, msg_id, 100_000, 0, 0, 0, 0, 0)
        self.rel_alt = None
        self.groundspeed = None
        self.armed = None
        self.mode = None
        self.lat = self.lng = None

    def dist_to(self, p):
        import math
        dn = (p["lat"] - self.lat) * 111_320.0
        de = (p["lng"] - self.lng) * 111_320.0 * math.cos(math.radians(self.lat))
        return math.hypot(dn, de)

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            m = self.mav.recv_match(blocking=True, timeout=0.2)
            if m is None:
                continue
            t = m.get_type()
            if t == "GLOBAL_POSITION_INT":
                self.rel_alt = m.relative_alt / 1000.0
                self.lat, self.lng = m.lat / 1e7, m.lon / 1e7
            elif t == "VFR_HUD":
                self.groundspeed = m.groundspeed
            elif t == "HEARTBEAT" and m.get_srcSystem() == self.mav.target_system and m.autopilot != self.mavutil.mavlink.MAV_AUTOPILOT_INVALID:
                self.armed = bool(m.base_mode & self.mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                self.mode = self.mav.flightmode

    def wait_for(self, pred, timeout, what):
        end = time.time() + timeout * TIME_SCALE
        while time.time() < end:
            self.pump(0.5)
            if pred():
                return
        raise AssertionError(f"timed out waiting for {what}: alt={self.rel_alt} gs={self.groundspeed} armed={self.armed} mode={self.mode}")

    def close(self):
        self.mav.close()


def action(name, **kw):
    args = ["action", "--action", name]
    for k, v in kw.items():
        args += [f"--{k}", str(v)]
    return run("mavlink_vehicle_control.py", args)


@unittest.skipUnless(CONN and FLY, "set MOUSE_SITL_CONNECTION and MOUSE_SITL_FLY=1 to fly the simulated vehicle")
class SitlFlightTests(unittest.TestCase):
    """Order matters: each test leaves the simulated vehicle landed and disarmed."""

    @classmethod
    def setUpClass(cls):
        cls.mon = Monitor(MONITOR)

    @classmethod
    def tearDownClass(cls):
        cls.mon.close()

    def take_off(self, alt=15):
        res, _ = action("set_mode", mode="GUIDED")
        self.assertTrue(res.get("success"), res)
        # Pre-arm checks pass once the EKF and GPS settle; keep trying for a while.
        deadline = time.time() + 120 * TIME_SCALE
        while True:
            res, _ = action("arm")
            if res.get("success"):
                break
            if time.time() > deadline:
                self.fail(f"vehicle never accepted arm: {res}")
            time.sleep(3)
        res, _ = action("takeoff", altitude=alt)
        self.assertTrue(res.get("success"), res)
        self.mon.wait_for(lambda: (self.mon.rel_alt or 0) > alt - 2, 60, f"climb to {alt} m")

    def land_and_wait_disarmed(self):
        res, _ = action("land")
        self.assertTrue(res.get("success"), res)
        self.mon.wait_for(lambda: self.mon.armed is False, 120, "landing and auto-disarm")

    def test_a_abort_lands_in_flight(self):
        """RI-S6: abort is now set_mode MOUSE_ABORT_MODE (LAND). It must be
        accepted in the air and the vehicle must descend and disarm."""
        self.take_off(15)
        start_alt = self.mon.rel_alt
        res, _ = action("set_mode", mode="LAND")  # what resolveUnifiedCommand sends for abort
        self.assertTrue(res.get("success"), res)
        self.mon.wait_for(lambda: (self.mon.rel_alt or 99) < start_alt - 3, 30, "descent after abort")
        self.mon.wait_for(lambda: self.mon.armed is False, 120, "touchdown and auto-disarm")

    def test_b_disarm_in_flight_is_reported_refused(self):
        """The old abort mapping. ArduCopter refuses a plain disarm in the air;
        the bridge must report that as a failure, not a success."""
        self.take_off(10)
        res, code = action("disarm")
        self.assertFalse(res.get("success"), res)
        self.assertNotEqual(code, 0)
        self.mon.pump(2)
        self.assertTrue(self.mon.armed, "vehicle must still be armed and flying")
        self.land_and_wait_disarmed()

    def go_to(self, target, alt_rel=15):
        """Send the vehicle towards target as a go-to would: a position target
        in GUIDED on ArduPilot; DO_REPOSITION in Hold on PX4 (PX4 only takes
        position targets in Offboard, and reads the altitude as AMSL, so NaN
        keeps the current one)."""
        mav, ml = self.mon.mav, self.mon.mavutil.mavlink
        if is_px4():
            mav.mav.command_int_send(mav.target_system, 1, ml.MAV_FRAME_GLOBAL_INT, ml.MAV_CMD_DO_REPOSITION, 0, 0,
                                     -1, 1, 0, float("nan"), int(target["lat"] * 1e7), int(target["lng"] * 1e7), float("nan"))
        else:
            mav.mav.set_position_target_global_int_send(
                0, mav.target_system, mav.target_component, ml.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, 0b0000111111111000,
                int(target["lat"] * 1e7), int(target["lng"] * 1e7), alt_rel, 0, 0, 0, 0, 0, 0, 0, 0)

    def test_c_geofence_hold_brakes_in_flight(self):
        """Geofence 'hover' dispatches hold -> BRAKE (PX4: LOITER/Hold); the
        vehicle must stop. On PX4 a go-to already flies in Hold, so this also
        checks that asking for Hold again really stops it short of the target."""
        self.take_off(15)
        # Get it moving, then hold.
        target = off(80, 0)
        self.go_to(target)
        self.mon.wait_for(lambda: (self.mon.groundspeed or 0) > 3, 30, "vehicle moving")
        res, _ = action("hold")
        self.assertTrue(res.get("success"), res)
        self.assertEqual(res.get("mode"), "LOITER" if is_px4() else "BRAKE", res)
        self.mon.wait_for(lambda: (self.mon.groundspeed or 99) < 0.5, 20, "vehicle stopped")
        self.mon.pump(3)
        self.assertLess(self.mon.groundspeed or 0, 0.5, "vehicle must stay stopped, not resume the go-to")
        self.assertGreater(self.mon.dist_to(target), 20, "stopped well short of the go-to target")
        self.land_and_wait_disarmed()

    def test_d_manual_session_moves_then_stops_sending(self):
        """RI-S5: the manual-control session drives the vehicle while setpoints
        are fresh, and sends nothing once they expire."""
        self.take_off(15)
        # Sticks move the vehicle in LOITER on ArduPilot; PX4's Hold ignores
        # them, its stick-driven position mode is POSCTL.
        manual_mode = "POSCTL" if is_px4() else "LOITER"
        if not is_px4():
            res, _ = action("set_mode", mode=manual_mode)
            self.assertTrue(res.get("success"), res)
        proc = subprocess.Popen(
            [sys.executable, os.path.join(SCRIPTS, "mavlink_vehicle_control.py"), "manual-session",
             "--connection", CONN, "--idle-exit-ms", "4000"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            self.assertIn('"ready": true', proc.stdout.readline())
            if is_px4():
                # PX4 refuses POSCTL until manual-control input is arriving
                # (checked in v1.18 SITL: refused before the session, accepted
                # with it running). The session holds CONN, so the switch goes
                # over the monitor link while centred sticks flow.
                px4_mode = self.mon.mav.mode_mapping()["POSCTL"]
                end = time.time() + 30 * TIME_SCALE
                while time.time() < end and self.mon.mode != "POSCTL":
                    proc.stdin.write(json.dumps({"x": 0, "y": 0, "z": 500, "r": 0, "ttl_ms": 500}) + "\n")
                    proc.stdin.flush()
                    if int(time.time()) % 5 == 0:
                        self.mon.mav.set_mode(*px4_mode)
                    self.mon.pump(0.25)
                self.assertEqual(self.mon.mode, "POSCTL", "PX4 entered POSCTL with sticks flowing")
            end = time.time() + 6 * TIME_SCALE
            while time.time() < end:
                # Pitch forward (MANUAL_CONTROL x), mid throttle (hold altitude in LOITER).
                proc.stdin.write(json.dumps({"x": 600, "y": 0, "z": 500, "r": 0, "ttl_ms": 500}) + "\n")
                proc.stdin.flush()
                self.mon.pump(0.25)
                if (self.mon.groundspeed or 0) > 3:
                    break
            self.assertGreater(self.mon.groundspeed or 0, 3, "manual setpoints should move the vehicle")
            proc.stdin.write(json.dumps({"stop": True}) + "\n")
            proc.stdin.flush()
            proc.wait(timeout=10)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            proc.stdin.close()
            proc.stdout.close()
        if is_px4():
            # Nothing is sent once setpoints expire, so PX4 loses manual
            # control and runs its own failsafe (it leaves POSCTL). That is
            # the designed fallback; it would stay in POSCTL if the bridge
            # kept sending.
            self.mon.wait_for(lambda: self.mon.mode not in (None, "POSCTL"), 30, "PX4 manual-control-loss failsafe")
            print(f"\n[PX4] after the manual session ended the vehicle switched to {self.mon.mode}", flush=True)
            self.land_and_wait_disarmed()
            return
        # Override expired: LOITER brakes to a stop on its own.
        self.mon.wait_for(lambda: (self.mon.groundspeed or 99) < 1, 30, "vehicle stopped after session")
        self.land_and_wait_disarmed()

    def test_e_mission_start_from_ground_then_stop_lands(self):
        """COV7-MSTART / COV7-MSTOP: mission execute arms on the ground and
        sends mission_start (AUTO + MAV_CMD_MISSION_START). The vehicle must
        take off and fly the mission without any throttle input. Mission stop
        is set_mode LAND: it must descend and disarm."""
        wps = [
            {**off(0, 0), "altitude": 15, "action": "takeoff"},
            {**off(60, 0), "altitude": 15, "action": "flythrough"},
            {**off(60, 60), "altitude": 15, "action": "flythrough"},
        ]
        res, _ = run("mavlink_mission.py", ["upload"], {"waypoints": wps})
        self.assertTrue(res.get("success"), res)
        res, _ = action("set_mode", mode="LOITER")
        self.assertTrue(res.get("success"), res)
        deadline = time.time() + 120
        while True:
            res, _ = action("arm")
            if res.get("success"):
                break
            if time.time() > deadline:
                self.fail(f"vehicle never accepted arm: {res}")
            time.sleep(3)
        res, code = action("mission_start")
        self.assertTrue(res.get("success"), res)
        self.assertEqual(code, 0)
        self.assertEqual(res.get("mode"), "AUTO", res)
        self.mon.wait_for(lambda: (self.mon.rel_alt or 0) > 10, 60, "mission takeoff from the ground")
        self.mon.wait_for(lambda: (self.mon.groundspeed or 0) > 2, 60, "flying to the first waypoint")
        self.assertEqual(self.mon.mode, "AUTO")
        start_alt = self.mon.rel_alt
        res, _ = action("set_mode", mode="LAND")  # what mission stop sends
        self.assertTrue(res.get("success"), res)
        self.mon.wait_for(lambda: (self.mon.rel_alt or 99) < start_alt - 3, 30, "descent after mission stop")
        self.mon.wait_for(lambda: self.mon.armed is False, 120, "touchdown and auto-disarm")

if __name__ == "__main__":
    unittest.main()
