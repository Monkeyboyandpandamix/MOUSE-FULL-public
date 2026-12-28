# AI target following (people and vehicles)

`scripts/companion/follow/` makes the vehicle follow a person or a vehicle
seen by its camera, keeps the target in the picture, and stays inside an
operator leash and the drone's geofence. It runs:

- **onboard** on a companion computer (Raspberry Pi, Jetson, any Linux SBC):
  preferred, because it keeps working if the ground link drops; or
- **on the ground station**, spawned by the server, as a fallback. It stops
  when the MAVLink link is lost and leaves the vehicle to its own failsafes;
  on video loss it hovers and returns after a delay (below), as onboard.

**Status: verified in ArduCopter SITL and PX4 v1.18 SITL (SIH quad) with a simulated target only.** No real
camera, detection model, gimbal or airframe has flown it. The server refuses
to start it on anything but a simulator on 127.0.0.1 until the owner sets
`MOUSE_ENABLE_AI_FOLLOW=1` (see *Before the first real flight*).

## How it works

```
camera -> detector -> tracker (stable IDs, occlusion prediction)
       -> geolocation (pixel + camera model + gimbal/vehicle attitude + height)
       -> target estimator (position, velocity)
       -> controller: GUIDED position setpoint behind the target, yaw/gimbal toward it
       -> leash + geofence clamp -> SET_POSITION_TARGET_GLOBAL_INT
```

- **Control**: ArduCopter GUIDED mode, position-only
  `SET_POSITION_TARGET_GLOBAL_INT` with yaw (ArduCopter 4.7
  `ModeGuided::set_destination`). Position-only was chosen over
  position+velocity because the flight controller integrates a velocity target
  forward for up to `GUID_TIMEOUT` (3 s) after the last message, so a lost link
  could carry the vehicle past the leash. With a position target the vehicle
  stops at the last setpoint, which was already checked. Speed is capped with
  `MAV_CMD_DO_CHANGE_SPEED` and by keeping the setpoint at most
  `max speed x 2.5 s` ahead of the vehicle. `FOLLOW` mode (23) was not used: it
  needs the target to be a separate MAVLink system (`FOLL_SYSID`) and computes
  the setpoint inside the flight controller, where this program could not
  guarantee the leash and geofence.
- **Standoff**: behind a moving target (opposite its velocity), on the current
  bearing for a stationary one; altitude = follow height (above home).
- **Keeping the target in frame**: the vehicle always yaws to face the target.
  With a gimbal, its pitch is set to look at the target
  (`MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW`, or `MAV_CMD_DO_MOUNT_CONTROL` for a
  legacy mount). With a fixed camera the standoff distance is set from the
  camera tilt (`height / tan(tilt)`) so the target sits at the image centre.
- **Occlusion**: the tracker and estimator predict through short gaps
  (`--occlusion-s`, default 1.5 s); a track that reappears there is re-locked
  only if it passes the identity rule below.

## Lost target: hover and wait for the same target (owner decision 2026-12-07)

When the target has not been seen for longer than the occlusion time the
vehicle **hovers where it is and keeps looking**; it follows again when the
*same* target is visible again. It does not RTL.

- **How it holds**: GUIDED, position-only setpoint at the point where the
  target was lost, re-sent every control step. Not LOITER: in ArduCopter 4.7 a
  GUIDED position target has no timeout (`ModeGuided::pos_control_run` only
  stops a yaw *rate* after `GUID_TIMEOUT`), yaw can still be commanded (LOITER
  takes yaw from the sticks), and resuming needs no mode change, so any mode
  other than GUIDED still means "the pilot took over".
- **What it does while hovering**: only turns. For `--lost-hold-s` (5 s) it
  faces the last known / predicted target position (the prediction stops 5 s
  after the last sighting, so it does not run away), then sweeps yaw
  +/- `--search-yaw` (60 degrees, 8 s period) around that bearing; a gimbal is
  pitched at that point. It never translates toward the target and does no
  search pattern, so it stays inside the leash and the geofence (the hold
  point is the vehicle's position, which every earlier setpoint kept inside
  both).
- **At the leash**: it holds at the leash edge (`leash_limit`) while the
  target is visible beyond it, and hovers there when the target is lost.
- **What ends a hover**: the target re-acquired (following resumes), pilot
  mode change, disarm, low battery (`--low-battery-pct`, RTL or LAND; hover
  refuses `--low-battery-action none`), MAVLink link loss, operator stop
  (holds in GUIDED), operator RTL / Land from the Tracking panel, and video
  loss (hover, then RTL after `--video-lost-rtl-s`, below). The geofence
  enforcer on the server still preempts it. There is no hover time-out:
  **a long hover is bounded by the battery**, so the battery failsafe (this
  program's low-battery action and the flight controller's own `BATT_FS_*`)
  must be configured. With no battery telemetry only the flight controller's
  failsafe can end it.
- The previous behaviour (`lostAction` `rtl`, `land`, `loiter`, `hold` after
  `searchS` of yaw sweep) is still available when chosen explicitly; the
  default is `hover`.

## Video lost: hover, RTL after 5 minutes (owner decision 2026-12-08)

When the camera feed stops (no frame for 2 s) while the program is flying the
vehicle, in ground and companion mode alike:

- the vehicle **hovers** exactly as for a lost target (GUIDED / Offboard
  position hold at the point where it was, re-sent every step);
- a timer starts: after `--video-lost-rtl-s` (`videoLostRtlS` in the start
  request; default **300 s**, 5-3600 s) the program commands **RTL**
  (state `returning`, reason `video_lost_rtl`), whatever `lostAction` is;
- the timer is cancelled by: the **video returning** (the program goes back
  to looking for the target; a new loss starts a new full timer), a **pilot
  mode change** (`pilot_override`, the program stops commanding), the
  operator's **Stop / Return to launch / Land** in the Tracking panel (the
  program is stopped first), and an operator **target selection**
  (`/api/follow/select`: the vehicle keeps hovering with no RTL at the end;
  the hover is then bounded by the battery like a lost-target hover);
- low battery is unchanged: `--low-battery-pct` still commands RTL / LAND at
  once, and the flight controller's own failsafes still apply.

The status carries `videoLost {forS, rtlAfterS, rtlInS, rtlCancelled}`; the
Tracking panel shows "Video lost — hovering, RTL in m:ss". Before, ground mode
stopped (holding, nothing more) and companion mode returned after
`--lost-hold-s` (5 s).

A program that never engaged (still `acquiring`) in ground mode still just
stops on video loss: it has not commanded the vehicle.

### Re-acquisition rule (same target, not any object of the class)

Once the target has not been measured for 0.5 s, a track is taken as the
target again (a new track, or the tracker re-attaching the old track id after
the gap) only if **all** of these hold (`perception.py`):

1. same category (person / vehicle);
2. confirmed: seen in at least 3 frames and visible now;
3. position: its ground position is within a gate around the path from the
   last estimate to the (5 s bounded) prediction, radius
   `min(cap, 6 m + speed x time lost)`, speed = max(3 m/s person |
   15 m/s vehicle, 1.5 x the target's speed), cap 30 m person | 80 m vehicle;
4. size: when known, its physical height (box height x slant range /
   focal length / cos(depression)) is 0.65-1.55 x the target's;
5. appearance: when the camera gives pixels, the colour histogram of the box
   has a Bhattacharyya similarity >= 0.75 with the target's (learned while it
   was tracked).

The nearest passing candidate wins; every rejection is counted in the status
(`identity.rejected`, `identity.lastReject`). So a different person walking
into view is not followed: not if they are far from where the target was,
nor, near it, if they look or measure differently. Limits: two people of the
same size and similar clothes near the place where the target was lost can be
confused (there is no re-identification network), and a target that comes
back more than 30 m (person) / 80 m (vehicle) from where it was lost is not
re-acquired automatically. The operator can always pick a track by hand
(`/api/follow/select`), which overrides the rule.

## States

| State | Meaning | Vehicle |
|---|---|---|
| `acquiring` | waiting for a target | not commanded |
| `following` | locked and following | GUIDED setpoints |
| `leash_limit` | target beyond the leash | held at the leash boundary, still facing the target |
| `geofence_hold` | the setpoint or the path to it would cross a zone | holds where it is |
| `target_lost` | not seen for longer than the occlusion time (reason `occluded`), or the video is lost (reason `video_lost`) | hovers in GUIDED, facing where it was (`--lost-hold-s`, 5 s); with video lost, RTL after `--video-lost-rtl-s` (300 s) |
| `searching` | still lost (reason `hovering`) | keeps hovering, yaw sweep +/-60 degrees around that bearing, until the same target is seen (no time-out) |
| `returning` | low battery, video lost for `--video-lost-rtl-s`, or an explicitly chosen lost action | `RTL` (or `LAND`) commanded; the program ends |
| `stopped` | ended: `operator`, `pilot_override`, `disarmed`, `link_lost`, `video_lost` (ground mode, before engaging), `low_battery`, `no_target`, `not_airborne`, `setup_failed`, ... | not commanded |

Never: take off (it refuses to start below `--min-engage-alt`, 5 m, or
disarmed), start from AUTO/RTL/LAND or a manual-throttle mode (allowed:
GUIDED, LOITER, POSHOLD, BRAKE, ALT_HOLD), or command anything after the pilot
changes mode: any mode other than GUIDED while following ends it at once
(`pilot_override`). An operator stop leaves the vehicle holding in GUIDED.

## Leash and geofence

- Leash: a cylinder around the operator position (`operatorLat/Lon`) or, if
  not given, home. Defaults 300 m horizontally and 100 m above home; the
  altitude may not exceed `MOUSE_MAX_TAKEOFF_ALT_M` (120 m). No setpoint is
  ever sent outside it (5 m margin).
- Geofence: when the start request names a `droneId`, the drone's zones (the
  same zones the server enforcer uses) go to the program, which refuses
  setpoints inside exclusion zones or outside inclusion zones, checking the
  straight path too. The server enforcer still runs and, when it acts, stops
  the follow program first.

## Supported equipment (detected at run time)

| Part | Supported |
|---|---|
| Camera | USB/UVC (`0`, `/dev/video0`), RTSP/HTTP/UDP/RTP/SRT streams, GStreamer pipelines ending in `appsink` (`gst:libcamerasrc ! video/x-raw,width=1280,height=720 ! videoconvert ! appsink` for a Pi CSI camera, `gst:nvarguscamerasrc ! nvvidconv ! video/x-raw,format=BGRx ! videoconvert ! appsink` for a Jetson CSI camera). Other GStreamer sinks are refused. |
| Detector | chosen by the model file and what is installed: `.pt`, `.engine` (TensorRT), `*_openvino_model/` -> Ultralytics; `.onnx` -> ONNX Runtime (TensorRT/CUDA/CoreML/CPU providers), else OpenCV DNN, else Ultralytics; `.tflite` -> tflite_runtime / TensorFlow Lite, with the Edge TPU delegate for `*_edgetpu.tflite` (SSD or YOLO outputs). YOLOv5/v8/v11 output layouts are decoded. No model is downloaded automatically. |
| Classes | COCO names by default (`--labels` for others). Targets: `person`, `vehicle` (car, truck, bus, motorcycle, bicycle, boat, train) or `any`. |
| Gimbal | MAVLink gimbal manager v2 (detected from `GIMBAL_MANAGER_INFORMATION` / `GIMBAL_DEVICE_ATTITUDE_STATUS`), legacy mount (`MOUNT_STATUS`), or none (fixed camera: `--camera-pitch`). |
| Height | downward rangefinder (`DISTANCE_SENSOR`, tilt-corrected) when in range, else height above home (assumes flat ground at home elevation). |
| Autopilot | ArduCopter (any multirotor/heli frame) or PX4 multicopter (offboard; see [PX4](#px4)). Detected from the heartbeat. ArduPlane and fixed-wing PX4 are not supported. |

`python3 scripts/companion/follow probe` lists the runtimes found.

## PX4

On PX4 the same program flies **Offboard** mode with position-only
`SET_POSITION_TARGET_GLOBAL_INT` (+ yaw). The controller, leash, geofence,
lost-target behaviour and stop conditions are the same as on ArduCopter; only
the link to the vehicle differs (`scripts/companion/follow/vehicle_px4.py`,
checked against PX4 v1.18 source; the reasons are in its header).

- **Why not PX4's Follow Target mode:** it computes the vehicle's position
  inside the flight controller from the reported target (its own filter and
  `FLW_TGT_*` parameters), so the program could not keep it inside the leash
  or out of a zone. In Offboard the vehicle flies to a point the program has
  already checked.
- **Mode names:** GUIDED = Offboard, LOITER = Hold, POSHOLD = Position,
  ALT_HOLD = Altitude, RTL = Return, LAND = Land. Start from Hold, Position,
  Altitude or Offboard; any other mode while following stops it
  (`pilot_override`).
- **Required PX4 settings, checked before it starts (refused otherwise):**
  - `COM_OBL_RC_ACT` (what PX4 does when Offboard setpoints stop, after
    `COM_OF_LOSS_T`, 1 s by default) must be **Hold (5), Land (4) or Return (3)**.
    PX4's default, 0 (Position mode), and Altitude/Stabilized rely on a pilot on
    the sticks; Terminate/Disarm drop the vehicle. It is never changed
    silently. **Owner decision 2026-12-08:** when follow is refused for it,
    the Tracking panel offers **"Set COM_OBL_RC_ACT to Hold"** (System
    Settings permission, command lease). That one click runs
    `follow px4-offboard-loss-hold`, which writes 5 only if the vehicle's
    heartbeat says PX4 and **disarmed**, as an INT32 parameter (PX4 rejects a
    REAL32 write to an INT32 parameter), then reads it back with
    `PARAM_REQUEST_READ`; anything but 5 is reported as a failure. Hold = 5 is
    PX4 v1.18's `commander_params.yaml` ("5: Hold mode") and
    `failsafe.h` (`offboard_loss_failsafe_mode::Hold_mode = 5`). Then follow
    can be started again. The refusal's status carries
    `px4OffboardLoss {param, current, currentName, fixValue: 5}`.
  - `MAV_FWDEXTSP = 1` (PX4 ignores external setpoints otherwise; 1 is PX4's
    default).
- **Speed:** PX4 does not apply `MAV_CMD_DO_CHANGE_SPEED` in Offboard and
  flies a position setpoint at `MPC_XY_P` x distance (capped by
  `MPC_XY_VEL_MAX`), so the program keeps the setpoint at most
  max speed / `MPC_XY_P` metres ahead of the vehicle.
- **Altitude:** setpoints use `MAV_FRAME_GLOBAL_INT` (AMSL = home + follow
  height). The relative-altitude frame is not used: PX4 v1.18 converts it
  correctly only when home and the EKF origin are at the same height.
- **When following ends** (operator stop, lost-target end, error) and the
  vehicle is still in Offboard, it is switched to **Hold**, because PX4 cannot
  hold in Offboard without a setpoint stream (ArduCopter stays in GUIDED). If
  the program or its link dies, PX4's `COM_OBL_RC_ACT` acts.
- **Gimbal:** control is claimed with `MAV_CMD_DO_GIMBAL_MANAGER_CONFIGURE`
  (PX4 accepts pitch/yaw only from the primary controller) and released at
  the end. Not exercised in SITL (SIH has no gimbal).

## Install onboard

Raspberry Pi 4/5 (64-bit Raspberry Pi OS):

```bash
sudo apt install python3-opencv python3-numpy python3-picamera2 gstreamer1.0-libcamera
pip install pymavlink onnxruntime        # or: tflite-runtime (+ Edge TPU runtime), or ultralytics
```

Jetson (JetPack 6): use the JetPack OpenCV (GStreamer enabled) and
`pip install pymavlink ultralytics` (export the model to `.engine` on the Jetson
itself), or `onnxruntime-gpu` from NVIDIA's wheel index.

Copy `scripts/companion/` and `scripts/mavlink_common.py` to the companion,
put the model in a directory, and run the daemon (systemd recommended):

```bash
export MOUSE_FOLLOW_TOKEN=<random, 24+ characters>     # e.g. openssl rand -hex 24
export MOUSE_FOLLOW_MODEL_DIR=/opt/mouse/models
python3 scripts/companion/follow serve --connection /dev/ttyAMA0,921600 --listen 10.0.0.2:8765
```

It refuses to start without a token, binds to 127.0.0.1 by default, accepts
model and label files only by name from `MOUSE_FOLLOW_MODEL_DIR`, and checks
every start request with the same limits as the command line. Put the port on
the vehicle's private network or VPN only.

### Control-port TLS

The control port serves **HTTPS only** (Python `ssl`, TLS 1.2 minimum); a
plain-HTTP request fails the handshake and never reaches the handler. The
bearer token is still required and compared in constant time.

1. Certificate. On first run the daemon creates a self-signed certificate
   (ECDSA P-256, 825 days) with the `openssl` command in `--tls-dir`
   (`MOUSE_FOLLOW_TLS_DIR`, default `~/.mouse-follow/tls`; directory 0700,
   key 0600). Its names are 127.0.0.1, ::1, localhost and the `--listen`
   address, plus `--tls-san name1,name2`. If `openssl` is not installed it
   stops with a clear error; then install it or supply your own certificate
   with `--tls-cert` / `--tls-key` (`MOUSE_FOLLOW_TLS_CERT` / `_KEY`; the key
   must not be readable by group/others).
2. Fingerprint. The daemon prints its certificate's SHA-256 fingerprint
   (never the key or the token) in its `ready` line, and on demand:

   ```bash
   python3 scripts/companion/follow tls-fingerprint --listen 10.0.0.2:8765
   # {"type":"tls","certSha256":"3A:91:...:C4","cert":"/home/pi/.mouse-follow/tls/follow-cert.pem"}
   # same value: openssl x509 -in ~/.mouse-follow/tls/follow-cert.pem -noout -fingerprint -sha256
   ```

   Read it on the companion (console/SSH) and copy it to the ground server
   over a channel you trust; do not take it from the network you are
   protecting.
3. Ground server:

   ```bash
   MOUSE_FOLLOW_COMPANION_URL=https://10.0.0.2:8765
   MOUSE_FOLLOW_COMPANION_CERT_SHA256=3A:91:...:C4     # colons optional
   # or, instead of / in addition to the pin, a CA (or the certificate itself):
   # MOUSE_FOLLOW_COMPANION_CA=/etc/mouse/follow-companion.pem   (normal chain + host-name checks)
   MOUSE_FOLLOW_TOKEN=<same token>
   ```

   The server opens the TLS connection, checks the pin / CA, and only then
   sends the request with the token, so a wrong certificate never sees the
   token. It refuses `https://` without a pin or CA, and `http://` to anything
   but `127.0.0.1` / `[::1]` (SITL and development only). Regenerating the
   certificate (delete the two files) changes the fingerprint: update the
   server.

## Ground-station mode

The server spawns `python3 scripts/companion/follow run ...` on the link given
in the start request. That link must not be the drone's exclusive command link
(serial, TCP, UDP listener); use a second mavlink-router/MAVProxy output, as
for telemetry streams. The model must be in `MOUSE_FOLLOW_MODEL_DIR`
(default `DATA_DIR/models`).

## API

All need a session; writes need `flight_control`, status needs `view_telemetry`.

- `POST /api/follow/start` `{mode, connectionString, droneId?, camera:{source, hfovDeg, vfovDeg?, pitchDeg, gimbal}, detector:{backend, model, confidence}, target:{class, trackId?}, standoffM, heightM, maxSpeedMps, leash:{maxDistanceM, maxAltitudeM, operatorLat?, operatorLon?}, lostTimeoutS, lostHoldS, searchS, lostAction, videoLostRtlS}` (`videoLostRtlS` 300 s by default; `lostAction` `hover` by default; `searchS` only applies to the other lost actions). Honors the command lease (409 when another user holds it) and takes it on success. Refused (403) by the interlock unless the link is a local simulator or `MOUSE_ENABLE_AI_FOLLOW=1`.
- `POST /api/follow/stop` `{mode, connectionString}`: always allowed with `flight_control`, lease or not.
- `POST /api/follow/select` `{mode, connectionString, trackId}` or `{..., x, y}` (normalized image point). While the video is lost it also cancels the video-lost RTL timer.
- `POST /api/follow/px4-offboard-loss-hold` `{connectionString}`: PX4 only, disarmed only: `COM_OBL_RC_ACT` -> 5 (Hold), read back. Needs `system_settings` (a parameter write, like `/api/mavlink/params`) and honors the command lease. 200 `{success, previous, value}`; 409 when the program refused (armed, not PX4, read-back not 5) or follow is running on that link.
- `GET /api/follow/status`; live updates over the WebSocket as `follow_status`.

The Tracking panel starts/stops it, shows its state (following, "Target lost
— hovering, looking for it", leash limit, pilot override, ...) and the
program's own tracks to pick from. While it hovers for a lost target the panel
says how long, that the hover is limited by the battery, how many other
objects were ignored, and offers **Stop following** (hold in GUIDED),
**Return to launch** and **Land** (`flight_control`; RTL/Land go through
`/api/commands/dispatch` to the selected drone after stopping the follow
program).
The browser's own detector (TF.js) is unchanged and only used for the
on-screen overlay; "Follow" on a locked browser box sends its image point to
the follow program, which only matches when the browser shows the same camera.

## Verification

- Python unit tests (`tests/python/test_follow_*.py`): geolocation math
  (fixed and stabilized cameras, earth/vehicle-frame gimbal yaw, projection
  round trips, rangefinder tilt), estimator, tracker, YOLO decoding, backend
  selection, camera-source validation, leash/geofence, every state transition
  (including the lost-target hover and every stop that ends it), the
  re-acquisition rule (`test_follow_reacquire.py`: same target returning,
  different clothes, look-alike far away, different size, other class, track
  id re-attached to someone else), control-port TLS and authentication
  (plain HTTP refused, bad token, generated certificate, key permissions), and
  a closed-loop kinematic simulation.
- TLS client (`tests/critical/followCompanionTls.test.ts`, local HTTPS
  server): right fingerprint accepted, wrong fingerprint refused before the
  token is sent, CA file accepted / wrong CA refused, https without a pin and
  http to a non-loopback host refused.
- Route tests (`tests/critical/followRoutes.test.ts`): permissions, validation,
  interlock, lease, argv and stdin plumbing.
- SITL (`tests/sitl/test_sitl_follow.py`, ArduCopter SITL, simulated walking
  target projected through the camera model): see the results in
  `AUDIT_PROGRESS.md` (FOLLOW-1, FOLLOW-2). Lost-target scenario (60 m
  leash): the vehicle hovered 45-48 s with 0.01-0.03 m horizontal drift and
  no altitude change, ignored a differently dressed person near the lost
  point and a look-alike far from it, and resumed on the returning target.
- PX4 SITL (`tests/sitl/test_sitl_px4_follow.py`, PX4 v1.18 SIH quad): see
  `AUDIT_PROGRESS.md` (FOLLOW-PX4). PX4 flies an Offboard position setpoint
  without smoothing: while the vehicle swung round behind a target walking
  across the camera it tilted up to ~38 degrees and the fixed camera lost the
  target for about a second at a time. Prefer a gimbal on PX4; with a fixed
  camera keep `maxSpeedMps` low.

- Video loss (owner decision 2026-12-08), `tests/sitl/test_sitl_follow_video_loss.py`
  (ArduCopter SITL, ground mode, simulated camera stalled after 45 s,
  `--video-lost-rtl-s 20`): the vehicle hovered in GUIDED (max drift 0.87 m,
  no height change), the status counted down from 20.0 to 1.8 s, and RTL was
  commanded 20.09 s after the loss; a pilot switch to BRAKE during the
  countdown stopped follow (`pilot_override`), and nothing took control
  back. Python tests: `VideoLostTimerTest` in `test_follow_controller.py`.
  Onboard (companion) mode was not run in SITL.
- PX4 `COM_OBL_RC_ACT` one-click Hold, `tests/sitl/test_sitl_px4_offboard_loss_hold.py`
  (PX4 SIH, instance 3): follow refused with the fix offered (current 0,
  Position mode); the server's setter wrote 5 and read it back (PX4's
  `param show` agreed); follow then got past the preflight; with the vehicle
  armed the setter refused and changed nothing.

## Before the first real flight

1. Run it in SITL with your parameters (`tests/sitl/README.md`).
2. Bench-test the camera and model: `follow run --mode companion` on the
   ground with the vehicle disarmed shows the tracks and target estimate in
   its status output; check the geolocated position against a known point.
   Calibrate `--hfov`/`--vfov` and `--camera-pitch` (a 5 degree tilt error at
   15 m height and 20 m range is a ~4 m position error).
3. First flights: small leash (e.g. 50 m), low speed (`maxSpeedMps` 3), a
   pilot on the transmitter ready to change mode, which stops following at once.
4. Then set `MOUSE_ENABLE_AI_FOLLOW=1` on the server.
