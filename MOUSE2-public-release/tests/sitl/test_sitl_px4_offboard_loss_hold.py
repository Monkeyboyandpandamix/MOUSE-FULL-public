"""PX4 SITL: follow refused for COM_OBL_RC_ACT, then the one-click "Set to Hold"
(owner decision 2026-12-08).

Starts its own PX4 SITL (SIH quad, `px4 -i <instance>`, a temp work dir) and
uses its offboard MAVLink link (udpin:0.0.0.0:14540+i). Checks:
  1. COM_OBL_RC_ACT = 0 (PX4's default): `follow run` refuses at setup and its
     status carries px4OffboardLoss {current: 0, fixValue: 5};
  2. armed: `follow px4-offboard-loss-hold` refuses and the parameter stays 0;
  3. disarmed: the server's setPx4OffboardLossHold (followService.ts, real
     spawn of the same command) sets it to 5 and reads it back; PX4's own
     `param show` agrees;
  4. `follow run` then gets past the PX4 preflight (it stops later for another
     reason, e.g. not_airborne, but not setup_failed).

    MOUSE_SITL_PX4_BINARY=<px4>/build/px4_sitl_default/bin/px4 MOUSE_SITL_PX4_INSTANCE=3 \\
    MOUSE_SITL_FLY=1 PYTHON_PATH=<python with pymavlink> python -m unittest tests.sitl.test_sitl_px4_offboard_loss_hold -v
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
FOLLOW = os.path.join(ROOT, "scripts", "companion", "follow")
PX4 = os.environ.get("MOUSE_SITL_PX4_BINARY", "").strip()
FLY = os.environ.get("MOUSE_SITL_FLY", "").strip() == "1"
INSTANCE = int(os.environ.get("MOUSE_SITL_PX4_INSTANCE", "3"))
LINK = f"udpin:0.0.0.0:{14540 + INSTANCE}"
PY = os.environ.get("PYTHON_PATH") or sys.executable


def px4_cmd(name, *args, timeout=30):
    b = os.path.dirname(PX4)
    return subprocess.run([os.path.join(b, f"px4-{name}"), "--instance", str(INSTANCE), *args],
                          capture_output=True, text=True, timeout=timeout)


def param_value(name):
    out = px4_cmd("param", "show", name).stdout
    for line in out.splitlines():
        if name in line and ":" in line:
            return int(float(line.rsplit(":", 1)[1].strip()))
    raise AssertionError(f"param show {name}: {out}")


def follow_run(timeout=60):
    p = subprocess.run([PY, FOLLOW, "run", "--connection", LINK, "--mode", "ground", "--camera", "synthetic",
                        "--detector", "sim", "--sim-target", json.dumps({"start_n": 25}), "--gimbal", "none",
                        "--acquire-timeout", "5"], capture_output=True, text=True, timeout=timeout)
    st = [json.loads(l) for l in p.stdout.splitlines() if l.startswith("{")]
    return [s for s in st if s.get("type") == "status"]


@unittest.skipUnless(PX4 and FLY, "set MOUSE_SITL_PX4_BINARY and MOUSE_SITL_FLY=1")
class Px4OffboardLossHoldSitl(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="mouse-px4-obl-")
        etc = os.path.join(os.path.dirname(os.path.dirname(PX4)), "etc")
        cls.log = open(os.path.join(cls.dir, "px4.log"), "w")
        cls.proc = subprocess.Popen([PX4, "-i", str(INSTANCE), "-d", etc], cwd=cls.dir, stdout=cls.log,
                                    stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                    env=dict(os.environ, PX4_SIM_MODEL="sihsim_quadx"))
        deadline = time.time() + 120
        while time.time() < deadline:
            time.sleep(3)
            if px4_cmd("param", "show", "COM_OBL_RC_ACT").returncode == 0:
                break
        time.sleep(15)  # EKF / home settle
        cls.results = {}

    @classmethod
    def tearDownClass(cls):
        print("\nPX4 COM_OBL_RC_ACT results:", json.dumps(cls.results, indent=1), file=sys.stderr)
        try:
            px4_cmd("commander", "disarm", "-f")
        except Exception:  # noqa: BLE001
            pass
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        cls.log.close()
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_1_refused_with_the_fix_offered(self):
        px4_cmd("param", "set", "COM_OBL_RC_ACT", "0")
        self.assertEqual(param_value("COM_OBL_RC_ACT"), 0)
        st = follow_run()
        last = st[-1]
        self.assertEqual((last.get("state"), last.get("reason")), ("stopped", "setup_failed"), last)
        self.assertEqual(last.get("px4OffboardLoss"), {"param": "COM_OBL_RC_ACT", "current": 0, "currentName": "Position mode",
                                                       "fixValue": 5, "fixName": "Hold"}, last)
        self.results["refused"] = {"error": last.get("error"), "px4OffboardLoss": last.get("px4OffboardLoss")}

    def test_2_armed_vehicle_is_not_changed(self):
        px4_cmd("param", "set", "COM_OBL_RC_ACT", "0")
        arm = px4_cmd("commander", "arm", "-f")
        time.sleep(2)
        try:
            armed = px4_cmd("commander", "status").stdout
            p = subprocess.run([PY, FOLLOW, "px4-offboard-loss-hold", "--connection", LINK, "--timeout", "20"],
                               capture_output=True, text=True, timeout=90)
            r = json.loads(p.stdout.strip().splitlines()[-1])
            self.results["armedDebug"] = {"arm": arm.stdout.strip()[-300:], "status": armed.strip()[-600:], "stderr": p.stderr[-500:]}
            self.assertFalse(r["success"], r)
            self.assertIn("armed", r["error"])
            self.assertEqual(param_value("COM_OBL_RC_ACT"), 0, "unchanged while armed")
            self.results["armed"] = {"armOutput": arm.stdout.strip()[-120:], "result": r}
        finally:
            px4_cmd("commander", "disarm", "-f")
            time.sleep(3)

    def test_3_server_sets_hold_disarmed_and_reads_back(self):
        px4_cmd("param", "set", "COM_OBL_RC_ACT", "0")
        js = ("import('./server/services/followService.ts').then(async (m) => {"
              f" const r = await m.setPx4OffboardLossHold({json.dumps(LINK)});"
              " console.log(JSON.stringify(r)); process.exit(0); })")
        p = subprocess.run(["node", "--import", "tsx", "-e", js], cwd=ROOT, capture_output=True, text=True, timeout=120,
                           env=dict(os.environ, PYTHON_PATH=PY, DATA_DIR=self.dir))
        lines = [l for l in p.stdout.splitlines() if l.startswith("{")]
        self.assertTrue(lines, p.stdout + p.stderr[-2000:])
        r = json.loads(lines[-1])
        self.assertEqual((r.get("success"), r.get("previous"), r.get("value")), (True, 0, 5), r)
        self.assertEqual(param_value("COM_OBL_RC_ACT"), 5, "PX4's own param show agrees")
        self.results["set"] = r

    def test_4_follow_gets_past_the_preflight(self):
        self.assertEqual(param_value("COM_OBL_RC_ACT"), 5)
        st = follow_run()
        reasons = [(s.get("state"), s.get("reason")) for s in st]
        self.assertNotIn(("stopped", "setup_failed"), reasons, st[-1])
        self.results["after"] = {"last": reasons[-1]}
