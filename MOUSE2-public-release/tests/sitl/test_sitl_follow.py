"""AI follow (scripts/companion/follow) against ArduCopter SITL with a simulated target.

Opt-in, flies the SIMULATED vehicle: skipped unless MOUSE_SITL_FLY=1 and
MOUSE_SITL_FOLLOW_CONNECTION (the link the follow program uses, e.g.
tcp:127.0.0.1:5762) and MOUSE_SITL_MONITOR (a second link used here to arm,
take off, watch, and play the pilot, e.g. tcp:127.0.0.1:5760) are set.
Never point these at a real aircraft.

The target is synthetic: `--camera synthetic --detector sim` projects a
walking person through the camera model into bounding boxes using the live
SITL attitude, so projection, tracking, geolocation, estimation and GUIDED
control all run as in flight; only the pixels are not real.

Scenarios (in this order, one SITL session):
  1. follow a person walking east at 2 m/s: distance to the target vs the
     fixed-camera standoff, geolocation error, then operator stop -> holds
  2. pilot mode change (BRAKE) while following -> follow stops commanding
  3. leash 60 m: the target walks away north; the vehicle stops at the leash
     and loses it, then HOVERS (owner decision 2026-12-07: no RTL) - position
     hold measured. While it hovers a differently dressed person appears near
     where the target was lost and a look-alike appears far from it; neither
     is taken. The target turns round and walks back into view: following
     resumes on it.
"""
import json
import math
import os
import subprocess
import sys
import threading
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
FOLLOW = os.path.join(ROOT, "scripts", "companion", "follow")
FOLLOW_CONN = os.environ.get("MOUSE_SITL_FOLLOW_CONNECTION", "").strip()
MONITOR = os.environ.get("MOUSE_SITL_MONITOR", "").strip()
FLY = os.environ.get("MOUSE_SITL_FLY") == "1"
CAM_PITCH = -35.0
HEIGHT = 15.0
STANDOFF_EXPECTED = HEIGHT / math.tan(math.radians(-CAM_PITCH))  # 21.4 m, fixed camera geometry
R = 6378137.0


def dist(a_lat, a_lon, b_lat, b_lon):
    dn = math.radians(b_lat - a_lat) * R
    de = math.radians(b_lon - a_lon) * R * math.cos(math.radians(a_lat))
    return math.hypot(dn, de)


class Monitor:
    """The 'pilot' and observer link."""

    def __init__(self, conn):
        from pymavlink import mavutil

        self.mavutil = mavutil
        self.m = mavutil.mavlink_connection(conn, source_system=250)
        self.m.wait_heartbeat(timeout=60)
        self.m.mav.request_data_stream_send(self.m.target_system, self.m.target_component,
                                            mavutil.mavlink.MAV_DATA_STREAM_ALL, 10, 1)
        self.state = {}
        self.max_from_home = 0.0
        self.home = None
        self._stop = False
        self.lock = threading.Lock()
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while not self._stop:
            try:
                msg = self.m.recv_match(blocking=True, timeout=0.5)
            except OSError:
                time.sleep(0.5)
                continue
            if msg is None:
                continue
            t = msg.get_type()
            with self.lock:
                if t == "HEARTBEAT" and msg.get_srcComponent() == 1 and msg.autopilot == 3:
                    self.state["mode"] = self.mavutil.mode_mapping_acm.get(msg.custom_mode, msg.custom_mode)
                    self.state["armed"] = bool(msg.base_mode & 128)
                elif t == "GLOBAL_POSITION_INT":
                    self.state.update(lat=msg.lat / 1e7, lon=msg.lon / 1e7, alt=msg.relative_alt / 1000.0)
                    if self.home:
                        self.max_from_home = max(self.max_from_home, dist(*self.home, msg.lat / 1e7, msg.lon / 1e7))
                elif t == "HOME_POSITION":
                    self.home = (msg.latitude / 1e7, msg.longitude / 1e7)

    def get(self, k, default=None):
        with self.lock:
            return self.state.get(k, default)

    def set_mode(self, name):
        self.m.set_mode(self.m.mode_mapping()[name])

    def wait(self, cond, timeout, what):
        end = time.time() + timeout
        while time.time() < end:
            if cond():
                return True
            time.sleep(0.2)
        raise AssertionError(f"timed out waiting for {what}; state={self.state}")

    def face_north(self):
        """The fixed camera must see the target (placed north of the vehicle) to acquire it."""
        self.set_mode("GUIDED")
        time.sleep(1)
        # MAV_CMD_CONDITION_YAW: 0 deg absolute, 45 deg/s
        self.m.mav.command_long_send(self.m.target_system, 1, 115, 0, 0, 45, 0, 0, 0, 0, 0)
        time.sleep(6)

    def takeoff(self, alt):
        if self.get("armed") and self.get("alt", 0) > alt - 2:
            self.face_north()
            return
        self.wait(lambda: self.get("mode") is not None, 30, "heartbeat")
        end = time.time() + 240
        while time.time() < end:
            self.set_mode("GUIDED")
            self.m.mav.command_long_send(self.m.target_system, 1, 400, 0, 1, 0, 0, 0, 0, 0, 0)
            time.sleep(2)
            if self.get("armed"):
                break
        self.wait(lambda: self.get("armed"), 5, "arming")
        self.m.mav.command_long_send(self.m.target_system, 1, 22, 0, 0, 0, 0, 0, 0, 0, alt)
        self.wait(lambda: self.get("alt", 0) > alt - 1.0, 120, "takeoff")
        self.m.mav.command_long_send(self.m.target_system, 1, 512, 0, 242, 0, 0, 0, 0, 0, 0)
        self.wait(lambda: self.home is not None, 10, "home")
        self.face_north()

    def goto_home(self, alt):
        """Fly back over home in GUIDED (the leash scenario starts there)."""
        self.set_mode("GUIDED")
        time.sleep(1)
        lat, lon = self.home
        # position-only type mask, relative-alt frame
        self.m.mav.set_position_target_global_int_send(0, self.m.target_system, 1, 6, 0b110111111000,
                                                       int(lat * 1e7), int(lon * 1e7), alt, 0, 0, 0, 0, 0, 0, 0, 0)
        self.wait(lambda: self.get("lat") is not None and dist(lat, lon, self.get("lat"), self.get("lon")) < 3.0,
                  120, "return over home")
        self.face_north()

    def close(self):
        self._stop = True


class FollowProc:
    def __init__(self, sim_target, *extra):
        cmd = [sys.executable, FOLLOW, "run", "--connection", FOLLOW_CONN, "--mode", "ground",
               "--camera", "synthetic", "--fps", "10", "--detector", "sim", "--sim-target", json.dumps(sim_target),
               "--gimbal", "none", "--camera-pitch", str(CAM_PITCH), "--hfov", "80", "--vfov", "50",
               "--follow-height", str(HEIGHT), "--status-hz", "5", "--target-class", "person",
               # SITL's simulated battery drains over the three scenarios; the
               # low-battery stop is unit-tested, not exercised here.
               "--low-battery-pct", "5", *extra]
        self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True, bufsize=1)
        self.status = []
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            obj["_t"] = time.time()
            with self.lock:
                self.status.append(obj)

    def last(self):
        with self.lock:
            return self.status[-1] if self.status else {}

    def states(self):
        with self.lock:
            return [s.get("state") for s in self.status if s.get("type") == "status"]

    def send(self, obj):
        self.p.stdin.write(json.dumps(obj) + "\n")
        self.p.stdin.flush()

    def wait_state(self, states, timeout):
        """Until any status so far had one of `states` (a short state is not missed between polls)."""
        end = time.time() + timeout
        while time.time() < end:
            with self.lock:
                hit = [x for x in self.status if x.get("state") in states]
            if hit:
                return hit[-1]
            if self.p.poll() is not None:
                time.sleep(0.5)
                break
            time.sleep(0.2)
        raise AssertionError(f"state {states} not reached; last={self.last()}; "
                             f"stderr={self.p.stderr.read() if self.p.poll() is not None else ''}")

    def close(self):
        if self.p.poll() is None:
            self.p.terminate()
            try:
                self.p.wait(10)
            except subprocess.TimeoutExpired:
                self.p.kill()


@unittest.skipUnless(FLY and FOLLOW_CONN and MONITOR, "set MOUSE_SITL_FLY=1, MOUSE_SITL_FOLLOW_CONNECTION and MOUSE_SITL_MONITOR")
class SitlFollowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mon = Monitor(MONITOR)
        cls.results = {}

    @classmethod
    def tearDownClass(cls):
        print("\nSITL follow results:", json.dumps(cls.results, indent=1), file=sys.stderr)
        cls.mon.close()

    def test_1_follows_walking_person_then_operator_stop(self):
        self.mon.takeoff(HEIGHT)
        f = FollowProc({"start_n": 25, "start_e": 0, "heading_deg": 90, "speed_mps": 2.0, "start_after_s": 5,
                        "pixel_noise": 3.0})
        try:
            f.wait_state(("following",), 60)
            time.sleep(70)
            tail = [s for s in f.status if s.get("type") == "status" and s.get("state") == "following"
                    and s["_t"] > time.time() - 30 and "simTruth" in s and "vehicle" in s and "target" in s]
            self.assertGreater(len(tail), 50)
            d = [dist(s["vehicle"]["lat"], s["vehicle"]["lon"], s["simTruth"]["lat"], s["simTruth"]["lon"]) for s in tail]
            geo = [dist(s["target"]["lat"], s["target"]["lon"], s["simTruth"]["lat"], s["simTruth"]["lon"]) for s in tail]
            mean = sum(d) / len(d)
            res = {"expected_standoff_m": round(STANDOFF_EXPECTED, 1), "mean_distance_m": round(mean, 2),
                   "min_distance_m": round(min(d), 2), "max_distance_m": round(max(d), 2),
                   "mean_geolocation_error_m": round(sum(geo) / len(geo), 2), "max_geolocation_error_m": round(max(geo), 2),
                   "samples": len(d)}
            self.results["follow"] = res
            self.assertLess(abs(mean - STANDOFF_EXPECTED), 4.0, res)
            self.assertLess(max(abs(x - STANDOFF_EXPECTED) for x in d), 8.0, res)
            self.assertLess(res["mean_geolocation_error_m"], 3.0, res)
            self.assertEqual(self.mon.get("mode"), "GUIDED")
            f.send({"cmd": "stop"})
            st = f.wait_state(("stopped",), 20)
            self.assertEqual(st.get("reason"), "operator")
            f.p.wait(20)
            self.assertEqual(self.mon.get("mode"), "GUIDED")  # holding, not flying off
        finally:
            f.close()

    def test_2_pilot_mode_change_stops_following(self):
        self.mon.takeoff(HEIGHT)
        f = FollowProc({"start_n": 25, "start_e": 0, "heading_deg": 180, "speed_mps": 1.0, "start_after_s": 5})
        try:
            f.wait_state(("following",), 60)
            time.sleep(10)
            t0 = time.time()
            self.mon.set_mode("BRAKE")
            st = f.wait_state(("stopped",), 15)
            self.assertEqual(st.get("reason"), "pilot_override", st)
            latency = round(time.time() - t0, 2)
            f.p.wait(20)
            time.sleep(5)
            self.assertEqual(self.mon.get("mode"), "BRAKE")  # nobody took control back
            self.results["pilot_override"] = {"detected_within_s": latency}
        finally:
            f.close()

    def test_3_leash_lost_hover_then_same_target_returns(self):
        self.mon.takeoff(HEIGHT)
        home = self.mon.home
        self.mon.goto_home(HEIGHT)
        self.mon.max_from_home = 0.0
        red, blue = [1, 0, 0, 0], [0, 0, 1, 0]
        f = FollowProc({"start_n": 25, "start_e": 0, "heading_deg": 0, "speed_mps": 3.0, "start_after_s": 5,
                        "appearance": red, "legs": [[60, 180, 3.0]],
                        "others": [
                            # near where the target is lost, different clothes
                            {"start_n": 115, "start_e": 6, "speed_mps": 0, "appearance": blue,
                             "appear_after_s": 55, "vanish_after_s": 80},
                            # same clothes, far from where it was lost
                            {"start_n": 78, "start_e": -14, "speed_mps": 0, "appearance": red,
                             "appear_after_s": 55, "vanish_after_s": 80}]},
                       "--leash-distance", "60", "--operator-lat", str(home[0]), "--operator-lon", str(home[1]),
                       "--lost-hold-s", "4")
        try:
            f.wait_state(("following",), 60)
            t_lim = f.wait_state(("leash_limit",), 120)["_t"]
            # the target lost beyond the leash (not a brief loss while turning to it at the start)
            end = time.time() + 180
            lost = None
            while lost is None and time.time() < end and f.p.poll() is None:
                with f.lock:
                    lost = next((x for x in f.status if x.get("state") == "target_lost" and x["_t"] > t_lim), None)
                time.sleep(0.2)
            self.assertIsNotNone(lost, f"target not lost beyond the leash; last={f.last()}")
            t_lost = lost["_t"]
            # hovering; record where the vehicle is from the monitor link
            track = []
            end = time.time() + 120
            resumed = None
            while time.time() < end:
                track.append((time.time(), self.mon.get("lat"), self.mon.get("lon"), self.mon.get("alt"),
                              self.mon.get("mode")))
                with f.lock:
                    after = [x for x in f.status if x.get("_t", 0) > t_lost and x.get("state") in ("following", "leash_limit")]
                if after:
                    resumed = after[0]
                    break
                if f.p.poll() is not None:
                    break
                time.sleep(0.2)
            self.assertIsNotNone(resumed, f"following did not resume; last={f.last()}")
            hover = [x for x in track if x[0] > t_lost + 3.0 and x[1] is not None]  # after settling
            lat0, lon0 = hover[0][1], hover[0][2]
            drift = [dist(lat0, lon0, x[1], x[2]) for x in hover]
            alts = [x[3] for x in hover]
            with f.lock:
                during = [x for x in f.status if t_lost < x.get("_t", 0) < resumed["_t"] and x.get("type") == "status"]
            hover_states = sorted({x.get("state") for x in during})
            imp_window = [x for x in during if x.get("simTruth")]
            ident = resumed.get("identity") or {}
            states = f.states()
            truth = resumed.get("simTruth", {})
            veh = resumed.get("vehicle", {})
            self.results["lost_hover"] = {
                "leash_m": 60, "max_distance_from_home_m": round(self.mon.max_from_home, 2),
                "hover_s": round(resumed["_t"] - t_lost, 1),
                "hover_max_drift_m": round(max(drift), 2), "hover_alt_min_m": round(min(alts), 2),
                "hover_alt_max_m": round(max(alts), 2), "hover_modes": sorted({x[4] for x in hover}),
                "states_while_lost": hover_states, "identity_at_resume": ident,
                "resumed_target_to_truth_m": round(dist(resumed["target"]["lat"], resumed["target"]["lon"],
                                                        truth["lat"], truth["lon"]), 2) if truth else None,
                "resumed_vehicle_to_target_m": round(dist(veh["lat"], veh["lon"], truth["lat"], truth["lon"]), 2)
                if truth and veh else None,
                "state_sequence": [s for i, s in enumerate(states) if i == 0 or s != states[i - 1]],
                "status_samples_while_lost": len(imp_window)}
            res = self.results["lost_hover"]
            self.assertNotIn("returning", states, res)
            self.assertEqual(res["hover_modes"], ["GUIDED"], res)
            self.assertTrue(set(hover_states) <= {"target_lost", "searching"}, res)
            self.assertLess(res["hover_max_drift_m"], 2.0, res)
            self.assertLess(res["hover_alt_max_m"] - res["hover_alt_min_m"], 2.0, res)
            self.assertLessEqual(self.mon.max_from_home, 60.0 + 2.0, res)
            # resumed only after the impostors were gone, on the real target
            by = ident.get("rejectedBy") or {}
            self.assertGreaterEqual(by.get("appearance", 0), 1, res)  # the differently dressed person near
            self.assertGreaterEqual(by.get("position", 0), 1, res)  # the look-alike far away
            self.assertLess(res["resumed_target_to_truth_m"], 8.0, res)
            # keeps following it after the resume
            time.sleep(15)
            self.assertIn(f.last().get("state"), ("following", "leash_limit", "target_lost", "searching"), f.last())
            self.assertEqual(self.mon.get("mode"), "GUIDED")
            f.send({"cmd": "stop"})
            f.wait_state(("stopped",), 20)
        finally:
            f.close()

if __name__ == "__main__":
    unittest.main()
