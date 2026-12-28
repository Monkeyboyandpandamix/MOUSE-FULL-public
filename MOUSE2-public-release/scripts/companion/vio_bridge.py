#!/usr/bin/env python3
"""Companion-computer VIO bridge: any pose provider -> ArduPilot or PX4 external navigation.

Runs on the companion computer (Raspberry Pi / Jetson / ...) next to the
camera and sends the VIO pose to the flight controller, which fuses it in EKF3
when a source set uses ExternalNav (EK3_SRCn_POSXY/VELXY = 6) and VISO_TYPE > 0,
or (PX4) in EKF2 when EKF2_EV_CTRL enables vision fusion.

  python3 vio_bridge.py --connection /dev/ttyAMA0,921600 --provider t265
  python3 vio_bridge.py --connection udpout:127.0.0.1:14550 --provider mavlink --provider-arg udpin:0.0.0.0:14555
  python3 vio_bridge.py --connection tcp:127.0.0.1:5762 --provider udp-json --provider-arg 127.0.0.1:14600
  python3 vio_bridge.py --connection ... --provider replay --provider-arg flight.csv

Messages (verified against ArduPilot 4.7 GCS_Common.cpp):
  --message odometry (default): ODOMETRY, frame_id MAV_FRAME_LOCAL_FRD, child
      MAV_FRAME_BODY_FRD (the only frames ArduPilot accepts), body-frame
      velocity, reset_counter and quality (-1 failed, 0 unknown, 1-100).
  --message vpe: VISION_POSITION_ESTIMATE + VISION_SPEED_ESTIMATE (for
      MAVLink1 links; no quality field).
Also a 1 Hz HEARTBEAT as component 197 (MAV_COMP_ID_VISUAL_INERTIAL_ODOMETRY)
so the GCS can see the companion is there.

PX4 (detected from the flight controller's HEARTBEAT, autopilot 12), checked
against PX4 v1.18 mavlink_receiver.cpp handle_message_odometry and EKF2
ev_control.cpp / ev_pos_control.cpp:
  * ODOMETRY with frame_id MAV_FRAME_LOCAL_FRD -> POSE_FRAME_FRD (a frame whose
    heading is arbitrary, e.g. the camera's start heading): EKF2 rotates it into
    its own NED frame with a filtered attitude difference unless vision yaw is
    fused. child_frame_id MAV_FRAME_BODY_FRD -> VELOCITY_FRAME_BODY_FRD.
    estimator_type VIO -> the visual odometry topic. So the same frames as for
    ArduPilot are right for PX4.
  * VISION_POSITION_ESTIMATE is always taken as NED (north-aligned) by PX4, so
    --message vpe is refused on PX4: a camera frame is not north-aligned.
  * EKF2_EV_QMIN defaults to 0, which fuses any quality including -1 (failed):
    samples with quality -1 are therefore not sent to PX4 (EKF2 then times the
    vision source out instead of fusing a failed estimate).
  * PX4 stamps the sample with its own clock unless its timesync has converged;
    the bridge answers PX4's TIMESYNC requests (best effort, needs < 10 ms
    round trip) so time_usec can be translated. Without convergence PX4 uses the
    arrival time, and EKF2_EV_DELAY must cover the whole latency.

Behaviour: rate-limited to --rate-hz; velocity by finite difference when the
provider gives none; a position jump larger than --jump-m between consecutive
samples without a provider reset bumps reset_counter (so the EKF resets instead
of fusing a jump); samples with quality -1 are not sent with --message vpe.
"""
import argparse
import json
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from providers import PROVIDERS, Pose, available_providers, euler_to_quat, rotate_vec  # noqa: E402

MAV_FRAME_BODY_FRD = 12
MAV_FRAME_LOCAL_FRD = 20
MAV_ESTIMATOR_TYPE_VIO = 3
MAV_COMP_ID_VISUAL_INERTIAL_ODOMETRY = 197
MAV_TYPE_ONBOARD_CONTROLLER = 18
MAV_AUTOPILOT_INVALID = 8
MAV_STATE_ACTIVE = 4
MAV_AUTOPILOT_PX4 = 12


def timesync_reply(msg, now_ns):
    """(tc1, ts1) answering a TIMESYNC request (tc1 == 0), else None."""
    if int(getattr(msg, "tc1", 1)) != 0:
        return None
    return int(now_ns), int(msg.ts1)


def covariance21(pos_var, ang_var):
    """Upper-triangular 6x6 covariance with the given diagonal (indices 0,6,11 / 15,18,20)."""
    c = [0.0] * 21
    for i in (0, 6, 11):
        c[i] = pos_var
    for i in (15, 18, 20):
        c[i] = ang_var
    return c


class VisionSender:
    def __init__(self, mav, rate_hz=30.0, message="odometry", jump_m=1.0, ang_var=0.01, clock=time.monotonic):
        self.mav = mav
        self.min_period = 1.0 / max(1.0, rate_hz)
        self.message = message
        self.jump_m = jump_m
        self.ang_var = ang_var
        self.clock = clock
        self.t0 = clock()
        self.last_sent = None
        self.prev = None          # previous pose (for velocity and jump detection)
        self.prev_provider_reset = None
        self.own_resets = 0
        self.sent = 0
        self.skipped = 0
        self.px4 = False  # set once the flight controller's heartbeat says PX4

    def set_autopilot(self, autopilot):
        """Returns an error string when the configured message cannot be used with this autopilot."""
        self.px4 = int(autopilot) == MAV_AUTOPILOT_PX4
        if self.px4 and self.message == "vpe":
            return ("PX4 takes VISION_POSITION_ESTIMATE as north-aligned NED, which a camera frame is not: "
                    "use --message odometry (MAV_FRAME_LOCAL_FRD) with PX4")
        return None

    def time_usec(self):
        return int((self.clock() - self.t0) * 1e6)

    def process(self, pose: Pose):
        """Send one pose (if due). Returns True when something was sent."""
        vals = (pose.x, pose.y, pose.z, pose.roll, pose.pitch, pose.yaw)
        if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in vals):
            self.skipped += 1
            return False
        provider_reset = self.prev_provider_reset is not None and pose.reset_counter != self.prev_provider_reset
        self.prev_provider_reset = pose.reset_counter
        vel = (pose.vx, pose.vy, pose.vz)
        if self.prev is not None and not provider_reset:
            dt = pose.t - self.prev.t
            jump = math.dist((pose.x, pose.y, pose.z), (self.prev.x, self.prev.y, self.prev.z))
            if jump > self.jump_m and (dt <= 0 or jump / max(dt, 1e-3) > 20.0):
                self.own_resets += 1
                provider_reset = True
            elif None in vel and 0 < dt <= 0.5:
                vel = ((pose.x - self.prev.x) / dt, (pose.y - self.prev.y) / dt, (pose.z - self.prev.z) / dt)
        self.prev = pose
        if provider_reset or None in vel:
            vel = vel if None not in vel else None
        now = self.clock()
        if self.last_sent is not None and now - self.last_sent < self.min_period:
            return False
        if self.px4 and pose.quality < 0:
            self.skipped += 1  # EKF2_EV_QMIN = 0 would fuse a failed estimate
            return False
        reset = (pose.reset_counter + self.own_resets) % 256
        usec = self.time_usec()
        if self.message == "vpe":
            if pose.quality < 0:
                self.skipped += 1
                return False
            self.mav.mav.vision_position_estimate_send(usec, pose.x, pose.y, pose.z, pose.roll, pose.pitch, pose.yaw,
                                                       covariance21(pose.pos_var, self.ang_var), reset)
            if vel is not None:
                self.mav.mav.vision_speed_estimate_send(usec, vel[0], vel[1], vel[2], [0.05, 0, 0, 0, 0.05, 0, 0, 0, 0.05], reset)
        else:
            q = euler_to_quat(pose.roll, pose.pitch, pose.yaw)
            if vel is not None:
                qi = (q[0], -q[1], -q[2], -q[3])
                bv = rotate_vec(qi, vel)  # NED -> body FRD
                vcov = covariance21(0.05, 0.05)
            else:
                bv = (float("nan"),) * 3
                vcov = [float("nan")] + [0.0] * 20
            self.mav.mav.odometry_send(usec, MAV_FRAME_LOCAL_FRD, MAV_FRAME_BODY_FRD, pose.x, pose.y, pose.z, q,
                                       bv[0], bv[1], bv[2], float("nan"), float("nan"), float("nan"),
                                       covariance21(pose.pos_var, self.ang_var), vcov, reset,
                                       MAV_ESTIMATOR_TYPE_VIO, max(-1, min(100, int(pose.quality))))
        self.last_sent = now
        self.sent += 1
        return True


def run(args):
    from pymavlink import mavutil
    os.environ.setdefault("MAVLINK20", "1")
    mav = mavutil.mavlink_connection(args.connection, source_system=args.source_system,
                                     source_component=MAV_COMP_ID_VISUAL_INERTIAL_ODOMETRY, autoreconnect=True)
    provider_cls = PROVIDERS[args.provider]
    provider = provider_cls(args.provider_arg) if args.provider_arg is not None else provider_cls()
    sender = VisionSender(mav, rate_hz=args.rate_hz, message=args.message, jump_m=args.jump_m)
    last_hb = 0.0
    last_status = time.monotonic()
    autopilot_known = False
    print(json.dumps({"type": "ready", "provider": args.provider, "message": args.message}), flush=True)
    try:
        while True:
            now = time.monotonic()
            if now - last_hb >= 1.0:
                mav.mav.heartbeat_send(MAV_TYPE_ONBOARD_CONTROLLER, MAV_AUTOPILOT_INVALID, 0, 0, MAV_STATE_ACTIVE)
                last_hb = now
            try:
                pose = provider.read(timeout=0.01 if sender.px4 else 0.05)
            except EOFError:
                break
            if pose is not None:
                sender.process(pose)
            while True:  # drain the FC's traffic (and answer PX4's TIMESYNC)
                m = mav.recv_match(blocking=False)
                if m is None:
                    break
                t = m.get_type()
                if t == "HEARTBEAT" and not autopilot_known and m.get_srcComponent() == 1 \
                        and int(m.autopilot) != MAV_AUTOPILOT_INVALID:
                    autopilot_known = True
                    err = sender.set_autopilot(int(m.autopilot))
                    print(json.dumps({"type": "autopilot", "px4": sender.px4}), flush=True)
                    if err:
                        print(json.dumps({"type": "error", "error": err}), flush=True)
                        raise SystemExit(2)
                elif t == "TIMESYNC" and sender.px4 and args.timesync:
                    r = timesync_reply(m, sender.time_usec() * 1000)
                    if r is not None:
                        mav.mav.timesync_send(*r)
            if now - last_status >= 5.0:
                print(json.dumps({"type": "status", "sent": sender.sent, "skipped": sender.skipped,
                                  "resets": sender.own_resets}), flush=True)
                last_status = now
    finally:
        provider.close()
    print(json.dumps({"type": "done", "sent": sender.sent, "skipped": sender.skipped}), flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--connection", help="MAVLink connection to the flight controller (pymavlink string)")
    p.add_argument("--provider", choices=sorted(PROVIDERS), default="t265")
    p.add_argument("--provider-arg", default=None, help="provider argument (file, bind address, connection)")
    p.add_argument("--message", choices=["odometry", "vpe"], default="odometry")
    p.add_argument("--rate-hz", type=float, default=30.0)
    p.add_argument("--jump-m", type=float, default=1.0)
    p.add_argument("--source-system", type=int, default=1, help="the flight controller's system id")
    p.add_argument("--no-timesync", dest="timesync", action="store_false",
                   help="do not answer PX4's TIMESYNC requests (PX4 then stamps samples on arrival)")
    p.add_argument("--list-providers", action="store_true")
    args = p.parse_args()
    if args.list_providers:
        print(json.dumps({"available": available_providers(), "all": sorted(PROVIDERS)}))
        return
    if not args.connection:
        p.error("--connection is required")
    run(args)


if __name__ == "__main__":
    main()
