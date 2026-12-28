"""Follow program: camera -> detector -> tracker -> geolocation -> controller -> MAVLink.

  run    start following now (ground-station mode, or a one-off onboard run).
         Status is printed as JSON lines on stdout; commands are read as JSON
         lines on stdin: {"cmd": "stop"}, {"cmd": "select", "trackId": 3},
         {"cmd": "select", "x": 0.5, "y": 0.4}.
  serve  onboard daemon: holds the vehicle link and waits for start/stop/select
         on an authenticated HTTPS control port (control_port.py).
  tls-fingerprint  print the SHA-256 fingerprint of the daemon's certificate
         (creating it first if needed) for MOUSE_FOLLOW_COMPANION_CERT_SHA256.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import signal
import sys
import threading
import time
from typing import Callable, Dict, List, Optional

from .camera import CameraError, SyntheticSource, open_source, validate_source
from .controller import VIDEO_LOST_RTL_MAX_S, VIDEO_LOST_RTL_MIN_S, FollowConfig, FollowController
from .detectors import BACKENDS, DetectorError, create_detector, installed_runtimes
from .geo import CameraIntrinsics, camera_attitude_fixed, camera_attitude_stabilized, euler_to_matrix, height_above_ground, horizontal_distance_m
from .perception import Perception, appearance_feature
from .safety import Leash, load_zones
from .sim import SimDetector, SimTargetSpec, SimWorld
from .vehicle_px4 import Px4PreflightError, offboard_loss_fix

GIMBAL_CHOICES = ("auto", "v2", "mount", "none")


def _range(lo: float, hi: float, kind=float):
    def conv(s):
        v = kind(s)
        if not (lo <= v <= hi) or (isinstance(v, float) and not math.isfinite(v)):
            raise argparse.ArgumentTypeError(f"must be between {lo} and {hi}")
        return v
    return conv


def add_session_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--camera", default="0", help="index, /dev/videoN, stream URL, gst:<pipeline ! appsink>, or synthetic")
    p.add_argument("--width", type=_range(64, 7680, int))
    p.add_argument("--height-px", dest="height_px", type=_range(64, 4320, int))
    p.add_argument("--fps", type=_range(0.5, 120), default=10.0)
    p.add_argument("--hfov", type=_range(10, 170), default=78.0, help="horizontal field of view, degrees")
    p.add_argument("--vfov", type=_range(5, 170), help="vertical field of view (default: square pixels)")
    p.add_argument("--camera-pitch", type=_range(-90, 30), default=-45.0, help="fixed camera tilt, degrees (down < 0)")
    p.add_argument("--camera-yaw", type=_range(-180, 180), default=0.0)
    p.add_argument("--gimbal", choices=GIMBAL_CHOICES, default="auto")
    p.add_argument("--detector", choices=BACKENDS, default="auto")
    p.add_argument("--model")
    p.add_argument("--labels")
    p.add_argument("--label-offset", type=_range(-1, 1, int), default=0)
    p.add_argument("--conf", type=_range(0.05, 0.99), default=0.35)
    p.add_argument("--imgsz", type=_range(128, 1920, int), default=640)
    p.add_argument("--device")
    p.add_argument("--replay")
    p.add_argument("--sim-target", help="JSON spec of a simulated target (SITL/tests; with --camera synthetic --detector sim)")
    p.add_argument("--sim-video-stall-after", type=_range(1, 3600),
                   help="SITL/tests: the synthetic camera stops delivering frames after this many seconds (video loss)")
    p.add_argument("--target-class", default="any")
    p.add_argument("--target-id", type=_range(1, 10**9, int))
    p.add_argument("--aim", choices=("bottom", "center"), default="bottom")
    p.add_argument("--standoff", type=_range(2, 100), default=12.0)
    p.add_argument("--min-standoff", type=_range(2, 100), default=5.0)
    p.add_argument("--follow-height", type=_range(2, 500), default=15.0)
    p.add_argument("--max-speed", type=_range(0.5, 20), default=6.0)
    p.add_argument("--lead", type=_range(0, 3), default=1.0)
    p.add_argument("--occlusion-s", type=_range(0.2, 10), default=1.5)
    p.add_argument("--lost-hold-s", type=_range(0, 60), default=5.0)
    p.add_argument("--video-lost-rtl-s", type=_range(VIDEO_LOST_RTL_MIN_S, VIDEO_LOST_RTL_MAX_S), default=300.0,
                   help="video lost while following: hover, then RTL after this many seconds (default 300)")
    p.add_argument("--search-s", type=_range(0, 120), default=10.0)
    p.add_argument("--lost-action", choices=("hover", "rtl", "land", "loiter", "hold"), default="hover",
                   help="hover (default): hold position and keep looking until the same target is seen again")
    p.add_argument("--search-yaw", type=_range(0, 180), default=60.0, help="yaw sweep while hovering, +/- degrees")
    p.add_argument("--leash-distance", type=_range(20, 5000), default=300.0)
    p.add_argument("--leash-altitude", type=_range(5, 500), default=100.0)
    p.add_argument("--operator-lat", type=_range(-90, 90))
    p.add_argument("--operator-lon", type=_range(-180, 180))
    p.add_argument("--fence-file")
    p.add_argument("--low-battery-pct", type=_range(0, 80), default=25.0)
    p.add_argument("--low-battery-action", choices=("rtl", "land", "none"), default="rtl")
    p.add_argument("--min-engage-alt", type=_range(2, 100), default=5.0)
    p.add_argument("--acquire-timeout", type=_range(1, 600), default=30.0)
    p.add_argument("--control-hz", type=_range(1, 20), default=5.0)
    p.add_argument("--status-hz", type=_range(0.2, 10), default=2.0)


def add_tls_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--tls-dir", default=os.environ.get("MOUSE_FOLLOW_TLS_DIR") or None,
                   help="where the generated certificate and key live (default ~/.mouse-follow/tls)")
    p.add_argument("--tls-cert", default=os.environ.get("MOUSE_FOLLOW_TLS_CERT") or None, help="use this certificate (PEM)")
    p.add_argument("--tls-key", default=os.environ.get("MOUSE_FOLLOW_TLS_KEY") or None,
                   help="and this private key (PEM, mode 0600)")
    p.add_argument("--tls-san", default="", help="extra names/IPs for a generated certificate, comma separated")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="follow", description="M.O.U.S.E. AI target following")
    sub = ap.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run", help="start following now")
    run.add_argument("--connection", required=True)
    run.add_argument("--mode", choices=("ground", "companion"), default="ground")
    add_session_args(run)
    srv = sub.add_parser("serve", help="onboard daemon with an authenticated control port")
    srv.add_argument("--connection", required=True)
    srv.add_argument("--listen", default="127.0.0.1:8765")
    add_tls_args(srv)
    fp = sub.add_parser("tls-fingerprint", help="print the control-port certificate's SHA-256 fingerprint")
    add_tls_args(fp)
    fp.add_argument("--listen", default="127.0.0.1:8765", help="names the certificate if it is created now")
    sub.add_parser("probe", help="print the installed detector runtimes and exit")
    px = sub.add_parser("px4-offboard-loss-hold",
                        help="set PX4 COM_OBL_RC_ACT to Hold (5) on a disarmed vehicle and read it back")
    px.add_argument("--connection", required=True)
    px.add_argument("--timeout", type=_range(2, 30), default=8.0)
    return ap


# Keys accepted from a control-port /start body, mapped to flags of `run`.
START_KEYS = {
    "camera": "--camera", "width": "--width", "heightPx": "--height-px", "fps": "--fps", "hfov": "--hfov",
    "vfov": "--vfov", "cameraPitch": "--camera-pitch", "cameraYaw": "--camera-yaw", "gimbal": "--gimbal",
    "detector": "--detector", "model": "--model", "labels": "--labels", "conf": "--conf", "imgsz": "--imgsz",
    "device": "--device", "targetClass": "--target-class", "targetId": "--target-id", "aim": "--aim",
    "standoff": "--standoff", "minStandoff": "--min-standoff", "followHeight": "--follow-height",
    "maxSpeed": "--max-speed", "lead": "--lead", "occlusionS": "--occlusion-s", "lostHoldS": "--lost-hold-s",
    "videoLostRtlS": "--video-lost-rtl-s",
    "searchS": "--search-s", "lostAction": "--lost-action", "searchYaw": "--search-yaw", "leashDistance": "--leash-distance",
    "leashAltitude": "--leash-altitude", "operatorLat": "--operator-lat", "operatorLon": "--operator-lon",
    "lowBatteryPct": "--low-battery-pct", "lowBatteryAction": "--low-battery-action",
    "minEngageAlt": "--min-engage-alt", "acquireTimeout": "--acquire-timeout", "simTarget": "--sim-target",
}


class _ArgError(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise _ArgError(message)


def args_from_start_body(body: dict, connection: str, model_dir: Optional[str]) -> argparse.Namespace:
    """Validated session args from a /start request (same checks as the CLI)."""
    argv = ["--connection", connection, "--mode", "companion"]
    body = dict(body)
    fence = body.pop("fence", None)
    if fence is not None:
        if not isinstance(fence, list) or len(fence) > 200:
            raise ValueError("fence must be a list of at most 200 zones")
        import tempfile

        fd, fence_path = tempfile.mkstemp(prefix="follow-fence-", suffix=".json")
        with os.fdopen(fd, "w") as f:
            json.dump(fence, f)
        load_zones(fence_path)  # validate now, not mid-flight
        argv += ["--fence-file", fence_path]
    for k, v in body.items():
        if k not in START_KEYS:
            raise ValueError(f"unknown start field: {k}")
        if v is None:
            continue
        if k in ("model", "labels"):
            # onboard files only, by name, from the model directory
            name = str(v)
            if not model_dir or "/" in name or "\\" in name or name.startswith("."):
                raise ValueError(f"{k} must be a file name in the onboard model directory")
            v = os.path.join(model_dir, name)
        if k == "simTarget" and not isinstance(v, str):
            v = json.dumps(v)
        argv += [START_KEYS[k], str(v)]
    p = _Parser(prog="start")
    p.add_argument("--connection")
    p.add_argument("--mode")
    add_session_args(p)
    try:
        return p.parse_args(argv)
    except _ArgError as e:
        raise ValueError(str(e)) from e


class Session:
    """One follow session over an open VehicleLink."""

    def __init__(self, args: argparse.Namespace, link, emit: Callable[[dict], None], clock=time.monotonic):
        self.args = args
        self.link = link
        self.emit = emit
        self.clock = clock
        self.ground = args.mode == "ground"
        self.stop_event = threading.Event()
        self.cmd_lock = threading.Lock()
        self.pending: List[dict] = []
        self.ctrl: Optional[FollowController] = None
        self.perception: Optional[Perception] = None
        self.source = None
        self.detector = None
        self.gimbal_kind = "none"
        self.last_status: dict = {"type": "status", "state": "starting"}
        self._last_gimbal_cmd = 0.0
        self._last_status_t = 0.0
        self._frames = 0
        self._fps_t0 = None

    # ----------------------------------------------------------- set-up

    def _setup(self) -> None:
        a = self.args
        validate_source(a.camera)
        if a.detector == "sim" and not a.sim_target:
            raise DetectorError("--sim-target is required with --detector sim")
        st = None
        deadline = self.clock() + 15.0
        while st is None and self.clock() < deadline:
            st = self.link.state()
            if st is None:
                time.sleep(0.1)
        if st is None:
            raise RuntimeError("no vehicle telemetry")
        # leash centre: operator position, else home
        if a.operator_lat is not None and a.operator_lon is not None:
            centre = (a.operator_lat, a.operator_lon)
        else:
            t_end = self.clock() + 5.0
            while self.link.home is None and self.clock() < t_end:
                time.sleep(0.1)
            if self.link.home is None:
                raise RuntimeError("no home position from the vehicle and no operator position for the leash")
            centre = self.link.home[:2]
        leash = Leash(centre[0], centre[1], a.leash_distance, a.leash_altitude, min_altitude_m=min(a.min_engage_alt, a.follow_height))
        zones = load_zones(a.fence_file)
        # gimbal capability
        if a.gimbal == "auto":
            time.sleep(1.5)  # GIMBAL_MANAGER_INFORMATION was requested on connect
            self.gimbal_kind = self.link.gimbal_kind
        else:
            self.gimbal_kind = a.gimbal
        self.link.gimbal_kind = self.gimbal_kind
        # PX4: offboard preconditions and the speed limit (scripts/companion/follow/vehicle_px4.py).
        px4 = getattr(self.link, "px4", None)
        extra = {}
        if px4 is not None:
            refusal, carrot_s = px4.preflight()
            if refusal:
                # With COM_OBL_RC_ACT the cause, the status carries what the
                # Tracking panel needs to offer setting it to Hold (owner decision 2026-12-08).
                raise Px4PreflightError(f"PX4: {refusal}", offboard_loss_fix(px4.params))
            extra["carrot_s"] = carrot_s
        cfg = FollowConfig(
            standoff_m=a.standoff, min_standoff_m=min(a.min_standoff, a.standoff), height_m=a.follow_height,
            max_speed_mps=a.max_speed, lead_s=a.lead, occlusion_s=a.occlusion_s, lost_hold_s=a.lost_hold_s,
            video_lost_rtl_s=a.video_lost_rtl_s,
            search_s=a.search_s, lost_action=a.lost_action, acquire_timeout_s=a.acquire_timeout,
            min_engage_alt_m=a.min_engage_alt, low_battery_pct=a.low_battery_pct,
            low_battery_action=a.low_battery_action, ground_mode=self.ground, search_yaw_deg=a.search_yaw,
            fixed_camera_pitch_deg=None if self.gimbal_kind != "none" else a.camera_pitch,
            **extra,
        )
        self.ctrl = FollowController(cfg, leash, zones)
        # camera + detector
        if a.camera in ("synthetic", "sim"):
            self.source = SyntheticSource(fps=a.fps, width=a.width or 1280, height=a.height_px or 720, clock=self.clock,
                                          stall_after=getattr(a, "sim_video_stall_after", None))
        else:
            self.source = open_source(a.camera, a.width, a.height_px, a.fps)
        w, h = self.source.size
        intr = CameraIntrinsics.from_fov(w or 1280, h or 720, a.hfov, a.vfov)
        self.intr = intr
        self.perception = Perception(intr, centre[0], centre[1], a.target_class, a.target_id,
                                     mount_pitch_deg=a.camera_pitch, mount_yaw_deg=a.camera_yaw, aim=a.aim,
                                     predict_horizon_s=max(5.0, a.occlusion_s))
        if a.detector == "sim":
            spec = SimTargetSpec.from_json(a.sim_target)
            world = SimWorld(spec, st.lat, st.lon, self.clock())
            self.sim_world = world
            self.detector = SimDetector(world, intr, self._camera_state)
        else:
            self.detector = create_detector(a.detector, a.model, a.labels, a.conf, 0.5, a.imgsz, a.device,
                                            a.replay, a.label_offset)

    def _gimbal_for_geo(self):
        return self.link.gimbal if self.gimbal_kind != "none" else None

    def _camera_state(self, t: float):
        pose = self.link.pose()
        if pose is None:
            return None
        r_nb = euler_to_matrix(pose.roll, pose.pitch, pose.yaw)
        h, _ = height_above_ground(pose.rel_alt, pose.rangefinder_m, r_nb)
        if h is None:
            return None
        r_nc = self.perception.camera_matrix(pose, self._gimbal_for_geo(), t)
        return pose.lat, pose.lon, h, r_nc

    # --------------------------------------------------------- commands

    def command(self, cmd: dict) -> dict:
        c = str(cmd.get("cmd", "")).lower()
        if c not in ("stop", "select"):
            raise ValueError("unknown command")
        if c == "select":
            if "trackId" in cmd:
                tid = int(cmd["trackId"])
                if not (1 <= tid <= 10**9):
                    raise ValueError("trackId out of range")
            else:
                x, y = float(cmd.get("x", -1)), float(cmd.get("y", -1))
                if not (0 <= x <= 1 and 0 <= y <= 1):
                    raise ValueError("x and y must be 0..1")
        with self.cmd_lock:
            self.pending.append(cmd)
        return {"success": True, "queued": c}

    def _apply_commands(self, now: float) -> None:
        with self.cmd_lock:
            cmds, self.pending = self.pending, []
        for cmd in cmds:
            c = cmd.get("cmd")
            if c == "stop":
                self._operator_stop(now)
            elif c == "select":
                if "trackId" in cmd:
                    ok = self.perception.select_track(int(cmd["trackId"]))
                else:
                    ok = self.perception.select_point(float(cmd["x"]), float(cmd["y"])) is not None
                self.emit({"type": "event", "event": "select", "ok": bool(ok)})
                # An operator command while the video is lost cancels the RTL timer (keeps hovering).
                if self.ctrl is not None and self.ctrl.cancel_video_rtl(now):
                    self.emit({"type": "event", "event": "video_lost_rtl_cancelled"})
                    self._publish(now, force=True)

    def _operator_stop(self, now: float) -> None:
        if self.ctrl is None or self.ctrl.terminal:
            return
        v = self.link.state()
        if self.ctrl.engaged and v is not None and v.mode == "GUIDED":
            # leave the vehicle holding where it is, in GUIDED
            for act in self.ctrl._hold_actions(now, v, None):
                self._execute(act, now)
        self.ctrl.stop(now, "operator")

    # ------------------------------------------------------------- loop

    def _execute(self, act, now: float) -> None:
        if act.kind == "position":
            self.link.position_target(act.lat, act.lon, act.alt, act.yaw)
        elif act.kind == "set_mode":
            self.link.set_mode(act.mode)
        elif act.kind == "speed":
            self.link.set_speed(act.speed)
        elif act.kind == "gimbal":
            if self.gimbal_kind != "none" and now - self._last_gimbal_cmd >= 0.25:
                self._last_gimbal_cmd = now
                self.link.point_gimbal(act.pitch_deg, act.yaw_deg)

    def status(self) -> dict:
        return dict(self.last_status)

    def _publish(self, now: float, force: bool = False) -> None:
        if not force and now - self._last_status_t < 1.0 / self.args.status_hz:
            return
        self._last_status_t = now
        s = {"type": "status", "mode": "ground" if self.ground else "companion"}
        if self.ctrl:
            s.update(self.ctrl.status())
        v = self.link.state()
        if v is not None:
            s["vehicle"] = {"lat": v.lat, "lon": v.lon, "relAlt": round(v.rel_alt, 2), "mode": v.mode,
                            "armed": v.armed, "battery": v.battery_pct, "headingDeg": round(math.degrees(v.yaw) % 360, 1)}
            tgt = s.get("target")
            if tgt:
                s["distanceToTargetM"] = round(horizontal_distance_m(v.lat, v.lon, tgt["lat"], tgt["lon"]), 2)
            if self.ctrl:
                s["distanceFromLeashCentreM"] = round(self.ctrl.leash.distance(v.lat, v.lon), 1)
        if self.source is not None:
            age = self.source.last_frame_age()
            s["camera"] = {"videoAgeS": None if age == float("inf") else round(age, 2),
                           "fps": round(self._fps(), 1), "kind": validate_source(self.args.camera)[0]}
        s["detector"] = getattr(self.detector, "name", None)
        s["gimbal"] = self.gimbal_kind
        if self.perception is not None:
            s["heightSource"] = self.perception.last_geo_source
            s["tracks"] = [t.as_dict(self.intr.width, self.intr.height) for t in list(self.perception.last_tracks)[:20]]
            s["lockedTrackId"] = self.perception.tracker.locked_id
            ident = self.perception.identity
            s["identity"] = {**ident, "rejectedBy": dict(ident["rejectedBy"])}
        if hasattr(self, "sim_world"):
            la, lo = self.sim_world.target_latlon(now)
            s["simTruth"] = {"lat": la, "lon": lo}
        self.last_status = s
        self.emit(s)

    def _fps(self) -> float:
        if self._fps_t0 is None:
            return 0.0
        dt = self.clock() - self._fps_t0
        return self._frames / dt if dt > 0 else 0.0

    def run(self) -> str:
        try:
            self._setup()
        except (CameraError, DetectorError, RuntimeError, ValueError, OSError) as e:
            self.last_status = {"type": "status", "state": "stopped", "reason": "setup_failed", "error": str(e)}
            fix = getattr(e, "fix", None)
            if fix:
                self.last_status["px4OffboardLoss"] = fix
            self.emit(self.last_status)
            return "setup_failed"
        period = 1.0 / self.args.control_hz
        next_ctrl = self.clock()
        prev_state = None
        try:
            while not self.stop_event.is_set():
                now = self.clock()
                self._apply_commands(now)
                fr = self.source.read()
                if fr is not None:
                    t_frame, img = fr
                    if self._fps_t0 is None:
                        self._fps_t0 = t_frame
                    self._frames += 1
                    dets = self.detector.detect(img, t_frame)
                    if img is not None:
                        for d in dets:
                            if d.feature is None:
                                d.feature = appearance_feature(img, d)
                    size = (img.shape[1], img.shape[0]) if img is not None else self.source.size
                    self.perception.process(t_frame, dets, size, self.link.pose(), self._gimbal_for_geo())
                if now >= next_ctrl:
                    next_ctrl = now + period
                    est = self.perception.estimate(now)
                    for act in self.ctrl.step(now, self.link.state(), est, self.source.last_frame_age()):
                        self._execute(act, now)
                changed = self.ctrl.state != prev_state
                prev_state = self.ctrl.state
                self._publish(now, force=changed)
                if self.ctrl.terminal:
                    break
                if isinstance(self.source, SyntheticSource):
                    time.sleep(min(period, self.source.period))
                elif fr is None:
                    time.sleep(0.005)
            if self.stop_event.is_set():
                self._operator_stop(self.clock())
        finally:
            px4 = getattr(self.link, "px4", None)
            if px4 is not None:
                px4.release()  # PX4 cannot hold in offboard without setpoints: Hold if still there
            self._publish(self.clock(), force=True)
            for closer in (getattr(self.detector, "close", None), getattr(self.source, "close", None)):
                try:
                    if closer:
                        closer()
                except Exception:  # noqa: BLE001
                    pass
        return self.ctrl.reason or self.ctrl.state


def _emit_stdout(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":"), default=str) + "\n")
    sys.stdout.flush()


def _stdin_reader(session: Session) -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            session.command(json.loads(line))
        except (ValueError, TypeError) as e:
            _emit_stdout({"type": "error", "error": f"bad command: {e}"})
    # stdin closed: the parent (server) went away -> stop following
    session.command({"cmd": "stop"})
    session.stop_event.set()


def _px4_offboard_loss_hold(args) -> int:
    """One-shot: COM_OBL_RC_ACT -> Hold while disarmed, read back (the Tracking panel's one click)."""
    from .vehicle import LINK_ID_FOLLOW, _import_mavutil, _mavlink_common
    from .vehicle_px4 import set_offboard_loss_hold

    try:
        mc = _mavlink_common()
        mavutil = _import_mavutil()
        mav = mc.open_mavlink(mavutil, mc.parse_connection(args.connection), link_id=LINK_ID_FOLLOW)
        mav.mav.srcSystem, mav.mav.srcComponent = 255, 190
        if mav.wait_heartbeat(timeout=args.timeout) is None:
            _emit_stdout({"success": False, "error": "no heartbeat from the vehicle"})
            return 2
        result = set_offboard_loss_hold(mav, time.monotonic, args.timeout)
    except Exception as e:  # noqa: BLE001 - reported to the server as JSON
        result = {"success": False, "error": str(e)}
    _emit_stdout(result)
    return 0 if result.get("success") else 1


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "probe":
        _emit_stdout({"type": "probe", "runtimes": installed_runtimes()})
        return 0
    if args.command == "tls-fingerprint":
        from .control_port import ControlPortError, tls_material

        try:
            _cert, _key, fp = tls_material(args, args.listen.rpartition(":")[0] or "127.0.0.1")
        except ControlPortError as e:
            _emit_stdout({"type": "error", "error": str(e)})
            return 2
        _emit_stdout({"type": "tls", "certSha256": fp, "cert": _cert})
        return 0
    if args.command == "px4-offboard-loss-hold":
        return _px4_offboard_loss_hold(args)
    from .vehicle import VehicleLink

    if args.command == "run":
        link = VehicleLink(args.connection, companion=args.mode == "companion")
        if not link.start():
            _emit_stdout({"type": "status", "state": "stopped", "reason": "no_heartbeat"})
            link.close()
            return 2
        session = Session(args, link, _emit_stdout)
        signal.signal(signal.SIGTERM, lambda *_: session.stop_event.set())
        signal.signal(signal.SIGINT, lambda *_: session.stop_event.set())
        threading.Thread(target=_stdin_reader, args=(session,), daemon=True).start()
        reason = session.run()
        time.sleep(0.3)  # let the last commands leave
        link.close()
        return 0 if reason not in ("setup_failed",) else 3

    # serve
    from .control_port import ControlPortError, check_token, make_server, serve_in_thread, server_context, tls_material

    host, _, port = args.listen.rpartition(":")
    host = (host or "127.0.0.1").strip("[]")
    try:
        token = check_token(os.environ.get("MOUSE_FOLLOW_TOKEN"))
        cert, key, fingerprint = tls_material(args, host)
        tls_ctx = server_context(cert, key)
    except ControlPortError as e:
        _emit_stdout({"type": "error", "error": str(e)})
        return 2
    link = VehicleLink(args.connection, companion=True)
    if not link.start(wait_s=60.0):
        _emit_stdout({"type": "error", "error": "no heartbeat from the vehicle"})
        return 2
    model_dir = os.environ.get("MOUSE_FOLLOW_MODEL_DIR")
    holder: Dict[str, Optional[Session]] = {"session": None}
    lock = threading.Lock()

    def handle(method: str, path: str, body: dict):
        with lock:
            s = holder["session"]
            running = s is not None and not s.stop_event.is_set() and (s.ctrl is None or not s.ctrl.terminal)
            if method == "GET" and path == "/status":
                return 200, {"success": True, "running": running, "status": s.status() if s else None}
            if method == "POST" and path == "/start":
                if running:
                    return 409, {"success": False, "error": "already following"}
                sargs = args_from_start_body(body, args.connection, model_dir)
                ns = Session(sargs, link, _emit_stdout)
                holder["session"] = ns
                threading.Thread(target=ns.run, name="follow-session", daemon=True).start()
                return 200, {"success": True}
            if method == "POST" and path == "/stop":
                if s is not None:
                    s.command({"cmd": "stop"})
                    s.stop_event.set()
                return 200, {"success": True}
            if method == "POST" and path == "/select":
                if not running:
                    return 409, {"success": False, "error": "not following"}
                return 200, s.command({"cmd": "select", **body})
            return 404, {"success": False, "error": "not found"}

    srv = make_server(host, int(port), token, handle, tls_ctx)
    serve_in_thread(srv)
    # The fingerprint is public (it identifies the certificate); the key and
    # the token are never printed.
    _emit_stdout({"type": "ready", "listen": f"{host}:{port}", "tls": {"certSha256": fingerprint, "cert": cert}})
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()
    s = holder["session"]
    if s is not None:
        s.command({"cmd": "stop"})
        s.stop_event.set()
        time.sleep(0.5)
    srv.shutdown()
    link.close()
    return 0
