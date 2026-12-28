# Lost-link return ("no signal follow-back")

What a drone does **by itself** when it loses this ground station (and, if
chosen, the pilot's RC link). It is set up per drone in Geofencing >
Lost-link return (`POST /api/mavlink/failsafe/lost-link`, System Settings
permission, vehicle disarmed, every value read back). Nothing is changed until
someone presses Apply for that drone: it is opt-in per drone.

The reaction always runs on the flight controller. Once the link is gone the
server cannot command the vehicle, so the server only *configures* the
vehicle's own failsafe while it is on the ground. If the server is down or
cannot reach the vehicle, the vehicle's failsafe still acts: it is the
backstop, and nothing here replaces or weakens it.

The failsafe only arms while the vehicle hears ground-station heartbeats: keep
the drone's telemetry stream running (it sends them as system 255). ArduPilot
vehicles whose `MAV_GCS_SYSID` excludes 255 are reported, never changed.

## Actions by autopilot

The autopilot and vehicle type are read from the heartbeat (MAV_AUTOPILOT,
MAV_TYPE) each time; nothing is assumed from the drone record.

| Vehicle | Retrace path, else RTL | Retrace path, else land | Return home directly | Land |
|---|---|---|---|---|
| ArduCopter | SmartRTL (flown path), else RTL: `FS_GCS_ENABLE=3`, `FS_THR_ENABLE=4`, `SRTL_POINTS` | SmartRTL, else Land | RTL | Land |
| ArduRover | SmartRTL, else RTL (`FS_ACTION=3`) | SmartRTL, else Hold | RTL | Hold |
| ArduPlane | **Mission return path** (below): `FS_LONG_ACTN=1`, `RTL_AUTOLAND=4` + appended return path | Refused (a fixed-wing needs a planned landing) | RTL (`FS_LONG_ACTN=1`) | AUTOLAND (`FS_LONG_ACTN=5`) |
| PX4 copter / plane | **Return along the mission** (below): `NAV_DLL_ACT=2`, `RTL_TYPE=2` | Refused (PX4's fallback is a direct return, not a landing) | Return (`NAV_DLL_ACT=2`) | Land (`NAV_DLL_ACT=3`) |
| VTOL (MAV_TYPE 19-25), either autopilot | Refused | Refused | as plane | as plane |
| PX4 rover, submarine, other | Refused | Refused | Refused | Refused |

Owner decision 2026-12-08: build route retrace for ArduPlane (as a mission of
loiter-free waypoints) and PX4, opt-in per drone like Copter, simulator-tested.
Copter and Rover behaviour is unchanged.

## ArduPlane: mission return path

ArduPlane has no SmartRTL. Its own way to come home along a planned route is a
mission *return path*: a `DO_RETURN_PATH_START` item followed by the route home.
With `RTL_AUTOLAND = 4`, every RTL switches to AUTO and rejoins that path at the
leg closest to the aircraft (`AP_Mission::jump_to_closest_mission_leg`,
`ArduPlane/mode_rtl.cpp`, ArduPilot 4.7). A lost ground link starts that RTL
through ArduPlane's own long failsafe (`FS_GCS_ENABL=1`, `FS_LONG_TIMEOUT`,
`FS_LONG_ACTN=1`); RC loss the same way (`THR_FAILSAFE=1`). `FS_SHORT_ACTN` is
not changed.

On Apply the server (`server/services/retrace.ts`,
`scripts/mavlink_retrace_mission.py`):

1. refuses if the vehicle is armed, or if `RTL_AUTOLAND` is already 1, 2 or 3
   (RTL already uses a `DO_LAND_START` landing that this would replace);
2. reads the mission as raw MISSION_ITEM_INT fields and refuses if it has a
   landing (`NAV_LAND`, `DO_LAND_START`), VTOL items, its own
   `DO_RETURN_PATH_START`, no waypoints, or no home yet;
3. builds the return path: the mission's positioned waypoints in reverse, all as
   plain fly-through `NAV_WAYPOINT`s (no hover, no loiter, no hold time); a point
   is dropped when its leg would be shorter than one turn diameter
   (`max(WP_RADIUS, 2 x |WP_LOITER_RAD|, 50 m)`), which also removes
   zero-length legs; altitudes keep their frame and are floored at 30 m;
   the path ends with a leg home and `NAV_LOITER_UNLIM` over home (radius
   `WP_LOITER_RAD`), which is what ArduPlane's RTL does. It never ends with a
   `NAV_RETURN_TO_LAUNCH` item: with `RTL_AUTOLAND = 4` that would loop RTL ->
   return path -> RTL;
4. uploads the operator's items unchanged plus the return path, but only if the
   vehicle's mission is still the one read; reads the whole mission back and
   fails unless every item matches (a mismatch was caught this way in SITL: see
   below);
5. only then writes the parameters, each read back.

Consequences the operator must know (shown on the card):

- **Apply again after every mission upload**: a new mission replaces the return
  path, and the card then shows the drone as not set up.
- `RTL_AUTOLAND = 4` applies to **every** RTL (battery failsafe, the RTL
  button), not only to a lost link.
- It retraces the *mission* route, not every metre flown: on a flight without a
  mission (or in FBWA/manual far from it) the rejoin point is the nearest leg of
  the return path; with no return path ArduPlane flies its plain RTL.
- At the end of a normal mission the aircraft continues into the return path
  and flies the route back before circling over home (previously: straight RTL).
- If the ground link is lost **before takeoff**, ArduPlane's failsafe (with
  `FS_GCS_ENABL=1`, as before) switches to RTL on the ground, which now moves
  the mission to the return path: seen in SITL. Before arming in AUTO, check
  that the mission's current item is the takeoff (the test sets it).

## PX4: Return along the mission (native)

PX4 v1.18 has the mechanism built in: `RTL_TYPE = 2` makes Return follow the
mission (`src/modules/navigator/rtl.cpp`, `rtl_mission_fast_reverse.cpp`):
from a mission, back to the last position item reached and then backwards to the
first, then land at home; with a planned mission landing (`DO_LAND_START`/land
item), forward along the mission to that landing; with no valid mission, a
direct return. `NAV_DLL_ACT` has no "mission" option (0 Disabled, 1 Hold,
2 Return, 3 Land, 5 Terminate, 6 Disarm), so a ground-station-uploaded
retrace mission flown in AUTO.MISSION could not be started by a lost link at all
(the server cannot switch modes once the link is gone). The native route is
therefore used, and **nothing is uploaded**: the parameters are `NAV_DLL_ACT=2`,
`COM_DL_LOSS_T` (5-300 s), `NAV_RCL_ACT=2` when RC loss is chosen, and
`RTL_TYPE=2`.

- `RTL_TYPE` applies to every Return (battery, RC loss, the Return button).
- The card shows what PX4 will do with the mission currently on the vehicle
  (no mission: direct return; landing in the mission: forward to it).
- `COM_DLL_EXCEPT` (modes in which PX4 ignores a lost link, e.g. Mission) is
  reported as a warning and never changed.
- Found while testing: the parameter bridge sent every PX4 value as REAL32,
  which PX4 ignores for integer parameters (`NAV_DLL_ACT` timed out). It now
  reads the parameter's type first and encodes integers byte-wise, as PX4
  expects, and decodes them on read (`scripts/mavlink_params.py`).

## Verified in simulation (no hardware)

See `tests/sitl/README.md` for how to run them.

- ArduCopter 4.7.3 SITL, `test_sitl_lost_link.py` (2026-12-07): SMART_RTL after
  the link cut, back past the corner of an L, landed at home.
- ArduPlane 4.7.3 SITL, `test_sitl_lost_link_plane.py` (2026-12-09, `-I45`):
  the return path written and read back, parameters set and read back, ground
  link cut 300 m past B on the leg B -> C: RTL 4.5 s after the cut
  (`FS_LONG_TIMEOUT` 5 s), AUTO at once ("Return path started"), back past B
  (12 m) and A (16 m), where the straight line home passes 187 m and 367 m
  away; then circling over home at 96-97 m. Found on the way: ArduPlane stores
  the location-less `DO_RETURN_PATH_START` with frame 0, so the read-back
  refused frame 2 (the generator now sends 0); and the on-the-ground failsafe
  behaviour noted above.
- PX4 v1.18 SIH quad, `test_sitl_lost_link_px4.py` (2026-12-09, instance 1):
  parameters set and read back through the server's parameter bridge (after the
  integer fix), ground link cut half way B -> C. The quad finished the mission
  (Hold at C) before PX4 acted; Return 14.6 s after the cut (`COM_DL_LOSS_T`
  5 s; the extra time was not investigated), then back past B (2.3 m) and A
  (2.4 m), where the straight line home passes 25.7 m from B, and landed 1.1 m
  from home.
- PX4 fixed-wing (SIH airplane): not verified: in two attempts (instance 2, 2026-12-09) the SIH airplane never armed within 60 s and then 180 s (PX4 reported "no heading reference" and "No connection to the GCS"); not investigated further. PX4 fixed-wing retrace is therefore planned from the PX4 source only.

Not tested: real aircraft, real radios, ArduPlane quadplanes and PX4 VTOLs
(refused), terrain-frame missions in flight (unit-tested only).
