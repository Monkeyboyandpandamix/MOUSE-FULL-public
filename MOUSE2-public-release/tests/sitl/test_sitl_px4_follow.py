"""AI follow on PX4 SITL (SIH quad, offboard) with a simulated target.

Opt-in, flies the SIMULATED vehicle: skipped unless MOUSE_SITL_PX4_FOLLOW=1,
MOUSE_SITL_FOLLOW_CONNECTION (the follow program's link) and
MOUSE_SITL_MONITOR (arm / take off / observe / play the pilot) are set, plus
MOUSE_SITL_PX4_PARAM_CMD (a PX4 shell prefix that sets a parameter, e.g.
".../bin/px4-param --instance 7 set"). Never point these at a real aircraft.

The target is the same synthetic one as tests/sitl/test_sitl_follow.py
(--camera synthetic --detector sim), so projection, tracking, geolocation,
estimation and offboard control run as in flight; only the pixels are not real.

Scenarios (in order, one PX4 session):
  0. COM_OBL_RC_ACT = 0 (PX4 default, Position mode on offboard loss): refused
     at setup; then COM_OBL_RC_ACT = 5 (Hold) for the rest
  1. follow a person walking at 2 m/s: distance vs the fixed-camera standoff,
     speed cap, then operator stop -> Hold
  2. pilot switches to Hold while following -> pilot_override, nobody takes control back
  3. follow program killed (SIGKILL) while following -> PX4 offboard-loss
     failsafe puts the vehicle in Hold; distance flown after the kill
  4. leash 60 m: target walks away; leash limit, lost, search, Return
  5. the same with the default lost action: hover in Offboard until the operator stops it (FOLLOW-2)
"""
import json
import math
import os
import signal
import subprocess
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_sitl_follow import CAM_PITCH, HEIGHT, STANDOFF_EXPECTED, FollowProc, dist  # noqa: E402

ENABLED = os.environ.get("MOUSE_SITL_PX4_FOLLOW") == "1"
FOLLOW_CONN = os.environ.get("MOUSE_SITL_FOLLOW_CONNECTION", "").strip()
MONITOR = os.environ.get("MOUSE_SITL_MONITOR", "").strip()
PARAM_CMD = os.environ.get("MOUSE_SITL_PX4_PARAM_CMD", "")
HOLD = (4, 3)
OFFBOARD = (6, 0)
RTL = (4, 5)


def set_param(name, value):
    subprocess.run(PARAM_CMD.split() + [name, str(value)], capture_output=True, timeout=30)


class Px4Monitor:
    def __init__(self, conn):
        from pymavlink import mavutil

        self.m = mavutil.mavlink_connection(conn, source_system=250)
        self.m.wait_heartbeat(timeout=60)
        for mid, us in ((33, 100000), (242, 1000000), (30, 100000)):
            self.m.mav.command_long_send(self.m.target_system, 1, 511, 0, mid, us, 0, 0, 0, 0, 0)
        self.s = {}
        self.home = None
        self.track = []
        self.lock = threading.Lock()
        self.running = True
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        last_hb = 0.0
        while self.running:
            # Act as the ground station (MAV_TYPE_GCS heartbeat): once a follow program (a GCS-type
            # heartbeat) has come and gone, PX4 flags "GCS connection lost" and refuses to arm.
            if time.time() - last_hb > 1.0:
                self.m.mav.heartbeat_send(6, 8, 0, 0, 4)
                last_hb = time.time()
            msg = self.m.recv_match(blocking=True, timeout=0.5)
            if msg is None:
                continue
            t = msg.get_type()
            with self.lock:
                if t == "HEARTBEAT" and msg.get_srcComponent() == 1 and msg.autopilot == 12:
                    cm = msg.custom_mode
                    self.s["mode"] = ((cm >> 16) & 0xFF, (cm >> 24) & 0xFF)
                    self.s["armed"] = bool(msg.base_mode & 128)
                elif t == "GLOBAL_POSITION_INT":
                    self.s.update(lat=msg.lat / 1e7, lon=msg.lon / 1e7, alt=msg.relative_alt / 1000.0,
                                  amsl=msg.alt / 1000.0, speed=math.hypot(msg.vx, msg.vy) / 100.0)
                    self.track.append((time.time(), msg.lat / 1e7, msg.lon / 1e7, math.hypot(msg.vx, msg.vy) / 100.0))
                elif t == "ATTITUDE":
                    self.s["yaw"] = msg.yaw
                elif t == "HOME_POSITION":
                    self.home = (msg.latitude / 1e7, msg.longitude / 1e7, msg.altitude / 1000.0)

    def get(self, k):
        with self.lock:
            return self.s.get(k)

    def wait(self, cond, timeout, what):
        end = time.time() + timeout
        while time.time() < end:
            if cond():
                return True
            time.sleep(0.2)
        raise AssertionError(f"timed out waiting for {what}; state={self.s}")

    def cmd(self, command, *p):
        p = list(p) + [0.0] * (7 - len(p))
        self.m.mav.command_long_send(self.m.target_system, 1, command, 0, *p)

    def set_mode(self, main, sub=0):
        self.cmd(176, 1, main, sub)

    def takeoff(self, alt):
        if self.get("armed") and (self.get("alt") or 0) > alt - 2:
            if self.get("mode") != HOLD:
                self.set_mode(*HOLD)
                self.wait(lambda: self.get("mode") == HOLD, 20, "Hold")
            return
        self.wait(lambda: self.get("amsl") is not None, 30, "position")
        home_amsl = self.get("amsl") - self.get("alt")
        end = time.time() + 120
        while not self.get("armed") and time.time() < end:
            self.cmd(400, 1)
            time.sleep(2)
        self.cmd(22, 0, 0, 0, float("nan"), float("nan"), float("nan"), home_amsl + alt)
        self.wait(lambda: (self.get("alt") or 0) > alt - 1.0, 120, "takeoff")
        self.wait(lambda: self.get("mode") == HOLD, 60, "Hold after takeoff")
        self.cmd(512, 242)
        self.wait(lambda: self.home is not None, 10, "home")

    def goto(self, lat, lon, alt_rel):
        """DO_REPOSITION (PX4 go-to in Hold)."""
        self.cmd(192, -1, 1, 0, float("nan"), lat, lon, self.home[2] + alt_rel)
        self.wait(lambda: dist(lat, lon, self.get("lat"), self.get("lon")) < 3.0, 120, "reposition")
        time.sleep(3)

    def target_ahead(self, d=25.0):
        """A target spec start point d metres ahead of the vehicle (the fixed camera looks forward)."""
        yaw = self.get("yaw") or 0.0
        return round(d * math.cos(yaw), 2), round(d * math.sin(yaw), 2), math.degrees(yaw)


def follow(sim, *extra):
    f = FollowProc(sim, "--max-speed", "6", *extra)
    # Drain stderr so a chatty program cannot block on a full pipe; keep the tail for failure messages.
    f.err = []
    threading.Thread(target=lambda: [f.err.append(x.rstrip()) for x in f.p.stderr], daemon=True).start()
    f.stderr_tail = lambda: f.err[-8:]
    return f


@unittest.skipUnless(ENABLED and FOLLOW_CONN and MONITOR and PARAM_CMD, "PX4 follow SITL not configured")
class Px4FollowSitl(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mon = Px4Monitor(MONITOR)
        cls.results = {}

    @classmethod
    def tearDownClass(cls):
        print("\nPX4 follow SITL results:", json.dumps(cls.results, indent=1), file=sys.stderr)
        try:
            cls.mon.set_mode(4, 6)  # land
            cls.mon.wait(lambda: not cls.mon.get("armed"), 120, "landed")
        except AssertionError:
            pass
        cls.mon.running = False

    def test_0_refused_without_a_holding_offboard_loss_action(self):
        set_param("COM_OBL_RC_ACT", 0)
        time.sleep(1)
        self.mon.takeoff(HEIGHT)
        f = follow({"start_n": 25, "start_e": 0, "heading_deg": 0, "speed_mps": 0})
        try:
            st = f.wait_state(("stopped",), 60)
            self.assertEqual(st.get("reason"), "setup_failed", st)
            self.assertIn("COM_OBL_RC_ACT", st.get("error", ""))
            self.results["refusal"] = st.get("error")
            self.assertEqual(self.mon.get("mode"), HOLD)
        finally:
            f.close()
        set_param("COM_OBL_RC_ACT", 5)
        time.sleep(1)

    def test_1_follows_walking_person_then_operator_stop(self):
        self.mon.takeoff(HEIGHT)
        n, e, hdg = self.mon.target_ahead()
        f = follow({"start_n": n, "start_e": e, "heading_deg": hdg + 90, "speed_mps": 2.0, "start_after_s": 5,
                    "pixel_noise": 3.0})
        try:
            f.wait_state(("following",), 90)
            self.mon.wait(lambda: self.mon.get("mode") == OFFBOARD, 20, "offboard")
            t_follow = time.time()
            time.sleep(70)
            tail = [s for s in f.status if s.get("type") == "status" and s.get("state") == "following"
                    and s["_t"] > time.time() - 30 and "simTruth" in s and "vehicle" in s]
            recent = [s for s in f.status if s.get("type") == "status" and s["_t"] > time.time() - 30]
            self.assertGreater(len(tail), 30, {
                "states_last_30s": sorted({s.get("state") for s in recent}), "returncode": f.p.poll(),
                "state_sequence": [x for i, x in enumerate(f.states()) if i == 0 or f.states()[i - 1] != x],
                "last_status": {k: f.last().get(k) for k in ("type", "state", "reason", "error")},
                "last": [{k: s.get(k) for k in ("state", "reason", "vehicle", "target", "simTruth", "tracks")} for s in recent[-3:]],
                "stderr": f.stderr_tail() if hasattr(f, "stderr_tail") else None})
            d = [dist(s["vehicle"]["lat"], s["vehicle"]["lon"], s["simTruth"]["lat"], s["simTruth"]["lon"]) for s in tail]
            geo = [dist(s["target"]["lat"], s["target"]["lon"], s["simTruth"]["lat"], s["simTruth"]["lon"]) for s in tail]
            speeds = [x[3] for x in self.mon.track if x[0] > t_follow]
            res = {"expected_standoff_m": round(STANDOFF_EXPECTED, 1), "mean_distance_m": round(sum(d) / len(d), 2),
                   "min_distance_m": round(min(d), 2), "max_distance_m": round(max(d), 2),
                   "mean_geolocation_error_m": round(sum(geo) / len(geo), 2), "max_ground_speed_mps": round(max(speeds), 2),
                   "samples": len(d)}
            self.results["follow"] = res
            self.assertLess(abs(res["mean_distance_m"] - STANDOFF_EXPECTED), 4.0, res)
            self.assertLess(res["max_ground_speed_mps"], 6.0 + 1.0, res)
            self.assertEqual(self.mon.get("mode"), OFFBOARD)
            f.send({"cmd": "stop"})
            st = f.wait_state(("stopped",), 20)
            self.assertEqual(st.get("reason"), "operator")
            f.p.wait(20)
            self.mon.wait(lambda: self.mon.get("mode") == HOLD, 10, "Hold after operator stop")
            lat, lon = self.mon.get("lat"), self.mon.get("lon")
            time.sleep(10)
            self.results["operator_stop"] = {"mode": "Hold", "moved_in_10s_m": round(dist(lat, lon, self.mon.get("lat"), self.mon.get("lon")), 2)}
            self.assertLess(self.results["operator_stop"]["moved_in_10s_m"], 3.0)
        finally:
            f.close()

    def test_2_pilot_mode_change_stops_following(self):
        self.mon.takeoff(HEIGHT)
        n, e, hdg = self.mon.target_ahead()
        f = follow({"start_n": n, "start_e": e, "heading_deg": hdg + 180, "speed_mps": 1.0, "start_after_s": 5})
        try:
            f.wait_state(("following",), 90)
            self.mon.wait(lambda: self.mon.get("mode") == OFFBOARD, 20, "offboard")
            time.sleep(10)
            t0 = time.time()
            self.mon.set_mode(*HOLD)
            st = f.wait_state(("stopped",), 15)
            self.assertEqual(st.get("reason"), "pilot_override", st)
            latency = round(time.time() - t0, 2)
            f.p.wait(20)
            time.sleep(5)
            self.assertEqual(self.mon.get("mode"), HOLD)
            self.results["pilot_override"] = {"detected_within_s": latency}
        finally:
            f.close()

    def test_3_follow_program_killed_px4_holds(self):
        self.mon.takeoff(HEIGHT)
        n, e, hdg = self.mon.target_ahead()
        f = follow({"start_n": n, "start_e": e, "heading_deg": hdg + 90, "speed_mps": 2.0, "start_after_s": 5})
        try:
            f.wait_state(("following",), 90)
            self.mon.wait(lambda: self.mon.get("mode") == OFFBOARD, 20, "offboard")
            time.sleep(15)
            sp = f.last().get("setpoint")
            lat0, lon0 = self.mon.get("lat"), self.mon.get("lon")
            t0 = time.time()
            f.p.send_signal(signal.SIGKILL)
            self.mon.wait(lambda: self.mon.get("mode") == HOLD, 30, "PX4 offboard-loss failsafe -> Hold")
            t_hold = round(time.time() - t0, 2)
            time.sleep(8)
            lat1, lon1 = self.mon.get("lat"), self.mon.get("lon")
            self.results["killed"] = {"hold_after_s": t_hold, "moved_after_kill_m": round(dist(lat0, lon0, lat1, lon1), 2),
                                      "final_distance_to_last_setpoint_m": round(dist(sp["lat"], sp["lon"], lat1, lon1), 2) if sp else None}
            self.assertLess(self.results["killed"]["moved_after_kill_m"], 6.0 * 2.5 + 5.0)
        finally:
            f.close()

    def test_4_leash_then_lost_target_hold_search_rtl(self):
        self.mon.takeoff(HEIGHT)
        home = self.mon.home
        self.mon.goto(home[0], home[1], HEIGHT)
        n, e, hdg = self.mon.target_ahead()
        track_from = time.time()
        f = follow({"start_n": n, "start_e": e, "heading_deg": hdg, "speed_mps": 3.0, "start_after_s": 5},
                   "--leash-distance", "60", "--operator-lat", str(home[0]), "--operator-lon", str(home[1]),
                   "--lost-hold-s", "4", "--search-s", "8", "--lost-action", "rtl")
        try:
            f.wait_state(("following",), 90)
            f.wait_state(("returning",), 240)
            states = f.states()
            for s in ("leash_limit", "target_lost", "searching"):
                self.assertIn(s, states)
            self.assertEqual(f.last().get("reason"), "target_lost_rtl")
            self.mon.wait(lambda: self.mon.get("mode") == RTL, 15, "Return")
            far = max(dist(home[0], home[1], la, lo) for (t, la, lo, _) in self.mon.track if t >= track_from)
            self.results["leash"] = {"leash_m": 60, "max_distance_from_home_m": round(far, 2),
                                     "state_sequence": [s for i, s in enumerate(states) if i == 0 or s != states[i - 1]]}
            self.assertLessEqual(far, 60.0 + 2.0, self.results["leash"])
        finally:
            f.close()

    def test_5_lost_target_default_hover_keeps_offboard(self):
        """FOLLOW-2 on PX4: the default lost action is to hover in place. On PX4
        that hover is an Offboard position setpoint re-sent every step, so the
        vehicle must stay in Offboard at the hold point (not drift, not fall
        back to the offboard-loss action) until the operator stops it."""
        self.mon.takeoff(HEIGHT)
        home = self.mon.home
        self.mon.goto(home[0], home[1], HEIGHT)
        n, e, hdg = self.mon.target_ahead()
        f = follow({"start_n": n, "start_e": e, "heading_deg": hdg, "speed_mps": 3.0, "start_after_s": 5},
                   "--leash-distance", "60", "--operator-lat", str(home[0]), "--operator-lon", str(home[1]),
                   "--lost-hold-s", "4", "--low-battery-action", "rtl")
        try:
            f.wait_state(("following",), 90)
            f.wait_state(("searching",), 240)
            self.assertEqual(f.last().get("reason"), "hovering", f.last())
            t0 = time.time()
            time.sleep(3)
            lat0, lon0, alt0 = self.mon.get("lat"), self.mon.get("lon"), self.mon.get("alt")
            pos = []
            modes = set()
            while time.time() - t0 < 30:
                pos.append((self.mon.get("lat"), self.mon.get("lon"), self.mon.get("alt")))
                modes.add(self.mon.get("mode"))
                time.sleep(0.5)
            drift = max(dist(lat0, lon0, la, lo) for la, lo, _ in pos)
            alt_change = max(abs(a - alt0) for _, _, a in pos)
            states = f.states()
            res = {"hover_s": 30, "max_drift_m": round(drift, 2), "max_alt_change_m": round(alt_change, 2),
                   "modes_seen": sorted(str(m) for m in modes),
                   "state_sequence": [s for i, s in enumerate(states) if i == 0 or s != states[i - 1]]}
            self.results["lost_hover"] = res
            self.assertEqual(modes, {OFFBOARD}, res)
            self.assertLess(drift, 3.0, res)
            self.assertLess(alt_change, 2.0, res)
            self.assertNotIn("returning", states, res)
            f.send({"cmd": "stop"})
            f.wait_state(("stopped",), 20)
            f.p.wait(20)
            self.mon.wait(lambda: self.mon.get("mode") == HOLD, 10, "Hold after operator stop")
        finally:
            f.close()


if __name__ == "__main__":
    unittest.main()
