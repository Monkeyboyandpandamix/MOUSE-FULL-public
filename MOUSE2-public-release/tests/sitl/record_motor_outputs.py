"""SITL: record what the server's motor pipeline sees (scripts/mavlink_telemetry_stream.py
rows, verbatim) while a simulated vehicle flies normal manoeuvres and then loses a motor.

Not a test: a recorder for the evidence behind the output-imbalance thresholds in
shared/motorHealth.ts (FRAME-HW). Each frame writes one JSON line per stream row,
{"w": <wall s>, "sim": <sim ms>, "row": {...}}, plus {"w":..,"sim":..,"mark": "<phase>"}
when a phase starts. tests/sitl/replay_motor_outputs.ts replays a recording through the
pipeline and prints per-phase output statistics and the alerts raised.

    MOUSE_SITL_BINARY=... MOUSE_SITL_ARDUPILOT=... MOUSE_SITL_INSTANCE=26 \\
    python3 tests/sitl/record_motor_outputs.py --frames tri,quad,hexa,octa --out /tmp/motor-rec
    python3 tests/sitl/record_motor_outputs.py --to-fixture tests/critical/fixtures/motor_outputs_sitl.json \\
        --recordings /tmp/motor-rec/*.jsonl

Starts its own SITL per frame like test_sitl_frames.py (same instance/port scheme). The
phases fly the SIMULATED vehicle hard (full-stick ALT_HOLD, full yaw, full climb, gusty
wind, partial and total motor loss): never point it at a real vehicle.
"""
import argparse
import json
import os
import subprocess
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_sitl_frames as F  # noqa: E402


class AllSticks(F.Sticks):
    """SITL RC input with roll/pitch/yaw as well as throttle."""

    def __init__(self):
        self.roll = self.pitch = self.yaw = 1500
        super().__init__()

    def run(self):
        import struct
        while not self.stop.is_set():
            # Channel 5 high: copter.parm's FLTMODE6 (STABILIZE), not FLTMODE1 (CIRCLE, which cannot arm).
            self.sock.sendto(struct.pack("<8H", self.roll, self.pitch, self.throttle, self.yaw, 2000, 1000, 1000, 1000),
                             ("127.0.0.1", F.RC_PORT))
            time.sleep(0.02)

    def centre(self):
        self.roll = self.pitch = self.yaw = 1500
        self.throttle = 1500


class Recorder:
    def __init__(self, path, veh):
        self.out = open(path, "w")
        self.veh = veh
        self.lock = threading.Lock()
        self.proc = subprocess.Popen([sys.executable, os.path.join(F.SCRIPTS, "mavlink_telemetry_stream.py"),
                                      "--connection", F.STREAM, "--timeout", str(60 * F.WALL),
                                      "--link-lost-s", str(30 * F.WALL)],
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        self.rows = 0
        threading.Thread(target=self.read, daemon=True).start()

    def write(self, obj):
        with self.lock:
            self.out.write(json.dumps({"w": round(time.time(), 3), "sim": self.veh.sim_ms, **obj}) + "\n")
            self.out.flush()

    def read(self):
        for line in self.proc.stdout:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get("type") in ("telemetry", "motors", "frame", "statustext"):
                self.rows += 1
                self.write({"row": row})

    def mark(self, label):
        print(f"  phase {label} (sim {self.veh.sim_ms / 1000:.1f} s)", flush=True)
        self.write({"mark": label})

    def close(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.out.close()


def wait_sim(veh, seconds):
    t0 = veh.sim_ms
    veh.wait_for(lambda: veh.sim_ms - t0 >= seconds * 1000, seconds * 20 + 120, f"{seconds} s of sim time")


def fly_frame(name, out_dir, loss_mul_partial=0.5, suffix=""):
    _model, _parms, extra, _expected = F.FRAMES[name]
    sitl = F.start_sitl(name)
    sticks = AllSticks()
    veh = rec = None
    try:
        veh = F.Vehicle()
        for k, v in extra.items():
            veh.set_param(k, v)
        setup = F.FRAME_SETUP.get(name, {})
        if "matrix" in setup:  # FRAME_CLASS 15 + the app's Lua matrix, as test_sitl_frames.py does
            F.FrameHoverTests("test_3_penta_scripting_matrix").configure_penta(veh, setup["matrix"], name)
        rec = Recorder(os.path.join(out_dir, f"{name}{suffix}.jsonl"), veh)
        deadline = time.time() + 400 * F.WALL
        while not (F.action("set_mode", mode="GUIDED").get("success") and F.action("arm").get("success")):
            if time.time() > deadline:
                raise AssertionError(f"{name}: never armed: {veh.texts[-8:]}")
            veh.pump(3)
        rec.mark("takeoff")
        assert F.action("takeoff", altitude=15).get("success")
        veh.wait_for(lambda: (veh.rel_alt or 0) > 14, 240, f"{name} climb")
        sticks.centre()
        assert F.action("set_mode", mode="LOITER").get("success")
        wait_sim(veh, 4)

        rec.mark("hover")
        wait_sim(veh, 20)
        rec.mark("yaw_full_right")
        sticks.yaw = 2000
        wait_sim(veh, 6)
        rec.mark("yaw_full_left")
        sticks.yaw = 1000
        wait_sim(veh, 6)
        sticks.yaw = 1500
        rec.mark("loiter_full_forward")
        sticks.pitch = 1000
        wait_sim(veh, 6)
        rec.mark("loiter_release_brake")
        sticks.pitch = 1500
        wait_sim(veh, 6)
        rec.mark("loiter_full_right_yaw_combo")
        sticks.roll, sticks.yaw = 2000, 2000
        wait_sim(veh, 6)
        sticks.centre()
        rec.mark("climb_full")
        sticks.throttle = 2000
        wait_sim(veh, 5)
        rec.mark("descend_full")
        sticks.throttle = 1000
        wait_sim(veh, 4)
        sticks.throttle = 1500
        wait_sim(veh, 3)
        assert F.action("set_mode", mode="ALT_HOLD").get("success")
        rec.mark("althold_full_pitch_fwd")
        sticks.pitch = 1000
        wait_sim(veh, 3)
        rec.mark("althold_full_pitch_back")
        sticks.pitch = 2000
        wait_sim(veh, 3)
        rec.mark("althold_full_roll_left_yaw")
        sticks.pitch, sticks.roll, sticks.yaw = 1500, 1000, 2000
        wait_sim(veh, 3)
        rec.mark("althold_full_roll_right")
        sticks.roll, sticks.yaw = 2000, 1500
        wait_sim(veh, 3)
        # Roll, pitch and yaw at once: on a quad X one motor gets all three (the closest
        # a healthy vehicle comes to the one-motor-high pattern of a failed motor).
        rec.mark("althold_diag_yaw")
        sticks.roll, sticks.pitch, sticks.yaw = 2000, 1000, 2000
        wait_sim(veh, 3)
        rec.mark("althold_diag_yaw_reverse")
        sticks.roll, sticks.pitch, sticks.yaw = 1000, 2000, 1000
        wait_sim(veh, 3)
        sticks.centre()
        assert F.action("set_mode", mode="LOITER").get("success")
        wait_sim(veh, 6)
        rec.mark("wind_12ms_turb")
        veh.set_param("SIM_WIND_DIR", 270)
        veh.set_param("SIM_WIND_TURB", 4)
        veh.set_param("SIM_WIND_SPD", 12)
        wait_sim(veh, 20)
        rec.mark("wind_yaw_spin")
        sticks.yaw = 2000
        wait_sim(veh, 6)
        sticks.yaw = 1500
        veh.set_param("SIM_WIND_SPD", 0)
        veh.set_param("SIM_WIND_TURB", 0)
        wait_sim(veh, 6)

        rec.mark(f"motor1_partial_{loss_mul_partial}")
        veh.set_param("SIM_ENGINE_MUL", loss_mul_partial)
        veh.set_param("SIM_ENGINE_FAIL", 1)
        wait_sim(veh, 12)
        rec.mark("motor1_restored")
        veh.set_param("SIM_ENGINE_FAIL", 0)
        veh.set_param("SIM_ENGINE_MUL", 1)
        veh.pump(1)
        # climb back if the partial loss cost height
        if (veh.rel_alt or 0) < 12:
            sticks.throttle = 2000
            veh.wait_for(lambda: (veh.rel_alt or 0) > 14, 120, "climb back")
            sticks.throttle = 1500
        wait_sim(veh, 8)
        rec.mark("motor1_total_loss")
        veh.set_param("SIM_ENGINE_MUL", 0)
        veh.set_param("SIM_ENGINE_FAIL", 1)
        wait_sim(veh, 20)
        rec.mark("end")
        print(f"  {name}: {rec.rows} rows, armed={veh.armed}, alt={veh.rel_alt}, texts={veh.texts[-6:]}", flush=True)
    finally:
        if rec:
            time.sleep(0.5)
            rec.close()
        if veh:
            veh.close()
        sticks.close()
        sitl.close()


FIXTURE_PARAMS = ("FRAME_CLASS", "FRAME_TYPE", "MOT_PWM_MIN", "MOT_PWM_MAX", "MOT_SPIN_MAX")


def to_fixture(recordings, out_path):
    """Compact test fixture: per recording, the frame row and, per phase, the armed motors
    rows as [ms since the recording's first row, [pwm..], roll, pitch, climb] (attitude/climb
    from the latest telemetry row, as the stream now puts them in the motors row)."""
    out = {"source": "tests/sitl/record_motor_outputs.py (ArduCopter SITL)", "recordings": {}}
    for path in recordings:
        name = os.path.splitext(os.path.basename(path))[0]
        frame, phases, att, t0, phase = None, [], {}, None, None
        for line in open(path):
            d = json.loads(line)
            t0 = d["w"] if t0 is None else t0
            if "mark" in d:
                phase = {"phase": d["mark"], "rows": []}
                phases.append(phase)
                continue
            r = d["row"]
            if r["type"] == "frame":
                frame = {k: v for k, v in r["params"].items()
                         if k in FIXTURE_PARAMS or (k.startswith("SERVO") and v and v > 0)}
            elif r["type"] == "telemetry":
                att = r
            elif r["type"] == "motors" and r["armed"] and phase is not None:
                def rnd(v):
                    return None if v is None else round(v, 1)
                phase["rows"].append([int(round((d["w"] - t0) * 1000)), r["servo"], rnd(att.get("roll")),
                                      rnd(att.get("pitch")), rnd(att.get("verticalSpeed"))])
        out["recordings"][name] = {"frame": frame, "phases": [p for p in phases if p["rows"]]}
    with open(out_path, "w") as f:
        json.dump(out, f, separators=(",", ":"))
        f.write("\n")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--frames", default="tri,quad,hexa,octa")
    p.add_argument("--out", help="directory for <frame><suffix>.jsonl recordings")
    p.add_argument("--suffix", default="")
    p.add_argument("--partial", type=float, default=0.5, help="SIM_ENGINE_MUL for the partial-loss phase")
    p.add_argument("--to-fixture", metavar="JSON", help="convert the recordings given with --recordings into a test fixture")
    p.add_argument("--recordings", nargs="*", default=[])
    args = p.parse_args()
    if args.to_fixture:
        to_fixture(args.recordings, args.to_fixture)
        return
    if not args.out:
        sys.exit("--out is required")
    if not (F.BINARY and F.APDIR):
        sys.exit("set MOUSE_SITL_BINARY and MOUSE_SITL_ARDUPILOT")
    os.makedirs(args.out, exist_ok=True)
    for name in [f.strip() for f in args.frames.split(",") if f.strip()]:
        print(f"[{name}]", flush=True)
        try:
            fly_frame(name, args.out, args.partial, args.suffix)
        except Exception as e:  # keep going with the other frames; the recording so far is kept
            print(f"  {name}: FAILED: {e}", flush=True)


if __name__ == "__main__":
    main()
