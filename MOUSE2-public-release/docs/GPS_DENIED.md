# GPS-denied navigation (operators)

Without GPS, the **flight controller** keeps flying on another position source
if one is fitted and configured. M.O.U.S.E. detects what is fitted, configures
ArduPilot's EKF3 for it, installs an on-board switcher, and shows what the
vehicle is actually navigating on. The browser's own "estimated position" and
breadcrumbs on the map are **display only**: nothing from them is sent to the
vehicle.

ArduPilot (EKF3) and PX4 (EKF2, v1.18 checked). The two work differently: see
[PX4](#px4-ekf2) below.

## Supported sensor combinations

| Fitted | Source set 1 | Source set 2 | Source set 3 | Without GPS |
|---|---|---|---|---|
| Optical flow + downward rangefinder | GPS | optical flow (velocity), baro height | same as 2 | holds position on flow (drifts slowly; low altitude, textured ground, light) |
| Companion-computer VIO (any camera, see below) | GPS | ExtNav position + velocity | same as 2 | holds position on VIO |
| Both | GPS | ExtNav | optical flow | ExtNav; set 3 is the backup (RC switch or GCS) |
| Neither | — | — | — | **refused**: the vehicle cannot hold position without GPS. Only the EKF failsafe is set so it lands rather than drifts |
| No GPS at all | the non-GPS source | — | — | no switching needed; set an EKF origin before position modes |

Optical flow without a working downward rangefinder is treated as not usable.
Values were checked against ArduPilot 4.7 source (`shared/gpsDenied.ts` lists the files).

## Setup

1. Fit and wire the sensors; set their driver parameters (e.g. `FLOW_TYPE`,
   `RNGFNDn_TYPE` with `RNGFNDn_ORIENT = 25`, `VISO_TYPE` for VIO) and run the
   ArduPilot optical-flow calibration (`FLOW_FXSCALER/FYSCALER`).
2. GPS-Denied Navigation panel → **Detect sensors**: lists what is configured
   and what is actually sending data (needs `system_settings`).
3. **Preview setup** shows every parameter change. **Apply (disarmed)** writes
   them (refused while armed), uploads the on-board switcher
   (`scripts/ardupilot/mouse_gps_denied.lua`) by MAVFTP and sets `SCR_ENABLE = 1`.
   If MAVFTP is not available, download it from `GET /api/gps-denied/onboard-script`
   and copy it to `APM/scripts/` on the SD card.
4. Reboot the flight controller, then **Detect sensors** again: the switcher
   reports "source set 1" and its `GDN_*` parameters exist. The reboot is
   required, not optional: EKF3 sets up its external-navigation input only at
   boot, so without it the vehicle switches to ExtNav and has no position
   (found in SITL: the EKF failsafe landed it).
5. Test on the ground before flying: disable or cover the GPS and watch the
   navigation source change.

API: `GET /api/gps-denied/capability`, `POST /api/gps-denied/configure`
(`dryRun` defaults to true; `failsafeOnly`), `POST /api/gps-denied/source-set`
(`flight_control`), and the command `ekf_source_set` (`{ set: 1|2|3 }`, also
the terminal preset `mavlink_shell 'ekf source set N'`).

## What happens when GPS is lost

1. **On board (works without the ground link):** the switcher sees no 3D fix,
   too few satellites (`GDN_SATS`, 6) or poor speed accuracy (`GDN_SACC`, 1 m/s)
   for 1 s (`GDN_VOTES`), checks the non-GPS source is healthy (flow quality ≥
   `GDN_FLOW_Q` with rangefinder data, or visual odometry healthy) and switches to
   source set 2 (`GDN_SET`). It switches back to set 1 after GPS has been good
   for 10 s (`GDN_RET`). Messages start with `GDN:`. A pilot's RC source switch
   (`RCx_OPTION = 90`) or a GCS command overrides it for 30 s.
2. **Server fallback:** the server's telemetry stream does the same with
   `MAV_CMD_SET_EKF_SOURCE_SET` when the on-board switcher is not reporting
   (disable with `MOUSE_GPS_DENIED_AUTO_SWITCH=0`). It needs the link.
3. **Operators** get a notification for GPS lost / restored, each switch, a
   refused switch, and the EKF losing its position estimate. The panel shows the
   FC's navigation source (GPS / non-GPS / **no position estimate**).
4. **If nothing usable is fitted, or the non-GPS source fails:** nothing is
   switched; ArduPilot's EKF failsafe (`FS_EKF_ACTION = 1`, threshold
   `FS_EKF_THRESH = 0.8`, both set by the setup) lands the vehicle when it loses
   its position estimate in a mode that needs one. In AltHold/Stabilize the
   pilot keeps control and the vehicle drifts with the wind.

## Companion-computer VIO bridge

`scripts/companion/vio_bridge.py` runs on the companion computer and sends the
VIO pose to the flight controller as `ODOMETRY` (default; carries quality) or
`VISION_POSITION_ESTIMATE` + `VISION_SPEED_ESTIMATE` (`--message vpe`), with
reset handling, at `--rate-hz` (30). Providers: `t265` (Intel RealSense via
pyrealsense2), `mavlink` (ODOMETRY/VISION_POSITION_ESTIMATE from mavros,
OpenVINS, VINS-Fusion, ModalAI, ...), `udp-json` (one JSON pose per datagram,
for any vendor SDK) and `replay` (CSV). Add a camera by subclassing
`PoseProvider` in `scripts/companion/providers.py`.

```bash
python3 scripts/companion/vio_bridge.py --connection /dev/serial0,921600 --provider t265
```

Set `VISO_TYPE = 2` (or 3 for VOXL) so ArduPilot aligns the camera's yaw and
handles resets; with `VISO_TYPE = 1` the setup uses the compass for yaw.

## PX4 (EKF2)

PX4 has no source sets and nothing is switched. EKF2 fuses every enabled
source **at the same time**: GPS, optical flow and vision run together, and
when GPS goes bad EKF2 simply stops fusing it and keeps the others. M.O.U.S.E.
therefore only enables the extra sources and sends no command when GPS is lost
(`MAV_CMD_SET_EKF_SOURCE_SET` is never sent to PX4, and the source-set route
refuses it with "PX4 has no EKF source sets").

What **Apply (disarmed)** writes (names, ranges and meanings checked against
PX4 v1.18 source, `src/modules/ekf2/params_*.yaml`, `EKF2.cpp`,
`src/modules/commander/commander_params.yaml`; listed in `shared/gpsDeniedPx4.ts`):

| Parameter | Change | Why |
|---|---|---|
| `EKF2_SENS_EN` | adds bits 2 (optical flow) + 9 (range) with flow, 3 (external vision) with VIO; never clears a bit | PX4's master switch per sensor; default 8191 (all) |
| `EKF2_OF_CTRL` | 1 when flow + downward rangefinder are fitted | enable flow fusion |
| `EKF2_RNG_CTRL` | 0 -> 1 (conditional) with flow | flow needs height above ground |
| `EKF2_EV_CTRL` | bits 0 (horizontal position) + 2 (velocity) = 5; + bit 3 (yaw) only when there is no compass (`EKF2_MAG_TYPE = 5`) | fuse VIO alongside GPS |
| `EKF2_EV_DELAY` | only if given in the request (0-300 ms) | camera latency; **reboot** |
| `EKF2_HGT_REF` | GNSS (1, the default) -> barometer (0) | so height does not jump when GPS is lost; **reboot** |
| `COM_POS_FS_EPH` | -1 (disabled) -> 5 m | position modes give up rather than fly on a bad estimate |

`EKF2_GPS_CTRL` and `COM_GNSSLOSS_ACT` are never changed (the plan warns if
`COM_GNSSLOSS_ACT` would return or land the vehicle on GPS loss even though
another source is fused: that is the owner's choice). Every value is read
first and read back after writing; PX4 integer parameters are sent bytewise as
PX4 expects. Writes are refused while armed. Reboot when the plan says so.

**What the operator sees:** the panel's "EKF2 fusing" row lists what EKF2 is
actually using (from `ESTIMATOR_SENSOR_FUSION_STATUS`), for example
"ev, gps" before and "ev" after GPS loss. Notifications: GPS lost ("PX4 EKF2
continues on vision ..." or, critical, "no non-GPS navigation is being fused
... PX4's position failsafe acts"), a source starting or stopping being fused,
and the EKF losing its position. PX4 itself does what its failsafe parameters say when no position is
left (in Position mode: Altitude mode, then Stabilized; in Hold/Mission:
Return, then Land, then descend).

**VIO is not visible from the ground station on PX4** (PX4 does not forward
the companion's link to other links), so detection cannot see it. Tick "A
companion VIO is fitted" in the panel (`visionFitted: true` in the API) to
enable vision fusion on the operator's word, then check that "ev" appears in
"EKF2 fusing" before flying.

**VIO bridge on PX4:** `vio_bridge.py` detects PX4 from the heartbeat and
sends `ODOMETRY` with `frame_id = MAV_FRAME_LOCAL_FRD` (PX4 aligns the VIO
frame's heading itself unless vision yaw is fused) and body-frame velocity;
`--message vpe` is refused on PX4 (VISION_POSITION_ESTIMATE is read as NED).
It answers PX4's `TIMESYNC` requests (turn off with `--no-timesync`) so PX4
can convert the camera timestamps; until timesync converges (needs a link
round trip under 10 ms) PX4 stamps the message on arrival, so set
`EKF2_EV_DELAY` to the camera's latency.

Optical flow on PX4 is configured from the parameters above but was **not**
exercised in SITL (PX4's SIH simulator has no flow sensor).

## Verification status

See `AUDIT_PROGRESS.md` (GPSDN rows): the switching and position hold were
tested in ArduCopter 4.7.3 SITL with simulated optical flow, rangefinder and a
simulated motion-capture ExtNav, and in PX4 v1.18 SIH SITL with a simulated VIO
(`tests/sitl/test_sitl_px4_gps_denied.py`: GPS removed for 60 s in Hold,
max drift 0.76 m on vision alone; with GPS and VIO both gone PX4 left Hold for
Land after 6.7 s). **Not yet tested on real hardware** (real
flow sensors, real VIO cameras, the T265 provider, MAVFTP to a ChibiOS board).
