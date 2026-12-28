"""Unit tests for the wind-envelope supervisor law (scripts/stabilization_supervisor.py).

Pure state machine, synthetic telemetry; no pymavlink or SITL needed. The SITL
trial is tests/sitl/test_sitl_stabilization.py.
"""
import importlib.util
import math
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "stabilization_supervisor.py"
spec = importlib.util.spec_from_file_location("stabilization_supervisor", SCRIPT)
sv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sv)

LAT0, LON0 = -35.363261, 149.165230


def north_m(m):
    return m / sv.EARTH_M_PER_DEG


def east_deg(m, lat=LAT0):
    return m / (sv.EARTH_M_PER_DEG * math.cos(math.radians(lat)))


def sample(t, lean_deg=10.0, east_m=0.0, ve=0.0, alt=40.0, mode="LOITER", armed=True, throttle=50.0, lat_m=0.0):
    """Vehicle leaning WEST (into a west wind) by lean_deg via roll, yaw 0.
    Roll left (negative) pushes west; drifting east = losing ground."""
    return sv.Sample(t=t, armed=armed, mode=mode, lat=LAT0 + north_m(lat_m), lon=LON0 + east_deg(east_m), alt=alt,
                     vn=0.0, ve=ve, roll=-math.radians(lean_deg), pitch=0.0, yaw=0.0, throttle=throttle)


def run(sup, samples):
    cmds = []
    for s in samples:
        cmds.extend((s.t, c) for c in sup.update(s))
    return cmds


class Geometry(unittest.TestCase):
    def test_thrust_direction(self):
        n, e = sv.thrust_dir_ne(0.0, math.radians(-10), 0.0)  # nose down, facing north
        self.assertAlmostEqual(n, 1.0, places=6)
        n, e = sv.thrust_dir_ne(math.radians(10), 0.0, 0.0)  # roll right, facing north -> east
        self.assertAlmostEqual(e, 1.0, places=6)
        n, e = sv.thrust_dir_ne(0.0, math.radians(-10), math.radians(90))  # nose down facing east -> east
        self.assertAlmostEqual(e, 1.0, places=6)
        self.assertEqual(sv.thrust_dir_ne(0.0, 0.0, 1.0), (0.0, 0.0))

    def test_lean(self):
        self.assertAlmostEqual(sv.lean_deg(math.radians(30), 0.0), 30.0, places=6)
        self.assertAlmostEqual(sv.lean_deg(0.0, 0.0), 0.0)

    def test_lean_limit_params(self):
        self.assertEqual(sv.lean_limit_from_params({"ATC_ANGLE_MAX": 30.0, "PSC_ANGLE_MAX": 0.0}), 30.0)
        self.assertEqual(sv.lean_limit_from_params({"ATC_ANGLE_MAX": 45.0, "PSC_ANGLE_MAX": 25.0}), 25.0)
        self.assertEqual(sv.lean_limit_from_params({"ANGLE_MAX": 3500.0}), 35.0)  # pre-4.7, centidegrees
        self.assertEqual(sv.lean_limit_from_params({}), 30.0)

    def test_vehicle_check(self):
        self.assertIsNone(sv.check_vehicle(3, 2))
        for t in (13, 14, 15, 4):
            self.assertIsNone(sv.check_vehicle(3, t))
        self.assertIn("PX4", sv.check_vehicle(12, 2))
        self.assertIn("vehicle type", sv.check_vehicle(3, 1))  # fixed wing
        self.assertIn("autopilot", sv.check_vehicle(0, 2))

    def test_config_bounds(self):
        with self.assertRaises(ValueError):
            sv.Config(floor_alt_m=1.0).validate()
        with self.assertRaises(ValueError):
            sv.EnvelopeSupervisor(sv.Config(), 0.0)


class Law(unittest.TestCase):
    def test_holding_in_wind_does_nothing(self):
        """The 8 m/s LOITER case: the controller leans ~10 deg of 30 and holds. No action."""
        sup = sv.EnvelopeSupervisor(sv.Config(act=True), 30.0)
        cmds = run(sup, [sample(t * 0.1, lean_deg=10.5, east_m=0.02) for t in range(600)])
        self.assertEqual(cmds, [])
        self.assertEqual(sup.state, "monitoring")
        self.assertFalse(sup.last["losingGround"])
        self.assertEqual(sup.last["windFromDeg"], 270)  # leaning west = wind from the west

    def test_fast_flight_at_full_lean_is_not_a_trip(self):
        """Pilot flying east at full lean: moving WITH the push, not against it."""
        sup = sv.EnvelopeSupervisor(sv.Config(act=True), 30.0)
        out = []
        for i in range(300):
            t = i * 0.1
            s = sample(t, lean_deg=29.0, east_m=8.0 * t, ve=8.0)
            s.roll = math.radians(29.0)  # pushing east
            out.extend(sup.update(s))
        self.assertEqual(out, [])

    def _blown(self, sup, t0=0.0, secs=10.0, alt=40.0, start_east=0.0):
        """Saturated lean into a west wind while drifting east at 2 m/s."""
        cmds = []
        for i in range(int(secs * 10)):
            t = t0 + i * 0.1
            # The vehicle follows the supervisor's mode changes, as ArduCopter does.
            mode = sup.commanded_mode if sup.state in ("descending", "holding", "landing") else "LOITER"
            s = sample(t, lean_deg=29.5, east_m=start_east + 2.0 * (t - t0), ve=2.0, alt=alt, mode=mode)
            cmds.extend((t, c) for c in sup.update(s))
        return cmds

    def test_blown_downwind_descends_to_hold_point(self):
        sup = sv.EnvelopeSupervisor(sv.Config(act=True, floor_alt_m=10.0), 30.0)
        run(sup, [sample(i * 0.1, lean_deg=10.0) for i in range(20)])  # holding at origin
        cmds = self._blown(sup, t0=2.0)
        kinds = [c[1][0] for c in cmds]
        self.assertEqual(kinds[:2], ["mode", "target"], cmds)
        self.assertEqual(cmds[0][1], ("mode", "GUIDED"))
        _, lat, lon, alt, yaw = cmds[1][1]
        self.assertAlmostEqual(lat, LAT0, places=6)   # back to the hold point, not where it is now
        self.assertLess(abs(lon - LON0), east_deg(0.5))
        self.assertLess(alt, 40.0)
        self.assertGreaterEqual(alt, 10.0)
        self.assertEqual(sup.state, "descending")
        # Tripped only after the drift and the sustain time.
        self.assertGreater(cmds[0][0], 2.0 + 1.5 + sup.cfg.trip_s - 0.5)

    def test_advisory_sends_nothing(self):
        sup = sv.EnvelopeSupervisor(sv.Config(act=False), 30.0)
        run(sup, [sample(i * 0.1) for i in range(20)])
        self.assertEqual(self._blown(sup, t0=2.0), [])
        self.assertIn("descend", sup.advice)
        self.assertTrue(sup.last["losingGround"])

    def _follow(self, sup, speed_at, t=8.0, east=12.0, max_steps=6000):
        """Vehicle that tracks the commanded altitude and drifts away at speed_at(alt) m/s."""
        cmds, alts = [], []
        alt = 40.0
        for _ in range(max_steps):
            if sup.state in ("landing", "monitoring", "yielded"):
                break
            if sup.target_alt is not None:
                alt += max(-0.15, min(0.15, sup.target_alt - alt))  # 1.5 m/s descent
            v = speed_at(alt)
            east += v * 0.1
            s = sample(t, lean_deg=29.5, east_m=east, ve=v, alt=alt, mode=sup.commanded_mode or "GUIDED")
            for c in sup.update(s):
                cmds.append((t, c))
                if c[0] == "target":
                    alts.append(c[3])
            t += 0.1
        return cmds, alts

    def test_uniform_wind_lands_after_one_step_that_did_not_help(self):
        sup = sv.EnvelopeSupervisor(sv.Config(act=True, floor_alt_m=10.0), 30.0)
        run(sup, [sample(i * 0.1) for i in range(20)])
        self._blown(sup, t0=2.0, secs=6.0)
        cmds, alts = self._follow(sup, lambda alt: 2.0)
        self.assertEqual(sup.state, "landing")
        self.assertEqual(cmds[-1][1], ("mode", "LAND"))
        self.assertIn("did not help", sup.reason)
        self.assertEqual(sorted(set(alts)), [31.0], "one step, then land: no stair-stepping in uniform wind")

    def test_wind_gradient_keeps_stepping_while_it_helps(self):
        """Each step lowers the drift speed but never enough: keeps stepping while it helps, then lands."""
        sup = sv.EnvelopeSupervisor(sv.Config(act=True, floor_alt_m=10.0), 30.0)
        run(sup, [sample(i * 0.1) for i in range(20)])
        self._blown(sup, t0=2.0, secs=6.0)
        cmds, alts = self._follow(sup, lambda alt: 0.3 + 1.7 * (alt / 40.0) ** 2)
        self.assertEqual(cmds[-1][1], ("mode", "LAND"))
        self.assertTrue(all(a >= 10.0 for a in alts))
        self.assertEqual(alts, sorted(alts, reverse=True), "never commands a climb")
        self.assertGreater(len(set(alts)), 2)

    def test_recovers_and_hands_back(self):
        sup = sv.EnvelopeSupervisor(sv.Config(act=True, floor_alt_m=10.0), 30.0)
        run(sup, [sample(i * 0.1) for i in range(20)])
        self._blown(sup, t0=2.0, secs=6.0)
        target = sup.target_alt
        cmds = []
        t = 8.0
        # At the lower altitude the controller flies back and holds with margin.
        for i in range(200):
            east = max(0.0, 8.0 - 0.5 * i * 0.1)
            cmds.extend(sup.update(sample(t, lean_deg=12.0, east_m=east, ve=-0.5 if east > 0 else 0.0, alt=target, mode="GUIDED")))
            t += 0.1
        self.assertIn(("mode", "LOITER"), cmds)
        self.assertEqual(sup.state, "monitoring")
        self.assertIn("recovered", sup.reason)

    def test_yields_to_operator_mode_change(self):
        sup = sv.EnvelopeSupervisor(sv.Config(act=True), 30.0)
        run(sup, [sample(i * 0.1) for i in range(20)])
        self._blown(sup, t0=2.0, secs=6.0)
        self.assertEqual(sup.state, "descending")
        cmds = run(sup, [sample(8.0 + i * 0.1, lean_deg=29.5, east_m=15, ve=2.0, mode="ALT_HOLD") for i in range(80)])
        self.assertEqual(sup.state, "yielded")
        self.assertEqual([c for c in cmds if c[1][0] == "mode"], [])
        # Once yielded it stays out, even if it would trip again.
        cmds = self._blown(sup, t0=20.0, secs=10.0)
        self.assertEqual(cmds, [])

    def test_never_acts_outside_hold_modes(self):
        for mode in ("AUTO", "RTL", "LAND", "GUIDED", "ALT_HOLD", "STABILIZE"):
            sup = sv.EnvelopeSupervisor(sv.Config(act=True), 30.0)
            cmds = run(sup, [sample(i * 0.1, lean_deg=29.5, east_m=2.0 * i * 0.1, ve=2.0, mode=mode) for i in range(200)])
            self.assertEqual(cmds, [], mode)

    def test_lands_directly_when_already_at_floor(self):
        sup = sv.EnvelopeSupervisor(sv.Config(act=True, floor_alt_m=10.0), 30.0)
        run(sup, [sample(i * 0.1, alt=10.2) for i in range(20)])
        cmds = self._blown(sup, t0=2.0, alt=10.2)
        self.assertEqual(cmds[0][1], ("mode", "LAND"))

    def test_disarmed_or_on_ground_never_trips(self):
        sup = sv.EnvelopeSupervisor(sv.Config(act=True), 30.0)
        cmds = run(sup, [sample(i * 0.1, lean_deg=29.5, east_m=2.0 * i * 0.1, ve=2.0, armed=False) for i in range(200)])
        self.assertEqual(cmds, [])
        cmds = run(sup, [sample(30 + i * 0.1, lean_deg=29.5, east_m=2.0 * i * 0.1, ve=2.0, alt=0.5) for i in range(200)])
        self.assertEqual(cmds, [])


if __name__ == "__main__":
    unittest.main()
