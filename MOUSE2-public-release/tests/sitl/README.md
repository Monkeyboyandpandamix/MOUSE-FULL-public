# SITL tests (opt-in)

These run the real pymavlink bridges (`scripts/mavlink_*.py`) against ArduPilot
or PX4 SITL (the autopilot is read from the vehicle's HEARTBEAT). They are **not** part of `npm test` and are skipped unless
`MOUSE_SITL_CONNECTION` is set. They change the simulated vehicle's mission,
fence, rally points and fence parameters, so never point them at real hardware.

## Run locally

1. Install pymavlink: `pip install pymavlink`.
2. Build and start ArduCopter SITL (from an ArduPilot checkout):

   ```bash
   ./waf configure --board sitl && ./waf copter
   build/sitl/bin/arducopter --model + --speedup 1 -I0 \
     --defaults Tools/autotest/default_params/copter.parm
   ```

   SITL listens on `tcp:127.0.0.1:5760` (and `5762` for a second link).
   Give it ~20 s to get a GPS fix.

   On macOS with Xcode 15 or later, the final link fails with
   `ld: pointer not aligned in '__ZN12AP_FWVersion5fwverE'` (a packed struct
   that the new linker's chained fixups refuse). Configure with
   `LINKFLAGS="-Wl,-no_fixup_chains" ./waf configure --board sitl` instead.
3. Run the tests (ground tests only):

   ```bash
   MOUSE_SITL_CONNECTION=tcp:127.0.0.1:5760 python3 -m unittest discover -s tests/sitl -v
   ```

   Add `MOUSE_SITL_FLY=1` to also run the simulated-flight tests, which arm,
   take off and land the SIMULATED vehicle (~3 minutes). They watch telemetry
   on a second link, `MOUSE_SITL_MONITOR` (default `tcp:127.0.0.1:5762`).
   `test_e` uploads a short mission, arms on the ground and sends
   `mission_start`: the copter must take off and fly it, then mission stop
   (LAND) must bring it down (COV7-MSTART/MSTOP; 1/1 on 2026-12-10).

### PX4

Build and start PX4's headless simulator (SIH quad, no Gazebo) from a
PX4-Autopilot checkout (tested with tag v1.18.0; install
`Tools/setup/requirements.txt` into a venv and `brew install ninja` first):

```bash
make px4_sitl
cd build/px4_sitl_default && mkdir -p rootfs && cd rootfs
PX4_SIM_MODEL=sihsim_quadx ../bin/px4 -d ../etc
```

From another shell, once it is up, add a third MAVLink link for the server's
telemetry stream:

```bash
cd build/px4_sitl_default/rootfs && ../bin/px4-mavlink start -x -u 14600 -o 14601 -m onboard -r 400000
```

Then point the tests at PX4's UDP links:

```bash
MOUSE_SITL_CONNECTION=udpin:0.0.0.0:14550 MOUSE_SITL_MONITOR=udpin:0.0.0.0:14540 \
  MOUSE_SITL_STREAM_CONNECTION=udpin:0.0.0.0:14601 MOUSE_SITL_FLY=1 \
  python3 -m unittest discover -s tests/sitl -v
```

Where PX4 legitimately differs the tests expect PX4's behaviour: no home item
in the mission, Hold (LOITER) instead of BRAKE, fence and rally refused (they use
ArduPilot's FENCE_POINT/RALLY_POINT protocols), go-to by DO_REPOSITION, and
POSCTL entered only once stick input is flowing. The stabilization trial is
skipped (it uses ArduPilot SITL's wind and RC port); signing was not run on PX4.

On a loaded machine SITL can run far slower than real time (PX4 SIH measured at
0.14x here). `MOUSE_SITL_TIME_SCALE=N` stretches the tests' wall-clock waits and
the bridges' `--timeout` N times; it changes nothing else.

## What is covered

- Mission upload/download round trip, including the ArduPilot home item,
  ROI coordinates and the 120 m ceiling refusal.
- Fence upload (vehicle disarmed), FENCE_TYPE/ALT_MAX, read back.
- Rally points round trip.
- Mode changes (LOITER, LAND, hold → BRAKE) confirmed from HEARTBEAT.

- With `MOUSE_SITL_FLY=1`, in flight: abort (LAND) is accepted, descends and
  auto-disarms; a plain disarm is refused and reported as refused; geofence
  hold (BRAKE) stops a moving vehicle; the manual-control session moves the
  vehicle while setpoints are fresh and the vehicle stops after they expire.

- `test_sitl_stabilization.py` (with `MOUSE_SITL_FLY=1`): the wind-envelope
  supervisor (`scripts/stabilization_supervisor.py --act`, as the server spawns
  it) on SITL's third port `MOUSE_SITL_SUPERVISOR` (default
  `tcp:127.0.0.1:5763`). Each scenario flies twice, flight controller alone and
  with the supervisor, 60 s from the moment the wind comes on (wind from 270).
  It feeds SITL's RC input with centred sticks (`MOUSE_SITL_RC_PORT`, default
  UDP 5501), as a pilot's transmitter would be. 2026-12-07, ArduCopter 4.7.3,
  quad +, `-I25`, floor 10 m, two full runs of the final code (ranges):

  | Scenario | FC alone | With supervisor |
  |---|---|---|
  | 8 m/s, LOITER at 20 m (old STAB-1 trial) | max 0.46-0.47 m, alt err 0.01 m, tilt 11.3-11.5° | max 0.46-0.47 m, alt err 0.00 m, tilt 11.4°; sent nothing |
  | `SIM_WIND_SPD` 16 at 40 m, default square-law profile (above the 30° lean limit) | 158.8-166.5 m away at 60 s, still drifting ~3 m/s at 40 m, tilt pinned at 30° | max 48.5-54.6 m, 19.2-29.2 m at 60 s and flying back; GUIDED steps 40 → 31 → 24.7 → 20.3 m, tilt 30.1-30.2° |
  | `SIM_WIND_SPD` 13, uniform (`SIM_WIND_T` 1) at 40 m | 163.0-168.2 m at 60 s, still drifting | one step (31 m) did not help → LAND; touched down after 51.8-51.9 s, 149.8-150.4 m out (152.7-153.1 m at 60 s) |

  A first run of the gradient scenario, before the "a step that did not help
  → land" rule, gave 173.3 m vs 21.2 m. In the uniform case the criterion set
  before the runs (half the controller-alone distance) was not met and is not
  asserted (see the test's docstring). In that case ArduCopter's LAND also
  never auto-disarmed after touching down in 13 m/s surface wind (3 of 3 runs):
  level on the ground, motors above idle, for 4 min; the test then
  force-disarms the simulated vehicle and records `autoDisarmFailed`.
  The old browser MANUAL_CONTROL stick corrections (pushed 50-56 m downwind in
  40 s in the 8 m/s case) were removed along with their driver.

- `test_sitl_server.py` (with `MOUSE_SITL_FLY=1`): the server end to end.
  Start a scratch server (never a real deployment) with pymavlink on its
  Python, e.g. `HOST=127.0.0.1 PORT=5077 PYTHON_PATH=$(which python3) npx tsx
  server/index.ts` in a checkout with an empty `data/`, then set
  `MOUSE_SITL_SERVER_URL=http://127.0.0.1:5077` and
  `MOUSE_SITL_SERVER_CREDS=<that checkout>/data/bootstrap_credentials.txt`.
  It logs in as the bootstrap admin, creates a drone with a 60 m inclusion zone,
  posts the SITL position to `/api/flight-logs` as an onboard process would,
  flies out of the zone and expects the server to hold the vehicle (BRAKE),
  then aborts through `/api/commands/dispatch` (LAND). It turns the onboard
  fence off for its run (restored after), so it tests the server's fence.
  A second scenario does the same with no poster: it starts the server's own
  telemetry stream (`POST /api/telemetry/streams`) on SITL's third port,
  `tcp:127.0.0.1:5763` (`MOUSE_SITL_STREAM_CONNECTION`).

- `test_sitl_lost_link.py` (with `MOUSE_SITL_FLY=1`): lost-link return. Sets
  the parameters the lost-link route writes for a copter (SmartRTL, else RTL;
  FS_OPTIONS bit 4 cleared), runs `scripts/mavlink_telemetry_stream.py` as the
  ground station's heartbeat on `MOUSE_SITL_HEARTBEAT` (default
  `tcp:127.0.0.1:5763`), flies an L (50 m north, 50 m east), switches to LOITER,
  then kills the stream. It expects SMART_RTL within the timeout, a return
  through the corner of the L (not the straight line home) and a landing at
  home. Its own link uses system id 250 and sends no heartbeat.
  2026-12-07, ArduCopter SITL `-I24`: passed twice; SMART_RTL 4.5 s after the
  cut (FS_GCS_TIMEOUT 5 s), closest pass to the corner 0.2 m (a straight line
  home misses it by 35 m), landed 0.0 m from home.
  Audit pass 6 (2026-12-09, `-I33`): it first failed twice before the cut ("GCS
  Failsafe" on the way out). Cause in the test: it read only the stream's first
  line and never drained the pipe; since FRAME-HW the stream also writes motor
  rows, so the pipe filled in about a minute, the stream blocked on write and
  stopped sending heartbeats. The test now drains it. Then 2/2: SMART_RTL 4.8 and
  7.3 s after the cut, corner 0.1 and 0.3 m, landed 0.0 m from home.

- `test_sitl_plane_lost_link.py` (ArduPlane SITL, a scratch server as for
  `test_sitl_server.py`, `MOUSE_SITL_FLY=1`, `MOUSE_SITL_PLANE_CONNECTION` /
  `_MONITOR` / `_STREAM` = SERIAL0/1/2, `MOUSE_SITL_PLANE_RC_PORT`): what the app
  does for a Plane on link loss. It configures through the app's route
  (`POST /api/mavlink/failsafe/lost-link`), uses the server's own telemetry
  stream as the ground-station heartbeat, takes off in TAKEOFF mode, flies an L
  (600 m north, 600 m east) and loiters, then stops the stream through the API.
  One test per SITL start (the aircraft is left flying or landed).
  2026-12-09, ArduPlane 4.7.3 SITL (`--model plane`, `Tools/autotest/models/plane.parm`), `-I38`:
  - plain return (measured with `retrace_then_rtl` before the Plane route
    retrace was merged, which then wrote exactly these parameters; the test now
    uses `rtl`, which still does): the route wrote FS_GCS_ENABL 1,
    FS_LONG_TIMEOUT 5, FS_LONG_ACTN 1, THR_FAILSAFE 1 and reported
    `retraceSupported: false` ("ArduPlane has no SmartRTL: it returns home
    directly"). 2/2: "GCS Failsafe On: switched to RTL" 5.3-5.4 s after the cut
    (RTL at 5.4-5.5 s), straight back (closest pass to the corner 456-458 m; the
    straight line passes it 368-374 m away), near home after 33 s, then
    orbiting home 72-141 m out at 100 m (RTL_ALTITUDE), armed: it does not land.
  - action `land`: FS_LONG_ACTN 5. 1/1: "switched to Autoland" 4.4 s after the
    cut, straight approach, landed and auto-disarmed 3.5 m from home 110 s after
    the cut (TAKEOFF mode recorded the takeoff direction AUTOLAND needs).
  ArduPlane has no SmartRTL. The opt-in route retrace (a mission return path,
  owner decision 2026-12-08) is the next entry, `test_sitl_lost_link_plane.py`;
  it retraces the mission route, not a path flown outside it.

- `test_sitl_lost_link_plane.py` (`MOUSE_SITL_PLANE_CONNECTION`,
  `MOUSE_SITL_PLANE_HEARTBEAT`, `MOUSE_SITL_PLANE_BRIDGE`, `MOUSE_SITL_FLY=1`;
  skips if the vehicle is not an ArduPlane fixed-wing or Node is missing):
  ArduPlane route retrace (`docs/LOST_LINK.md`). Start ArduPlane SITL with
  `build/sitl/bin/arduplane --model plane -I45 --defaults
  Tools/autotest/models/plane.parm` (ports 6210, 6212, 6213; SITL's TCP ports
  take one client each, so the bridges get their own). Uploads an L mission
  (takeoff, A 600 m N, B 700 m E of A, C 700 m N of B), builds the return path
  with the server's code (`tests/sitl/lost_link_plan.ts`), writes it with
  `scripts/mavlink_retrace_mission.py` (read back), sets the plan's parameters,
  flies AUTO with the telemetry stream as the ground station and kills the
  stream on the leg B -> C. 2026-12-09, ArduPlane 4.7.3, `-I45`: passed; RTL
  4.5 s after the cut (FS_LONG_TIMEOUT 5 s) and AUTO at once ("Return path
  started"); closest pass to B 12 m and to A 16 m (the straight line home
  passes 187 m and 367 m from them); circling over home at 96-97 m. An earlier
  run with the same flight figures (B 12 m, A 15 m) failed only on the test's
  own thresholds. Found on the way: ArduPlane stores the location-less
  `DO_RETURN_PATH_START` as frame 0 (the read-back check refused frame 2, so the
  generator now sends 0), and a ground-station loss before takeoff makes the
  GCS failsafe move the mission to the return path on the ground (the test now
  sets the current item to the takeoff before arming; see `docs/LOST_LINK.md`).

- `test_sitl_lost_link_px4.py` (`MOUSE_SITL_PX4_LOSTLINK=1`,
  `MOUSE_SITL_PX4_CMD`, `MOUSE_SITL_PX4_BRIDGE`, `MOUSE_SITL_PX4_GCS`, three
  separate PX4 MAVLink instances, e.g. `px4-mavlink --instance 1 start -x -u
  26711 -o 26712 -m onboard`, ... `-u 26715 -o 26716 -m minimal`): PX4 return
  along the mission (`RTL_TYPE 2`, nothing uploaded). Uploads an L mission
  (A 100 m N, B 100 m E, C 100 m N of B), writes the plan's parameters with
  `scripts/mavlink_params.py` (read back), flies AUTO.MISSION and kills the
  stream half way B -> C. 2026-12-09, PX4 v1.18 SIH quad, instance 1: passed;
  the quad reached C (mission end, Hold) before PX4 acted, then Return 14.6 s
  after the cut (COM_DL_LOSS_T 5 s), back past B (2.3 m) and A (2.4 m) (the
  straight line home passes 25.7 m from B), landed 1.1 m from home. With
  `MOUSE_SITL_PX4_LOSTLINK_SCALE=10` it flies the fixed-wing SIH
  (`sihsim_airplane`): not verified: in two attempts (instance 2, 2026-12-09) the SIH airplane never armed within 60 s and then 180 s (PX4 reported "no heading reference" and "No connection to the GCS"); not investigated further.

- `test_sitl_link_share.py` (with `MOUSE_SITL_SHARE_LINK=tcp:127.0.0.1:<an
  unused SITL port>`): link share (RI-S5b). The share owns that port (it takes
  one client, like a serial port); through it at once run the telemetry stream,
  a manual-control session fed every 100 ms, two one-shot mode changes and an
  observer. Expects the throttle override in RC_CHANNELS with no gap over
  0.6 s, both mode changes acknowledged and no CRC errors. Disarmed; nothing
  flies. 2026-12-07, ArduCopter SITL `-I24`, port 6002: passed twice; override
  seen 61 times in 4 s, largest gap 0.11 and 0.13 s, 0 CRC errors.
  Audit pass 6 (`-I30`, port 6062): 2 of 3 passed (largest gap 0.29 and 0.12 s);
  the first run failed with a 0.87 s gap while the machine's load average was
  ~140 (other processes). The 0.6 s bound was kept.

### Audit pass 6 re-run (2026-12-09/10, merged branch, ArduCopter 4.7.3 SITL, instances 30-38)

Machine load was very high during part of these runs (load average up to ~390
from other processes); timing-sensitive failures under that load are listed.

| Suite | Result |
|---|---|
| bridges (ground) | 5/5; one earlier run on a SITL a few seconds old failed the first upload with `NO_SPACE` (not reproduced) |
| bridges (flight, `MOUSE_SITL_FLY=1`) | 9/9 |
| signing | 5/5 |
| signing rotation | script 1/1, server 1/1 |
| server end to end | 2/2 on the rerun (hold 85.8 m poster, 86.0 m stream). First run 1/2: the stream case stopped 90.8 m out against the 90 m bound, at load ~140; bound kept |
| link share | 2/3 (see above) |
| lost link (copter) | 2/2 after the harness fix above (2 failures before it) |
| lost link (plane, new) | RTL 2/2, land 1/1 |
| remote link | 5/5 on a fresh SITL (relay killed: SMART_RTL after 4.6 s). The first attempt, on a SITL left 90 m out by the server test with the polygon fence on, could not arm (fence breach) |
| GPS-denied | 3/3 (max drift 0.80 m flow on-board, 1.33 m flow via server, 0.03 m ExtNav, 60 s each) |
| follow | 3/3 (lost-target hover 44 s, 0.01 m drift) |
| stabilization | 2/3 on the first run (window measured in wall time under load; now simulated time), then 3/3: 8 m/s hold 0.47 m with no supervisor action; gradient case held 17.8 m out at 20.3 m (FC alone 167 m); uniform case landed 51.3 s (sim) after wind-on, 152.5 m out (FC alone 169.7 m), recorded `autoDisarmFailed` in 13 m/s wind |
| frames + motor loss | 12/12 (11/12 then the ESC test after fixing its parameter name) |
| HAL bridge-adapter contract (`halContract.test.ts`, `MOUSE_SITL_CONNECTION`) | 52 pass, 0 fail, 2 skipped (the two fake-only tests); the bridge adapter part 16 pass, 2 skipped |

Last run: 2026-12-05, ArduCopter 4.7.3 SITL on macOS arm64, pymavlink 2.4.50,
Python 3.14: 5/5 ground and 4/4 flight tests passed; GPS-denied 3/3 on 2026-12-07 (drift 0.73 m flow on-board, 1.29 m flow via server, 0.03 m ExtNav, 60 s each); the server end-to-end tests passed 2/2 (hold engaged 84-89 m out for a 60 m zone, from posted logs and from the server stream); the stabilization trial (now the wind-envelope supervisor) passed 3/3 on 2026-12-07 (see above).

Not covered: the Express server and geofence enforcer end to end (they spawn
these same bridges), PX4 SITL except the PX4 tests below, and the legacy FENCE_POINT protocol on firmware
that has removed it.
PX4: 2026-12-06/07, PX4 v1.18.0 SIH SITL on macOS arm64, pymavlink 2.4.50,
Python 3.14, `MOUSE_SITL_TIME_SCALE=8` (host load 600-950): 5/5 ground and 4/4
flight tests passed, and the server end-to-end tests passed 2/2 (hold 71.5 m and
72.9 m out for a 60 m zone). See docs/audit/TESTING_REPORT.md for the bugs the
first runs found.

Not covered: PX4 fence/rally upload (refused on PX4), MAVLink signing on PX4,
PX4 fixed-wing/VTOL, and the legacy FENCE_POINT protocol on firmware that has
removed it.

- `test_sitl_frames.py` (with `MOUSE_SITL_FLY=1`, `MOUSE_SITL_BINARY` = the
  arducopter binary, `MOUSE_SITL_ARDUPILOT` = the checkout, for its default
  params): starts its own SITL per frame (`MOUSE_SITL_INSTANCE`, default 0) and
  checks that the app detects the motor count and that a LOITER hover holds
  (drift <= 2 m, altitude <= 1.5 m, tilt <= 10 deg over 20 s of simulated time)
  on tri, quad X, 5 motors (FRAME_CLASS 15 with the app's generated Lua matrix,
  uploaded over MAVFTP; SITL hexa-X physics with motor 6 unpowered), hexa X and
  octa +. Then a hexa X loses motor 1 (`SIM_ENGINE_FAIL`/`SIM_ENGINE_MUL` = 0)
  in LOITER: it must stay armed without a crash, and the server's motor pipeline
  (`motor_health_driver.ts`) must raise a critical "land now" alert for motor 1
  from its own output rule (source `outputs`) and no alert before the failure.
  Re-run on the merged audit branch with the final thresholds (2026-12-08,
  `-I26`): 6/6 passed; app alert (critical, motor 1, source `outputs`) 1.4 s after
  the failure, ArduPilot's message 3.1 s; hovers within 0.04 m / 0.5 deg.
  Last run (2026-12-08, `-I26`, 6/6 passed): all hovers held within 0.05 m /
  0.5 deg; after the motor loss the app's alert came 1.4 s after the failure and
  ArduPilot's "Potential Thrust Loss (1)" 3.1 s after it (on 2026-12-07, before
  FRAME-HW, only ArduPilot's message fired). The hexa still tilted to 52 deg,
  sank from 10 m to 0.08 m and drifted 34 m, armed and climbing (2.6 m) at the
  end: that is ArduPilot's response, not the app's. Needs node
  and node_modules. `MOUSE_SITL_WALL_SCALE` stretches wall-clock timeouts on a
  slow machine. On macOS a waf build that fails to link can be linked by hand
  with `-Wl,-no_fixup_chains` (see above).

- **Motor-loss detection evidence** (`record_motor_outputs.py`, not a test):
  records the telemetry stream's rows while each frame flies hover, full yaw
  both ways, full-stick LOITER forward and release, roll + yaw, full climb and
  descent, full-stick ALT_HOLD pitch/roll (+ yaw, and roll + pitch + yaw at
  once), 20 s of 12 m/s gusty wind (`SIM_WIND_TURB` 4) and a yaw spin in it,
  then motor 1 at partial thrust, restored, and at zero thrust.
  `replay_motor_outputs.ts` replays a recording through the server's pipeline;
  `--to-fixture` turns recordings into `tests/critical/fixtures/motor_outputs_sitl.json`,
  which `motorHealth.test.ts` replays on every `npm test`. 2026-12-08,
  ArduCopter SITL `-I26`, 15 m, rows at the stream's 4 Hz. "Lone score" = output
  of the highest motor minus the second highest (fraction of the PWM range,
  filtered 0.5 s and as sampled, the smaller); the old rule's figure was the
  highest minus the others' median ("median gap"):

  | Frame | Normal flight: lone score / median gap (max) | Motor 1 partial | Motor 1 at zero thrust |
  |---|---|---|---|
  | tri | 0.013 / 0.016 | x0.5: 0.50, critical 1.3 s (crashed) | 0.49, critical 1.4 s (crashed) |
  | quad X (2 runs) | 0.014 / 0.47 (yaw) | x0.5: 0.40, critical 1.4 s (crashed); x0.75: 0.20, warning 2.1 s (held) | 0.34, critical 1.4-1.5 s (crashed); ArduPilot's message 4.7-8 s, after the crash |
  | 5 motors (scripting matrix on SITL hexa-X physics, motor 6 off) | 0.015 / 0.47 (yaw) | x0.5: 0.077, critical 2.9 s (saturated; crashed) | 0.28, critical 1.4 s (crashed); ArduPilot's message 2.6 s |
  | hexa X (2 runs) | 0.016 / 0.43 (yaw) | x0.5: 0.18, warning 2.0 s (held level); x0.75: 0.083, warning 2.3 s | 0.28, critical 1.4-1.6 s; ArduPilot's message 3.2-3.4 s |
  | octa + | 0.009 / 0.43 (yaw) | x0.5: 0.075, warning 2.3 s | 0.11, warning 2.2 s (held: 15 deg, no height lost, no ArduPilot message) |

  The 5-motor frame's normal manoeuvres reached 41 deg of tilt (the others
  31 deg), close to the 45 deg attitude rule; it raised nothing because no motor
  was saturated at the same time. Full yaw puts all motors of one spin direction ~0.4 above the rest's median
  on every frame for as long as it is held, which is why the median gap could
  not separate a dead motor (0.1-0.3) from a yaw input; the lone score stays
  <= 0.002 in yaw. Thresholds: lone score 0.1 (0.06 on 5+ motors), warning
  after 1.5 s, critical after 1 s if the motor is within 0.03 of `MOT_SPIN_MAX`
  or the vehicle is past 40 deg tilt or sinking faster than 2 m/s; separately,
  tilt >= 45 deg with a saturated motor for 1.5 s is critical (the hexa after
  ArduPilot's thrust boost, where no motor is alone at the top any more).
  SITL's outputs are noise-free: with synthetic random noise of up to +-200 us
  per motor per row added in hover (`motorHealth.test.ts` and a 10-minute probe
  per frame) single rows exceed the threshold above +-100 us but no alert was
  raised, because the score must hold on the same motor. Real outputs (vibration,
  oscillation, an off-centre load) have not been measured.

- **Audit pass 6: frame layouts not flown before** (`test_sitl_frames.py` test_7-9d,
  2026-12-09, `-I36`, two runs each). SITL has no quad-H, octa-X or pentagon
  physics: the test gives SITL a frame JSON (motor positions and spin
  directions) matching the layout ArduPilot mixes for (`FRAME_SETUP`). Quad H is
  SITL's X geometry with every spin reversed (FRAME_TYPE 3), octa X is SITL's
  octa with motors at the FRAME_TYPE 1 angles, octaquad is SITL's `octa-quad`
  with FRAME_TYPE 1, the pentagon is the app's DEFAULT_PENTA_GEOMETRY (FRAME_CLASS
  15, generated Lua) on hexa physics with motor 6 unpowered. All hovered within
  0.02 m / 0.2 deg; the app detected the right motor count on each. Then motor 1
  at zero thrust in LOITER:

  | Frame | First app alert (source outputs) | ArduPilot's message | Vehicle (ArduPilot's response) |
  |---|---|---|---|
  | Y6 | critical, 1.7-1.8 s | 3.2-3.5 s | sank 10 -> 2 m, 28 deg, held |
  | quad H | critical, 1.3 s | 11.6-13.2 s | tumbled (76 deg) to the ground |
  | octa X | warning, 2.3 s | none | held: 11 deg, 0.1 m height lost |
  | octaquad X | warning, 3.4-3.5 s | none | held: 3.4 deg, 0.06 m |
  | regular pentagon | critical, 1.6-1.9 s | 2.7 s | fell to the ground; LAND then never auto-disarmed (the test force-disarms the simulated vehicle and records it) |
  | hexa X, ESC RPM rule (test_9d, `SIM_VIB_MOT_MAX` 150) | critical, source `esc`, 1.2 s ("0 RPM while commanded to 95 %") | 3.1 s | as test_6 |

  No alert in hover before the failure on any frame. SITL's ESC telemetry RPM is
  the simulated motor command x `SIM_VIB_MOT_MAX` x 60, so it is 0 on every
  motor at the default 0: that is why the ESC rule had never run.

  Recordings with `record_motor_outputs.py --partial 0.75` (all manoeuvres, gusty
  wind, motor 1 at 75 % and at 0 %) for Y6, quad H, octa +, octa X, octaquad,
  hexa and the regular pentagon are in the fixture. Lone score in normal flight
  <= 0.015 on every 4-8 motor frame, but **0.13 on the regular pentagon**: it
  is not yaw-balanced (3 CW, 2 CCW), and a full yaw input put motor 3 alone at
  the top; the old rule raised a false "land soon" warning there. Motor 1 at
  75 %: quad H 0.199, hexa 0.083, Y6 0.054, octa +/X 0.038, octaquad 0.040,
  pentagon 0.010. The thresholds of 0.1 / 0.06 missed the Y6 and every octa.
  Changes (advisory only): on 6+ motors a lone score >= 0.03 held on the same
  motor for 3 s is a "land soon" warning (never critical); on odd motor counts
  >= 5 only the corroborated (critical) form of the rule counts. Replayed on
  every recording: no alert in normal flight on any frame (pentagon included);
  75 % now named on Y6 (3.9 s), octa + and X (3.9 s) and octaquad (7.5 s);
  hexa, quad, tri, penta unchanged. **Detection floor:** about 75 % thrust on
  6-8 motor frames; not detectable from outputs on the regular pentagon at 75 %
  (no lone motor); a 5-motor frame's partial loss is named only once a motor
  saturates. Synthetic noise (4 Hz rows, 10 min, hover and yaw): +-200 us per
  motor raised nothing on 6 and 8 motors; on 4 motors one critical after 593 s
  at +-200 us, the same with the code before this change (noise pushing a yawing
  motor past saturation).

- `test_sitl_signing.py` (with `MOUSE_SITL_SIGNING=1`): MAVLink2 signing.
  Stores a key on the simulated vehicle over the first port with
  `scripts/mavlink_signing.py`, then on `MOUSE_SITL_SIGNED_LINK`
  (default `tcp:127.0.0.1:5763`) checks that a signed bridge is obeyed, an
  unsigned one is ignored, a wrong key gets no heartbeat, and the telemetry
  stream works signed. It removes the key at the end and checks an unsigned
  command works again. ArduPilot always accepts unsigned messages on its first
  channel (5760 here, USB on a flight controller), so that port is not the
  one tested.

- `test_sitl_signing_rotation.py` (with `MOUSE_SITL_SIGNING=1`): per-vehicle
  keys (RI-S9b), all on the enforcing `MOUSE_SITL_SIGNED_LINK`. `ScriptRotation`
  runs `mavlink_signing.py --action rotate` as the server does: provision (random
  key), signed command obeyed, unsigned ignored, rotate signed with the old key,
  old key refused, new key obeyed, a rotation signed with the old key changes
  nothing, remove over the same link, unsigned obeyed again. `ServerRotation`
  (also `MOUSE_SITL_SERVER_URL` and `MOUSE_SITL_SERVER_CREDS`, a scratch server
  as for `test_sitl_server.py`) does the same through the HTTP routes and the
  server's own bridges, and checks the audit trail. 2026-12-08, ArduCopter
  4.7.3, `-I23` (signed link `tcp:127.0.0.1:5993`): both pass.

- `test_sitl_follow.py` (with `MOUSE_SITL_FLY=1`): AI target following
  (`scripts/companion/follow`, docs/FOLLOW.md) with a simulated walking person
  projected through the camera model (`--camera synthetic --detector sim`).
  Needs `MOUSE_SITL_FOLLOW_CONNECTION` (the follow program's link, e.g.
  `tcp:127.0.0.1:5762`) and `MOUSE_SITL_MONITOR` (arming/takeoff, observing,
  playing the pilot, e.g. `tcp:127.0.0.1:5760`). Scenarios: follow at the
  fixed-camera standoff then operator stop; pilot mode change (BRAKE) stops it;
  60 m leash, target walks away -> leash limit, target lost, then it hovers
  (no RTL; position hold measured) while a differently dressed person near
  the lost point and a look-alike far from it appear and are ignored; the
  target walks back into view and following resumes on it.
  Runs with the venv's Python, no numpy or ML runtime needed.
- `test_sitl_gps_denied.py` (with `MOUSE_SITL_FLY=1 MOUSE_SITL_GPS_DENIED=1`):
  GPS-denied navigation. Fits simulated optical flow and a downward
  rangefinder, runs the capability probe and the same plan as
  `/api/gps-denied/configure` (`gps_denied_plan.ts`), writes the parameters,
  uploads the on-board switcher by MAVFTP and reboots. Then, in LOITER at
  10 m, it turns the simulated GPS off for 60 s and measures drift on the true
  (SIMSTATE) position: A) flow with the on-board switcher, B) flow with the
  server telemetry stream's switcher (`--auto-ekf-source`, needs
  `MOUSE_SITL_STREAM_CONNECTION`), C) motion-capture ExtNav (SITL must be
  started with `--serial5=sim:vicon:`) plus flow. Bounds: 10 m for flow, 5 m
  for ExtNav (`MOUSE_SITL_FLOW_BOUND_M`, `MOUSE_SITL_EXTNAV_BOUND_M`); the mode
  must stay LOITER. It reboots SITL several times, so start SITL in a loop that
  restarts it when it exits. It leaves the GPS-denied parameters on the
  simulated vehicle (wipe `eeprom.bin` to reset).

- `test_sitl_remote_link.py` (needs a scratch server, like `test_sitl_server.py`):
  enrolls `scripts/companion/remote_link.py`, relays a SITL port through the
  server's remote link, checks telemetry rows and a mode change through the
  server, and with `MOUSE_SITL_FLY=1` kills the relay in flight and expects the
  vehicle's GCS failsafe. See `docs/REMOTE_LINK.md`. It turns the remote-link
  policy's "require signing" off for its run (restored after) and checks the
  GCS-failsafe protection: `FS_GCS_ENABLE=0` written through the relay makes the
  drone restricted (arm refused by the server, RTL allowed), `1` lifts it; it
  leaves `FS_GCS_ENABLE` at 1 if it was 0 (SITL's default), because the later
  steps need an unrestricted drone. 2026-12-10, ArduCopter SITL `-I50`, two runs
  (the second with `MOUSE_SITL_FLY=1`, 6/6): blocked 4.0 s and allowed 4.1-4.8 s
  after the parameter write was requested (route, disarmed check and the
  server's re-read included); relay killed in flight: SMART_RTL after 4.4 s.
## PX4 SITL (GPS-denied and AI follow)

Two tests run against PX4 v1.18 SITL with the SIH quad (no Gazebo). They fly
the SIMULATED vehicle; never point them at real hardware. Build PX4
(`make px4_sitl_default`) and start one instance on ports that do not collide
with ArduCopter SITL (instance 7 here: MAVLink 18577/14550, 14587/14547,
14287/14037, 13037, 19457; the tests add 16701-16706):

```bash
cd <work dir>   # parameters.bson is kept here between restarts
PX4_SIM_MODEL=sihsim_quadx <px4>/build/px4_sitl_default/bin/px4 -i 7 -d <px4>/build/px4_sitl_default/etc &
B=<px4>/build/px4_sitl_default/bin
# PX4 allows 6 MAVLink instances: free two
$B/px4-mavlink --instance 7 stop -u 13037; $B/px4-mavlink --instance 7 stop -u 19457
$B/px4-mavlink --instance 7 start -x -u 16701 -o 16702 -m onboard -r 400000   # config / follow program
$B/px4-mavlink --instance 7 start -x -u 16703 -o 16704 -m minimal -r 400000   # simulated VIO
$B/px4-mavlink --instance 7 start -x -u 16705 -o 16706 -m minimal -r 400000   # pilot / monitor
```

Use `minimal` for the VIO and pilot links: on a busy host, parsing PX4's full
`onboard` stream in Python delayed the simulated VIO past EKF2's 200 ms gap and
EKF2 stopped fusing vision (the first runs failed this way).

- `test_sitl_px4_gps_denied.py` (`MOUSE_SITL_PX4_GPSDN=1`,
  `MOUSE_SITL_PX4_CONFIG=udpin:0.0.0.0:16702`, `MOUSE_SITL_PX4_VIO=udpin:0.0.0.0:16704`,
  `MOUSE_SITL_PX4_PILOT=udpin:0.0.0.0:16706`,
  `MOUSE_SITL_PX4_PARAM_CMD="$B/px4-param --instance 7 set"`). What is
  simulated: SIH has no optical flow and no camera, so the VIO is the
  simulator's ground truth (`HIL_STATE_QUATERNION`) rotated 30 degrees into a
  camera start frame with 2 cm noise, sent as `ODOMETRY` by `vio_bridge.py`'s
  sender; GPS loss is `SIM_GPS_USED = 0`. It probes, plans with
  `visionFitted` (the configure route's plan), writes with `set-params`,
  checks that the source-set command is refused on PX4, waits for EKF2 to fuse
  GPS and vision, takes off to 10 m in Hold, removes GPS for 60 s and checks
  Hold, drift (true position) and the stream monitor's report, then removes
  GPS and VIO together and expects PX4's own failsafe to leave Hold. The plan
  includes `EKF2_HGT_REF` (reboot): apply it once and restart PX4 first, as an
  operator would.
  Last run 2026-12-07 (PX4 v1.18.0 SIH, macOS arm64, Python 3.14, pymavlink
  2.4.50): passed. EKF2 fused GPS + vision 5.1 s after the check began; GPS
  lost 60 s: stayed in Hold, max drift 0.76 m from the hold point (0.08 m at
  the end), estimate error 0.12 m mean / 0.27 m max, VIO at 21.8 Hz; the stream
  reported "baro, ev, mag" fused and "GPS lost; PX4 EKF2 continues on vision".
  GPS and VIO lost: PX4 left Hold for Land after 6.7 s. Earlier runs failed
  (run 1: noisy finite-difference VIO velocity, arming refused; runs 2-3: VIO
  starved on the onboard-mode link, see above; run 3 also found the test's
  stream reader, now fixed).
  Re-run 2026-12-10 after the PX4 bridge fixes (instance 5, links 16751-16756;
  a first run applied the plan including `EKF2_HGT_REF`, then PX4 was restarted
  and the test run again, as above): passed both times. Second run: plan had
  nothing left to write; GPS + vision fused 5.1 s after the check began; GPS lost
  60.5 s: Hold kept, max drift 0.77 m (0.18 m at the end), estimate error
  0.11 m mean / 0.23 m max, VIO 22.3 Hz; GPS and VIO lost: Hold -> Land after
  6.1 s (first run: 0.63 m, 0.06 m, 0.14 / 0.25 m, 22.0 Hz, 6.7 s).
- `test_sitl_px4_follow.py` (`MOUSE_SITL_PX4_FOLLOW=1`,
  `MOUSE_SITL_FOLLOW_CONNECTION=udpin:0.0.0.0:16702`,
  `MOUSE_SITL_MONITOR=udpin:0.0.0.0:16706`, `MOUSE_SITL_PX4_PARAM_CMD` as
  above): AI follow in Offboard with the same synthetic walking person as
  `test_sitl_follow.py`. Scenarios: refused while `COM_OBL_RC_ACT = 0` (then set to 5, Hold), follow then operator stop (-> Hold), pilot switches to Hold (`pilot_override`), follow program SIGKILLed (PX4's offboard-loss failsafe -> Hold), 60 m leash -> lost -> search -> Return. The monitor link sends a GCS heartbeat; without one PX4 refused to arm after a follow program had come and gone. Last run: 5/5 pass on the third run. Refused with PX4's default `COM_OBL_RC_ACT = 0`; standoff mean 22.39 m (expected 21.4, range 22.06-22.67, 144 samples over 30 s), max ground speed 4.38 m/s (limit 6); operator stop -> Hold, moved 1.56 m in the next 10 s; pilot Hold detected in 1.02 s; follow program killed (SIGKILL) -> PX4's offboard-loss failsafe put it in Hold after 1.43 s, 3.93 m flown after the kill, stopped 0.94 m from the last setpoint; 60 m leash: stayed within 55.69 m of home, then leash limit, lost, search, Return. Found in SITL: PX4 flies an Offboard position setpoint without smoothing, so while swinging round behind a target walking across the camera the vehicle tilted up to ~38 deg and the fixed camera lost the target for a second at a time (several `following -> target_lost -> following` cycles; once, in run 2, often enough to end in Return). With a gimbal this matters less; with a fixed camera use a lower `maxSpeedMps`. Run 1-2 failures: that, and the test's own monitor not sending a GCS heartbeat (PX4 then refused to arm), fixed in the test.
  Re-run 2026-12-07 after merging FOLLOW-2 (lost target: hover): 6/6. New scenario 5, the default
  hover on PX4: stayed in Offboard for 30 s at the hold point, max drift 0.71 m, height change 0.42 m.
  Re-run 2026-12-10 after the PX4 bridge fixes, twice: 5/6 each time. Scenario 1
  failed both times the way described above: repeated `following -> target_lost`
  cycles while swinging behind the target, ending in `searching` (hover) instead
  of following for the last 30 s; in run 2 the tracker's target velocity estimate
  read about 25 m/s for a walking person when it was lost. Not changed here (it is
  controller behaviour). Others, run 1 / run 2: pilot Hold detected 1.22 / 1.01 s;
  follow program killed -> Hold after 1.82 / 1.63 s, 7.74 / 4.16 m flown after the
  kill, 1.82 / 1.16 m from the last setpoint; 60 m leash: max 55.6 / 55.53 m from
  home, ended in Return; lost-target hover 30 s in Offboard, max drift 1.11 / 0.70 m,
  height change 0.25 / 0.24 m.

### PX4: HAL contract, firmware version, signing, lost link (2026-12-08/10)

Same PX4 v1.18.0 SIH setup on instance 5 (MAVLink 18575/14585/14285; 13035
and 19455 stopped; added `-u 16751 -o 16752 -m onboard`, `-u 16753 -o 16754 -m
minimal`, `-u 16755 -o 16756 -m minimal`; `SDLOG_MODE -1` to keep the disk free).

- HAL contract: `MOUSE_SITL_CONNECTION=udpin:0.0.0.0:16752 PYTHON_PATH=<venv
  python> node --import tsx --test tests/critical/halContract.test.ts`. First run
  10 pass / 6 fail / 2 skipped; after the bridge fixes 16 / 0 / 2 (see
  docs/audit/HAL.md). Fence and rally are refused on PX4 by design now.
- Firmware: `mavlink_inspector.py --firmware` gets 1.18.0 official through
  REQUEST_MESSAGE(148); 520 is answered UNSUPPORTED (removed in PX4 v1.18).
- `test_sitl_px4_signing.py` (`MOUSE_SITL_PX4_SIGNING=1`,
  `MOUSE_SITL_PX4_LINK=udpin:0.0.0.0:16752`, `MOUSE_SITL_PX4_LINK2=udpin:0.0.0.0:16754`,
  random keys per run): provision with an unsigned SETUP_SIGNING, the key
  applies to both MAVLink instances, signed reads/mode changes obeyed,
  unsigned and wrong-key ones ignored on both, a signed read still works after
  75 s without signed traffic, an unsigned SETUP_SIGNING (new key or all-zero)
  changes nothing, rotation signed with the old key, old key refused, a stale
  rotation changes nothing, signed telemetry stream, signed disable, unsigned
  works again. 2026-12-10 (load ~40): passed. Earlier runs (load 200-380) failed
  and found two bugs: `disable` and `probe` took a signed frame read without the
  key as unsigned (false "signing off"), and PX4 does not advance its signing
  timestamp with a clock, so a minute after the last signed message pymavlink
  rejected everything PX4 sent (bridges now send one signed TIMESYNC first).
  Unlike ArduPilot, PX4 has no unenforced port: a lost key is recovered only by
  deleting `mavlink/mavlink-signing-key.bin` from its storage (SD card) and
  restarting.
- `test_sitl_px4_lost_link.py` (`MOUSE_SITL_PX4_LOSTLINK=1`,
  `MOUSE_SITL_PX4_LINK=udpin:0.0.0.0:16752`, `MOUSE_SITL_PX4_HEARTBEAT=udpin:0.0.0.0:16754`,
  node on PATH): report-only. The server's plan for a PX4 copter (defaults:
  NAV_DLL_ACT 2, COM_DL_LOSS_T 5, NAV_RCL_ACT 2) written with the parameter
  bridge and read back, the telemetry stream as the GCS heartbeat, take-off,
  an L (50 m N, 50 m E) at 15 m, Hold, stream killed. 2026-12-10, two runs:
  PX4 went Hold -> Return after 15.0 and 15.5 s (COM_DL_LOSS_T 5 s plus PX4's
  COM_FAIL_ACT_T 5 s hold-before-action and link-loss detection), climbed to
  30 m, flew straight home (at most 1.3 / 1.2 m off the straight line; closest
  pass to the corner 35.1 / 35.4 m, i.e. no retrace), landed 0.3 / 0.4 m from
  home and disarmed.


- `test_sitl_motor_autoland.py` (with `MOUSE_SITL_FLY=1`, instance 40): owner
  decision 2026-12-08 (DEC-A), critical motor alert -> 5 s countdown -> LAND
  only when the autopilot flies. Hexa X at 30 m, motor 1 cut
  (`SIM_ENGINE_FAIL`), real telemetry stream + `motorAutoLand` + the geofence
  safety dispatcher, driven by `motor_autoland_driver.ts`. Last run (2026-12-09/10):
  GUIDED: alert 1.44 s after the failure, LAND commanded 5.0 s after the
  countdown began, vehicle in LAND 5.6 s after, MODE_CONFIRMED (26.8 m).
  AUTO (mission): alert 1.69 s, command 5.0 s, LAND 5.42 s, confirmed (21.4 m).
  ALT_HOLD: alert 1.51 s, skipped ("pilot or another mode in control"), still
  ALT_HOLD 12 s later. STABILIZE: alert 1.74 s, skipped, still STABILIZE.
  STABILIZE first failed because the fresh SITL came up in CIRCLE and never
  armed; the test now re-asserts GUIDED before each arm attempt.
- `test_sitl_follow_video_loss.py` (with `MOUSE_SITL_FLY=1`, instance 41):
  DEC-B. Ground-mode follow with the simulated camera stalled after 45 s and
  `--video-lost-rtl-s 20`. Last run: hover drift 0.87 m, RTL 20.09 s after the
  loss, countdown 20.0 -> 1.8 s; a pilot switch to BRAKE ends follow and stays
  in BRAKE. First run failed in the test: the track ages out (`occluded`) a
  moment before the video timeout upgrades the reason to `video_lost`.
- `test_sitl_px4_offboard_loss_hold.py` (`MOUSE_SITL_PX4_BINARY`,
  `MOUSE_SITL_PX4_INSTANCE=3`, `MOUSE_SITL_FLY=1`): DEC-C. Refusal offers the
  fix (current 0); the server setter writes 5 and reads it back; follow passes
  the preflight; armed -> refused, unchanged. The armed case first failed with
  "no heartbeat from the vehicle" on a heavily loaded machine (load ~30); it
  passed with `--timeout 20` (the test now passes that).
