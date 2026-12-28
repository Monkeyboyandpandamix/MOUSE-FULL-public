"""SITL: hover stability on 3, 4, 5, 6 and 8 motor frames, and a hexacopter
losing a motor in flight with the app's motor-health detection watching.

Opt-in and self-contained: this test STARTS its own ArduCopter SITL for each
frame (a fresh EEPROM in a temporary directory) and kills it afterwards, so
it needs the binary, not a running SITL:

    MOUSE_SITL_BINARY=/path/to/ardupilot/build/sitl/bin/arducopter \\
    MOUSE_SITL_ARDUPILOT=/path/to/ardupilot \\
    MOUSE_SITL_FLY=1 python3 -m unittest tests.sitl.test_sitl_frames -v

MOUSE_SITL_INSTANCE (default 0) picks SITL's -I instance: ports 5760+10*I
(bridges), 5762+10*I (monitor), 5763+10*I (telemetry stream), RC input UDP
5501+10*I. MOUSE_SITL_FRAMES (comma list) limits the frames. Needs pymavlink,
node and node_modules (the motor pipeline runs under tsx).

What is measured (all over SIMULATED time, from the vehicle's time_boot_ms):
LOITER hold at 10 m for HOLD_S seconds with sticks centred: largest horizontal
drift from the start point, largest altitude error, largest roll/pitch.

The 5-motor case uses FRAME_CLASS 15 (Scripting Matrix) with a Lua matrix the
app generates (shared/airframe.ts) and uploads over MAVFTP
(scripts/mavlink_airframe.py). SITL has no 5-motor physics model, so the
physical model is SITL's "hexax" with motor 6 never driven: five motors at the
hexa-X positions 1-5. That is a real (asymmetric) 5-motor vehicle, but not the
default regular-pentagon geometry.

Audit pass 6 added Y6, quad H, octa X, octaquad X and the app's default regular pentagon
(test_7-9c): each hovers, then loses motor 1 with the app's pipeline watching. SITL has no
H, octa-X or pentagon physics; FRAME_SETUP gives SITL a frame JSON (per-motor position and
spin direction, libraries/SITL/SIM_Frame.cpp) so the simulated airframe matches the layout
ArduPilot mixes for. test_9d exercises the ESC RPM rule (SIM_VIB_MOT_MAX gives SITL's ESC
telemetry a real RPM).
"""
import json
import math
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS = os.path.join(ROOT, "scripts")
BINARY = os.environ.get("MOUSE_SITL_BINARY", "").strip()
APDIR = os.environ.get("MOUSE_SITL_ARDUPILOT", "").strip()
FLY = os.environ.get("MOUSE_SITL_FLY", "").strip() == "1"
INSTANCE = int(os.environ.get("MOUSE_SITL_INSTANCE", "0"))
SPEEDUP = os.environ.get("MOUSE_SITL_SPEEDUP", "1")
FRAMES_ENV = [f.strip() for f in os.environ.get("MOUSE_SITL_FRAMES", "").split(",") if f.strip()]
PORT0 = 5760 + 10 * INSTANCE
CONN = f"tcp:127.0.0.1:{PORT0}"
MONITOR = f"tcp:127.0.0.1:{PORT0 + 2}"
STREAM = f"tcp:127.0.0.1:{PORT0 + 3}"
RC_PORT = 5501 + 10 * INSTANCE
HOLD_ALT = 10.0
HOLD_S = float(os.environ.get("MOUSE_SITL_HOLD_S", "20"))
WALL = float(os.environ.get("MOUSE_SITL_WALL_SCALE", "1"))  # stretch wall-clock timeouts on a slow machine

# Hexa-X motors 1-5 (AP_MotorsMatrix setup_hexa_matrix, MOTOR_FRAME_TYPE_X), matching SITL's "hexax" motors 1-5.
PENTA_ON_HEXAX = [
    {"angleDeg": 90, "spin": "cw", "testOrder": 2},
    {"angleDeg": -90, "spin": "ccw", "testOrder": 5},
    {"angleDeg": -30, "spin": "cw", "testOrder": 4},
    {"angleDeg": 150, "spin": "ccw", "testOrder": 3},
    {"angleDeg": 30, "spin": "ccw", "testOrder": 1},
]

# The app's default regular pentagon (shared/airframe.ts DEFAULT_PENTA_GEOMETRY).
PENTAGON = [
    {"angleDeg": 0, "spin": "cw", "testOrder": 1},
    {"angleDeg": 72, "spin": "ccw", "testOrder": 2},
    {"angleDeg": 144, "spin": "cw", "testOrder": 3},
    {"angleDeg": -144, "spin": "ccw", "testOrder": 4},
    {"angleDeg": -72, "spin": "cw", "testOrder": 5},
]
CW, CCW = -1, 1  # AP_MOTORS_MATRIX_YAW_FACTOR_CW / _CCW (SITL's physics uses the same signs)
SITL_ARM_M = 0.35  # SITL Frame default diagonal_size: motor distance from the centre


def _motor_json(motors):
    """SITL frame JSON (libraries/SITL/SIM_Frame.cpp load_frame_params): per-motor position
    (from the angle, as SITL computes it) and/or yaw factor; entry i = output channel i."""
    out = {}
    for i, (angle, yaw) in enumerate(motors, start=1):
        if angle is not None:
            out[f"motor{i}_position"] = [round(math.cos(math.radians(angle)) * SITL_ARM_M, 6),
                                         round(math.sin(math.radians(angle)) * SITL_ARM_M, 6), 0]
        out[f"motor{i}_yaw"] = yaw
    return out


# name -> (SITL model, default param files, extra params, expected detected motor count)
FRAMES = {
    "tri": ("tri", ["copter.parm", "copter-tri.parm"], {}, 3),
    "quad": ("x", ["copter.parm", "copter-X.parm"], {}, 4),
    "penta": ("hexax", ["copter.parm", "copter-hexa.parm", "copter-X.parm"], {}, 5),
    "hexa": ("hexax", ["copter.parm", "copter-hexa.parm", "copter-X.parm"], {}, 6),
    "octa": ("octa", ["copter.parm", "copter-octa.parm"], {}, 8),
    # Added in audit pass 6: layouts the app had only from ArduPilot source.
    "y6": ("y6", ["copter.parm", "copter-y6.parm"], {}, 6),
    "quadh": ("x", ["copter.parm"], {}, 4),
    "octax": ("octa", ["copter.parm", "copter-octa.parm"], {}, 8),
    "octaquad": ("octa-quad", ["copter.parm", "copter-octaquad.parm"], {}, 8),
    "pentagon": ("hexax", ["copter.parm", "copter-hexa.parm", "copter-X.parm"], {}, 5),
}

# Extra defaults (written into the defaults file, so they hold from boot) and SITL physics
# overrides for layouts SITL has no model of. SITL's "x" is quad X geometry with X spin
# directions; an H frame is the same geometry with every motor spinning the other way
# (AP_MotorsMatrix setup_quad_matrix, MOTOR_FRAME_TYPE_H). SITL's "octa" is octa +; octa X
# (FRAME_TYPE 1) turns each motor 22.5 deg. SITL's "octa-quad" is octaquad X. "pentagon" is
# the app's default regular pentagon (motors 1-5) on SITL's hexa physics, motor 6 never driven.
FRAME_SETUP = {
    "quadh": {"defaults": {"FRAME_TYPE": 3},
              "sitl_json": _motor_json([(None, CW), (None, CW), (None, CCW), (None, CCW)])},
    "octax": {"defaults": {"FRAME_TYPE": 1},
              "sitl_json": _motor_json([(22.5, CW), (-157.5, CW), (67.5, CCW), (157.5, CCW),
                                        (-22.5, CCW), (-112.5, CCW), (-67.5, CW), (112.5, CW)])},
    "octaquad": {"defaults": {"FRAME_TYPE": 1}},
    "pentagon": {"sitl_json": _motor_json([(m["angleDeg"], CW if m["spin"] == "cw" else CCW) for m in PENTAGON]),
                 "matrix": PENTAGON},
    "penta": {"matrix": PENTA_ON_HEXAX},
}

# Pass marks for a LOITER hover in still air (ArduPilot itself holds within centimetres).
MAX_DRIFT_M = 2.0
MAX_ALT_ERR_M = 1.5
MAX_TILT_DEG = 10.0


def bridge(script, args, timeout=120):
    proc = subprocess.run([sys.executable, os.path.join(SCRIPTS, script), *args, "--connection", CONN],
                          capture_output=True, text=True, timeout=timeout * WALL)
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip().startswith("{")]
    if not lines:
        raise AssertionError(f"{script} {args}: no JSON\nstdout={proc.stdout}\nstderr={proc.stderr[-2000:]}")
    return json.loads(lines[-1])


def action(name, **kw):
    args = ["action", "--action", name, "--timeout", "15"]
    for k, v in kw.items():
        args += [f"--{k}", str(v)]
    return bridge("mavlink_vehicle_control.py", args)


class Sticks:
    """SITL RC input: all sticks centred (LOITER holds), throttle low for arming."""

    def __init__(self):
        self.throttle = 1000
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        while not self.stop.is_set():
            self.sock.sendto(struct.pack("<8H", 1500, 1500, self.throttle, 1500, 1000, 1000, 1000, 1000), ("127.0.0.1", RC_PORT))
            time.sleep(0.02)

    def close(self):
        self.stop.set()
        self.thread.join(timeout=1)
        self.sock.close()


class Sitl:
    def __init__(self, model, parm_files, defaults=None, sitl_json=None):
        self.dir = tempfile.mkdtemp(prefix="mouse-sitl-")
        parm = os.path.join(self.dir, "defaults.parm")
        with open(parm, "w") as out:
            for f in parm_files:
                with open(os.path.join(APDIR, "Tools", "autotest", "default_params", f)) as src:
                    out.write(src.read() + "\n")
            for k, v in (defaults or {}).items():
                out.write(f"{k} {v}\n")
        if sitl_json:
            path = os.path.join(self.dir, "frame.json")
            with open(path, "w") as f:
                json.dump(sitl_json, f)
            # Relative: SITL's filesystem strips a leading "/" (paths are under its working directory).
            model = f"{model}:frame.json"
        self.log = open(os.path.join(self.dir, "sitl.log"), "w")
        self.proc = subprocess.Popen([BINARY, "--model", model, "--speedup", SPEEDUP, f"-I{INSTANCE}", "--defaults", parm],
                                     cwd=self.dir, stdout=self.log, stderr=subprocess.STDOUT)

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.log.close()
        shutil.rmtree(self.dir, ignore_errors=True)


def start_sitl(name):
    model, parms, _extra, _expected = FRAMES[name]
    setup = FRAME_SETUP.get(name, {})
    return Sitl(model, parms, setup.get("defaults"), setup.get("sitl_json"))


class Vehicle:
    """Monitor link (SITL SERIAL1). Tracks simulated time from time_boot_ms."""

    def __init__(self):
        from pymavlink import mavutil
        self.mavutil = mavutil
        deadline = time.time() + 300 * WALL
        # SERIAL1 opens after a client has connected to SERIAL0.
        while True:
            try:
                first = mavutil.mavlink_connection(CONN, autoreconnect=False)
                if first.wait_heartbeat(timeout=60 * WALL) is not None:
                    first.close()
                    break
                first.close()
            except OSError:
                pass
            if time.time() > deadline:
                raise AssertionError("SITL never answered on SERIAL0")
            time.sleep(2)
        time.sleep(1)
        self.mav = mavutil.mavlink_connection(MONITOR, autoreconnect=True)
        if self.mav.wait_heartbeat(timeout=60 * WALL) is None:
            raise AssertionError("no heartbeat on the monitor link")
        for msg_id in (33, 30, 36, 2):  # GLOBAL_POSITION_INT, ATTITUDE, SERVO_OUTPUT_RAW, SYSTEM_TIME
            self.mav.mav.command_long_send(self.mav.target_system, self.mav.target_component,
                                           mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0, msg_id, 100_000, 0, 0, 0, 0, 0)
        self.sim_ms = 0
        self.rel_alt = self.lat = self.lng = None
        self.roll = self.pitch = 0.0
        self.armed = None
        self.mode = None
        self.servo = []
        self.texts = []
        self.text_at = []  # (wall s, text)

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            m = self.mav.recv_match(blocking=True, timeout=0.2)
            if m is None:
                continue
            t = m.get_type()
            if hasattr(m, "time_boot_ms"):
                self.sim_ms = max(self.sim_ms, int(m.time_boot_ms))
            if t == "GLOBAL_POSITION_INT":
                self.rel_alt = m.relative_alt / 1000.0
                self.lat, self.lng = m.lat / 1e7, m.lon / 1e7
            elif t == "ATTITUDE":
                self.roll, self.pitch = math.degrees(m.roll), math.degrees(m.pitch)
            elif t == "SERVO_OUTPUT_RAW" and m.port == 0:
                self.servo = [getattr(m, f"servo{i}_raw") for i in range(1, 9)]
            elif t == "STATUSTEXT":
                self.texts.append(m.text)
                self.text_at.append((time.time(), m.text))
            elif t == "HEARTBEAT" and m.get_srcSystem() == self.mav.target_system and m.autopilot != self.mavutil.mavlink.MAV_AUTOPILOT_INVALID:
                self.armed = bool(m.base_mode & self.mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                self.mode = self.mav.flightmode

    def wait_for(self, pred, wall_s, what):
        end = time.time() + wall_s * WALL
        while time.time() < end:
            self.pump(0.5)
            if pred():
                return
        raise AssertionError(f"timed out waiting for {what}: alt={self.rel_alt} armed={self.armed} mode={self.mode} texts={self.texts[-5:]}")

    def set_param(self, name, value):
        for _ in range(5):
            self.mav.mav.param_set_send(self.mav.target_system, self.mav.target_component, name.encode(), float(value),
                                        self.mavutil.mavlink.MAV_PARAM_TYPE_REAL32)
            end = time.time() + 5 * WALL
            while time.time() < end:
                msg = self.mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=1)
                if msg is None:
                    continue
                pid = (msg.param_id.decode() if isinstance(msg.param_id, bytes) else str(msg.param_id)).rstrip("\x00")
                if pid == name and abs(msg.param_value - float(value)) < 1e-3:
                    return
        raise AssertionError(f"SITL did not confirm {name}={value}")

    def hold_stats(self, sim_seconds):
        """Largest drift/alt error/tilt over sim_seconds of simulated time."""
        self.pump(0.5)
        lat0, lng0, alt0, t0 = self.lat, self.lng, self.rel_alt, self.sim_ms
        drift = alt_err = tilt = 0.0
        min_alt = alt0
        end_wall = time.time() + (sim_seconds * 20 + 120) * WALL
        while self.sim_ms - t0 < sim_seconds * 1000:
            if time.time() > end_wall:
                raise AssertionError("simulation too slow to finish the hold window")
            self.pump(0.25)
            dn = (self.lat - lat0) * 111_320.0
            de = (self.lng - lng0) * 111_320.0 * math.cos(math.radians(lat0))
            drift = max(drift, math.hypot(dn, de))
            alt_err = max(alt_err, abs(self.rel_alt - alt0))
            tilt = max(tilt, abs(self.roll), abs(self.pitch))
            min_alt = min(min_alt, self.rel_alt)
        return {"maxDriftM": round(drift, 2), "maxAltErrM": round(alt_err, 2), "maxTiltDeg": round(tilt, 1),
                "minAltM": round(min_alt, 2), "endAltM": round(self.rel_alt, 2),
                "simS": round((self.sim_ms - t0) / 1000, 1), "armed": self.armed, "mode": self.mode}

    def close(self):
        self.mav.close()


def node_motor_pipeline():
    """The telemetry stream on SERIAL2 piped into the server's motor pipeline."""
    stream = subprocess.Popen([sys.executable, os.path.join(SCRIPTS, "mavlink_telemetry_stream.py"), "--connection", STREAM,
                               "--timeout", str(60 * WALL), "--link-lost-s", str(30 * WALL)],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    driver = subprocess.Popen(["node", "--import", "tsx", os.path.join(ROOT, "tests", "sitl", "motor_health_driver.ts")],
                              cwd=ROOT, stdin=stream.stdout, stdout=subprocess.PIPE, text=True)
    events = []

    def read():
        for line in driver.stdout:
            try:
                events.append(json.loads(line))
            except ValueError:
                pass

    threading.Thread(target=read, daemon=True).start()
    return stream, driver, events


@unittest.skipUnless(BINARY and APDIR and FLY, "set MOUSE_SITL_BINARY, MOUSE_SITL_ARDUPILOT and MOUSE_SITL_FLY=1")
class FrameHoverTests(unittest.TestCase):
    results = {}

    def fly(self, name, after_hover=None, params=None):
        if FRAMES_ENV and name not in FRAMES_ENV:
            self.skipTest(f"{name} not in MOUSE_SITL_FRAMES")
        _model, _parms, extra, expected = FRAMES[name]
        extra = {**extra, **(params or {})}
        sitl = start_sitl(name)
        sticks = Sticks()
        veh = None
        try:
            veh = Vehicle()
            for k, v in extra.items():
                veh.set_param(k, v)
            if "matrix" in FRAME_SETUP.get(name, {}):
                self.configure_penta(veh, FRAME_SETUP[name]["matrix"], name)
            det = bridge("mavlink_airframe.py", ["detect", "--timeout", str(20 * WALL)])
            self.assertTrue(det.get("success"), det)
            detected = self.detect_count(det["params"])
            self.assertEqual(detected, expected, f"app detected {detected} motors, frame has {expected}: {det}")
            self.assertTrue(action("set_mode", mode="GUIDED").get("success"))
            deadline = time.time() + 400 * WALL
            while True:
                res = action("arm")
                if res.get("success"):
                    break
                if time.time() > deadline:
                    self.fail(f"{name}: never armed: {res} texts={veh.texts[-8:]}")
                veh.pump(3)
            self.assertTrue(action("takeoff", altitude=HOLD_ALT).get("success"))
            veh.wait_for(lambda: (veh.rel_alt or 0) > HOLD_ALT - 1, 240, f"{name} climb")
            sticks.throttle = 1500
            self.assertTrue(action("set_mode", mode="LOITER").get("success"))
            veh.pump(2)
            # settle 5 s of sim time, then measure
            t0 = veh.sim_ms
            veh.wait_for(lambda: veh.sim_ms - t0 > 5000, 300, "settle")
            stats = veh.hold_stats(HOLD_S)
            print(f"\n[{name}] LOITER {HOLD_ALT:.0f} m, {stats['simS']} s sim: {stats}", flush=True)
            FrameHoverTests.results[name] = stats
            self.assertTrue(stats["armed"], stats)
            self.assertLessEqual(stats["maxDriftM"], MAX_DRIFT_M, stats)
            self.assertLessEqual(stats["maxAltErrM"], MAX_ALT_ERR_M, stats)
            self.assertLessEqual(stats["maxTiltDeg"], MAX_TILT_DEG, stats)
            if after_hover:
                after_hover(veh)
            self.assertTrue(action("set_mode", mode="LAND").get("success"))
            sticks.throttle = 1000
            if after_hover is None:
                veh.wait_for(lambda: veh.armed is False, 400, f"{name} land and disarm")
            else:
                # After a deliberate motor loss the airframe may lie on the ground tilted with
                # ArduCopter's land detector never satisfied (seen on the pentagon: LAND, 0.0 m,
                # armed for 400 s). That is the end of the scenario, not what is tested: wait
                # 120 s, then force-disarm the SIMULATED vehicle and record it.
                try:
                    veh.wait_for(lambda: veh.armed is False, 120, f"{name} land and disarm")
                except AssertionError:
                    FrameHoverTests.results[f"{name}-autoDisarmFailed"] = {"alt": veh.rel_alt, "mode": veh.mode}
                    print(f"\n[{name}] LAND did not auto-disarm after the motor loss (alt {veh.rel_alt} m): force-disarming the simulated vehicle", flush=True)
                    veh.mav.mav.command_long_send(veh.mav.target_system, veh.mav.target_component,
                                                  veh.mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM, 0, 0, 21196, 0, 0, 0, 0, 0)
                    veh.wait_for(lambda: veh.armed is False, 60, f"{name} forced disarm")
        finally:
            if veh:
                veh.close()
            sticks.close()
            sitl.close()

    @staticmethod
    def detect_count(params):
        out = subprocess.run(["node", "--import", "tsx", "-e",
                              "import('./shared/airframe.ts').then(m=>{let s='';process.stdin.on('data',d=>s+=d);"
                              "process.stdin.on('end',()=>console.log(JSON.stringify(m.detectAirframe(JSON.parse(s)))))})"],
                             cwd=ROOT, input=json.dumps(params), capture_output=True, text=True, timeout=180 * WALL)
        return json.loads(out.stdout.strip().splitlines()[-1])["motorCount"]

    def configure_penta(self, veh, geometry=PENTA_ON_HEXAX, label="penta"):
        """FRAME_CLASS 15 + generated Lua matrix uploaded over MAVFTP; SERVO6 freed so motor 6 is never driven."""
        frame_string = f"{label} on hexax"
        lua = subprocess.run(["node", "--import", "tsx", "-e",
                              "import('./shared/airframe.ts').then(m=>process.stdout.write(m.generateMotorMatrixLua("
                              + json.dumps(geometry) + ", " + json.dumps(frame_string) + ")))"],
                             cwd=ROOT, capture_output=True, text=True, timeout=180 * WALL)
        self.assertIn("MotorsMatrix:init(5)", lua.stdout, lua.stderr)
        path = os.path.join(tempfile.mkdtemp(prefix="mouse-lua-"), "mouse_motor_matrix.lua")
        with open(path, "w") as f:
            f.write(lua.stdout)
        up = bridge("mavlink_airframe.py", ["upload-script", "--file", path, "--name", "mouse_motor_matrix.lua", "--timeout", str(20 * WALL)], timeout=300)
        self.assertTrue(up.get("success"), up)
        for k, v in (("SCR_ENABLE", 1), ("FRAME_CLASS", 15), ("SERVO6_FUNCTION", 0)):
            veh.set_param(k, v)
        self.assertTrue(action("reboot").get("success"))
        veh.mav.close()
        time.sleep(5)
        fresh = Vehicle()
        veh.__dict__.update(fresh.__dict__)
        veh.wait_for(lambda: any(frame_string in t for t in veh.texts) or veh.sim_ms > 30000, 400, "script frame string")

    def test_1_tri(self):
        self.fly("tri")

    def test_2_quad(self):
        self.fly("quad")

    def test_3_penta_scripting_matrix(self):
        self.fly("penta")

    def test_4_hexa(self):
        self.fly("hexa")

    def test_5_octa(self):
        self.fly("octa")

    def test_6_hexa_motor_failure_detected_and_held(self):
        """Motor 1 of a hexa X cut to 0 thrust in LOITER (SIM_ENGINE_FAIL=bit0, SIM_ENGINE_MUL=0,
        libraries/AP_HAL_SITL/SITL_State.cpp). The app's pipeline must raise a critical alert naming
        motor 1 with "land now" advice from its OWN output rule (source "outputs", not ArduPilot's
        "Potential Thrust Loss" text, which until FRAME-HW was the only thing that fired), and raise
        nothing before the failure (SITL's ESC telemetry reads 0 RPM on every motor). The time from
        the failure to the alert and to ArduPilot's message is printed. The vehicle must stay armed
        without a crash; its height loss is recorded, not asserted (see below)."""
        captured = {}

        def fail_motor(veh):
            stream, driver, events = node_motor_pipeline()
            try:
                veh.wait_for(lambda: any(e.get("type") == "airframe" for e in events), 300, "pipeline frame row")
                veh.pump(3)
                self.assertFalse([e for e in events if e.get("type") == "motor_alert" and e["data"].get("alert")],
                                 "false alarm before the failure")
                veh.set_param("SIM_ENGINE_MUL", 0)
                veh.set_param("SIM_ENGINE_FAIL", 1)
                failed_at = time.time()  # just after SITL confirmed: the delays below are slight underestimates
                stats = veh.hold_stats(HOLD_S)
                print(f"\n[hexa, motor 1 failed] {stats['simS']} s sim: {stats}; servo={veh.servo}", flush=True)
                captured["stats"] = stats
                def m1(e):
                    return e.get("type") == "motor_alert" and (e["data"].get("alert") or {}).get("motor") == 1
                veh.wait_for(lambda: any(m1(e) for e in events), 120, "motor alert for motor 1")
                alert = next(e["data"]["alert"] for e in events if m1(e))
                ap = next((w for w, txt in veh.text_at if w >= failed_at and "Thrust Loss" in txt), None)
                timing = {"appAlertS": round(alert["at"] / 1000 - failed_at, 1),
                          "arduPilotTextS": None if ap is None else round(ap - failed_at, 1)}
                captured["timing"] = timing
                print(f"[hexa, motor 1 failed] first alert: {alert}; {timing}", flush=True)
                self.assertEqual(alert["level"], "critical")
                self.assertEqual(alert["action"], "land_now")
                self.assertEqual(alert["source"], "outputs", "the app's own output rule must catch it")
                # The vehicle's response is ArduPilot's, not the app's, and is only recorded:
                # in the 2026-12-07 runs an instant total loss of motor 1 tilted the hexa to
                # ~52 deg, sank it from 10 m to ~0.1 m and drifted it ~35 m; it stayed armed and
                # was climbing again (~2.5 m) at the end of the window. The first version of
                # this test asked for <= 25 deg tilt and <= 5 m altitude loss and failed on that,
                # which is why the app now advises an immediate LAND on every frame.
                self.assertTrue(stats["armed"], stats)
                self.assertFalse(any("Crash" in t for t in veh.texts), veh.texts[-8:])
            finally:
                veh.set_param("SIM_ENGINE_FAIL", 0)
                veh.set_param("SIM_ENGINE_MUL", 1)
                driver.terminate()
                stream.terminate()

        self.fly("hexa", after_hover=fail_motor)
        self.assertIn("stats", captured)

    # -- audit pass 6: layouts not flown before, then motor 1 lost ---------------------------

    def hover_then_lose_motor(self, name, mul=0.0, params=None, window_s=None):
        """Hover (the same pass marks as test_1-5), then motor 1 at `mul` of its thrust in LOITER
        with the app's motor pipeline watching. Asserts: no alert in hover before the failure, and
        an alert naming motor 1 after it. Returns what was measured (level, source, delays,
        vehicle response); the vehicle's response is ArduPilot's and is recorded, not asserted."""
        captured = {"events": None}
        window = window_s if window_s is not None else HOLD_S

        def fail_motor(veh):
            stream, driver, events = node_motor_pipeline()
            captured["events"] = events
            try:
                veh.wait_for(lambda: any(e.get("type") == "airframe" for e in events), 300, "pipeline frame row")
                veh.pump(3)
                self.assertFalse([e for e in events if e.get("type") == "motor_alert" and e["data"].get("alert")],
                                 f"{name}: false alarm before the failure")
                veh.set_param("SIM_ENGINE_MUL", mul)
                veh.set_param("SIM_ENGINE_FAIL", 1)
                failed_at = time.time()
                stats = veh.hold_stats(window)
                captured["stats"] = stats
                print(f"\n[{name}, motor 1 x{mul}] {stats['simS']} s sim: {stats}; servo={veh.servo}", flush=True)

                def m1(e):
                    return e.get("type") == "motor_alert" and (e["data"].get("alert") or {}).get("motor") == 1
                try:
                    veh.wait_for(lambda: any(m1(e) for e in events), 60, f"{name}: motor alert for motor 1")
                except AssertionError:
                    pass
                alerts = [e["data"]["alert"] for e in events if e.get("type") == "motor_alert" and e["data"].get("alert")]
                first = next((a for a in alerts if a.get("motor") == 1), None)
                crit = next((a for a in alerts if a.get("motor") == 1 and a["level"] == "critical"), None)
                ap = next((w for w, txt in veh.text_at if w >= failed_at and "Thrust Loss" in txt), None)
                captured.update({
                    "first": first, "alerts": [(a["level"], a["source"], a.get("motor")) for a in alerts],
                    "firstS": None if first is None else round(first["at"] / 1000 - failed_at, 1),
                    "criticalS": None if crit is None else round(crit["at"] / 1000 - failed_at, 1),
                    "arduPilotTextS": None if ap is None else round(ap - failed_at, 1),
                    "crashed": any("Crash" in t for t in veh.texts),
                })
                print(f"[{name}, motor 1 x{mul}] first alert {first}; "
                      f"{ {k: captured[k] for k in ('firstS', 'criticalS', 'arduPilotTextS', 'crashed')} }", flush=True)
                self.assertIsNotNone(first, f"{name}: no alert for motor 1 after it lost thrust: {alerts}")
                # Nothing may name another motor before motor 1 is named.
                self.assertEqual(alerts[0].get("motor"), 1, alerts[:3])
            finally:
                veh.set_param("SIM_ENGINE_FAIL", 0)
                veh.set_param("SIM_ENGINE_MUL", 1)
                driver.terminate()
                stream.terminate()

        self.fly(name, after_hover=fail_motor, params=params)
        FrameHoverTests.results[f"{name}-loss-{mul}"] = {k: v for k, v in captured.items() if k != "events"}
        return captured

    def test_7_y6_hover_and_motor_loss(self):
        self.hover_then_lose_motor("y6")

    def test_8_quad_h_hover_and_motor_loss(self):
        c = self.hover_then_lose_motor("quadh")
        self.assertEqual(c["first"]["action"], "land_now")

    def test_9_octa_x_hover_and_motor_loss(self):
        self.hover_then_lose_motor("octax")

    def test_9b_octaquad_hover_and_motor_loss(self):
        self.hover_then_lose_motor("octaquad")

    def test_9c_regular_pentagon_hover_and_motor_loss(self):
        self.hover_then_lose_motor("pentagon")

    def test_9d_hexa_esc_rpm_rule(self):
        """The ESC RPM rule (shared/motorHealth.ts). SITL reports ESC RPM as the motor's
        simulated command x SIM_VIB_MOT_MAX x 60 (libraries/SITL/SIM_Frame.cpp), so with the
        default SIM_VIB_MOT_MAX 0 every ESC reads 0 RPM and the rule (which needs another motor
        reporting real RPM) never runs. With SIM_VIB_MOT_MAX 150 a motor at hover command (~0.6) reads ~5000 RPM.
        SIM_ENGINE_MUL 0 drives motor 1's simulated command to 0, so its ESC reads 0 RPM
        while the flight controller commands it hard: the rule must name motor 1, source "esc"."""
        c = self.hover_then_lose_motor("hexa", params={"SIM_VIB_MOT_MAX": 150})
        esc = [a for a in c["alerts"] if a[1] == "esc"]
        self.assertTrue(esc, f"no ESC alert: {c['alerts']}")
        self.assertEqual(esc[0], ("critical", "esc", 1))
        rows = [e for e in c["events"] if e.get("type") == "motor_telemetry"]
        self.assertTrue(rows)


if __name__ == "__main__":
    unittest.main()
