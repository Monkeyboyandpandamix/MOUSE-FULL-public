# Hardware abstraction layer (HAL): first cut (2026-12-06), step 2 (2026-12-08)

Routes used to spawn the pymavlink bridges in `scripts/` themselves, each with its own copy of the argv, stdin and output-parsing code. They now call a **vehicle adapter**, and the rules that differ between autopilots are declared in one table.

## Pieces (`server/hal/`)

| File | What it is |
|---|---|
| `types.ts` | `VehicleAdapter`: mission upload/download/validate, fence and rally upload/download, onboard log list/download, `identify` (autopilot, MAV_TYPE, armed state, capabilities from one HEARTBEAT), armed state, firmware info, parameters (list/get/set), and vehicle commands (`arm`, `disarm`, `set_mode`, `reboot`, `takeoff`, `gimbal`, `require_disarmed`). Every call returns `HalResult`: `{ ok: true, data }` or `{ ok: false, reason: "rejected" \| "invalid-response", error }`; vehicle failures never throw. |
| `bridgeAdapter.ts` | `BridgeVehicleAdapter`, the production adapter. It runs the same script, sub-command, arguments and stdin as the routes did, through `safeSpawn` (connection validation, kill deadlines), and reads stdout the same way. Commands go through the server's `runMavlinkVehicleControl`, so they still stop one-shot manual control on the same link first (RI-S5b). |
| `fakeAdapter.ts` | `FakeVehicleAdapter`, one simulated vehicle for tests. Mission content is judged by an injected validator (in the tests, the bridge's own offline `validate`), so the fake cannot drift from the upload's rules. It models what the vehicle stores: the home placeholder and DO_JUMP numbering, taken from the capability table. |
| `autopilot-capabilities.json`, `capabilities.ts` | The capability table: per autopilot (ArduPilot, PX4, generic), the HEARTBEAT `autopilot` values, whether seq 0 is home (placeholder sent, skipped on download), whether CONDITION_CHANGE_ALT is refused, and the DO_JUMP seq offset. `autopilotFromHeartbeat()` returns null for MAV_AUTOPILOT_INVALID (a GCS, camera or gimbal), so capabilities are never guessed. |
| `profile.ts`, `shared/hardwareProfile.ts` | Per-drone hardware profiles (below). |
| `index.ts` | `getVehicleAdapter()` / `setVehicleAdapter()`. `registerRoutes()` installs the bridge adapter; tests install a fake. |

`server/pythonEnv.ts` now holds `PYTHON_EXEC` and `SCRIPTS_DIR` (re-exported by `server/routes/shared.ts`), so the HAL does not import the route module's dependencies.

## One place for the autopilot rules

The mission bridge (`scripts/mavlink_mission.py`) **enforces** the rules and decides them from the vehicle's own heartbeat at upload time. The HAL does not re-implement validation. The table **describes** the same rules, and `tests/python/test_hal_capabilities.py` checks them against the bridge's `build_mission_items` (home placeholder, CONDITION_CHANGE_ALT refusal, DO_JUMP seq offset, and the ArduPilot HEARTBEAT constant). Changing one without the other fails that test. A mutation check (PX4 set to refuse change-altitude and use offset 0) made 2 of its 5 tests fail.

Kept as they were in the bridge: LOITER_TURNS radius in param3, `check_action_ranges`, DO_JUMP mapping, CONDITION_CHANGE_ALT refused for ArduPilot, offline `validate`.

Changed after the PX4 SITL run (2026-12-08/10, below): PX4 now also refuses CONDITION_CHANGE_ALT (`refusesConditionChangeAlt: true`, `bridgeAutopilot: "px4"`; PX4 v1.18 answers `UNSUPPORTED`, and only after the upload has cleared the vehicle's mission), and the table has `legacyFenceRally` (ArduPilot and generic true, PX4 false): the fence and rally bridges speak ArduPilot's FENCE_POINT/RALLY_POINT protocol and `FENCE_*`/`RALLY_*` parameters, so on PX4 they refuse before sending anything (`mavlink_common.legacy_fence_rally_refusal`). PX4 keeps fences and rally points as missions (`MAV_MISSION_TYPE_FENCE`/`_RALLY`), which no bridge implements yet. `test_hal_capabilities.py` checks both against the bridges.

## Hardware profiles

`drone.hardwareProfile` (optional) is stored with the drone record: in `drones.json`, or with `USE_DB=1` in the new `drones.hardwareProfile` column (migration `007_drone_hardware_profile.sql`). It records the autopilot, how it was learned (`manual` or `heartbeat`), MAV_TYPE, flight controller and firmware text. Capabilities are **not** stored: they follow from the autopilot through the table, so a rule fix reaches every drone.

There are two version numbers:

- `schemaVersion` (now 1) is the format. A server refuses a newer format on write (400) and treats one it reads as no profile.
- `revision` belongs to the server: it is 1 on create and goes up by one on each change. A client that sends the revision it read gets **409** if the profile changed since. Unknown keys, capability flags included, are refused.

`POST /api/mavlink/mission/validate` uses a drone's profile when the request names no autopilot but gives `droneId`. A named autopilot still wins, and with neither the default is ArduPilot, as before.

## What moved onto the adapter

- `server/routes/mavlinkMission.ts`: fence upload/download, mission upload/download/validate/diff, rally upload/download, dataflash list/download. Status codes and messages are unchanged, defaults included (a bridge with no error text still gives "Invalid mission bridge response" and the like). Still spawned directly: dataflash analyze/replay and geotagging, which are offline file tools with no vehicle.
- `server/routes.ts`: `runMissionUploadBridge` / `runMissionDownloadBridge`, used by mission automation runs (`missions.ts`) and backtrace.
- `server/routes/drones.ts`: stamps the hardware profile's revision.

### Step 2 (HAL-2, 2026-12-08)

New adapter calls, in both adapters: `startCalibration`, `cancelCalibration`, `detectAirframe`, `uploadScript` (MAVFTP), `inspect` (snapshot or live rates); `getFirmwareInfo` now asks for AUTOPILOT_VERSION (below); `VehicleAction` may carry a `mode` on any action, because the vehicle-action and swarm routes always passed one and the bridge echoes it in its result. The airframe bridge's output is read as before (last JSON line, stderr trimmed). `server/hal/legacy.ts` maps a `HalResult` back to the `{ ok, data, error }` shape of the old runners, with the same default texts, and `server/hal/vehicleCalls.ts` wraps the common calls, so each route's status codes, messages and bodies are unchanged.

Moved onto the adapter:

- `server/routes/mavlinkControl.ts`: `/command` (gimbal), `/vehicle/action`, `/swarm/action`, `/swarm/sync-action`.
- `server/routes/commands.ts`: the route itself never spawned anything; what it runs, `executeUnifiedCommand` in `server/routes.ts`, now sends set_mode/arm/disarm/reboot/takeoff/gimbal, the backtrace AUTO switch and the terminal `param show`/`param set` (with its require-disarmed check) through the adapter. That also covers mission automation and automation scripts, which use the same function.
- `server/routes/mavlinkLinks.ts`: the SiK radio parameter reads and writes (`/radio-sik/status`, `/apply`, `/apply-verify`).
- `server/routes/mavlinkConfig.ts`: parameters (list, get, set, import, export, compare), calibration start/cancel, mode mapping, airframe detect/apply/reconfigure (script upload, parameters, reboot), optional hardware, the require-disarmed check of every setup workflow, inspector snapshot/live.
- Every route that already used the adapter now names the connection (or, for mission validate, the drone), so per-connection selection applies to them too.

Bridge adapter calls still go through `safeSpawn` (connection validation, then the link's signing key, then link-share redirection; kill deadlines), and vehicle commands through the server's `runMavlinkVehicleControl` (manual control on the link is stopped first, RI-S5b). Paths, permissions, command-lease handling, validation, require-disarmed checks, response shapes and error texts are unchanged; `halSetupRoutes.test.ts` and the existing route tests (which fake the process spawner, so they see the real argv) check this.

Left on the old path, on purpose:

- `/api/mavlink/manual-control` (one-shot `manual` processes): they are tracked per link and stopped when a command arrives (RI-S5b), which the adapter's request/response calls do not model. Moving them would change pre-emption.
- `mavlinkLinks.ts` serial passthrough, RTK/NTRIP, GPS inject and SiK modem AT commands: operator-configured external programs (`MOUSE_*_CMD` templates) on a serial port or a long-lived process, not calls to the vehicle.
- The gripper (`servo_control.py` on onboard GPIO) and EKF source set (`gpsDenied.ts`) branches of `executeUnifiedCommand`; `drones.ts` and `gpsDenied.ts` still use `deps.runMavlinkVehicleControl`/`runMavlinkParamBridge` (outside this step).

One input is handled differently: a non-numeric `timeout` query on `/params`, `/params/:name`, `PATCH /params/:name` and the inspector routes used to reach the bridge as `--timeout NaN` (Python's `float()` accepts it; what the wait loops then do was never defined, and the inspector bridge has no kill deadline). It now gets the route's default (12, 8, 8, 6 s). Numeric values are passed as before. The UI always sends numbers or nothing.

## Adapter selection per drone or connection

`server/hal/registry.ts` (`vehicleAdapters`, used by `getVehicleAdapter(target)`): first an adapter assigned to the drone id, then one assigned to the connection string, then one registered for the drone's `connectionType`, then the default (the pymavlink bridges, installed by `registerRoutes()` with the server's vehicle-control runner). Nothing is chosen from guesses: with no assignment every vehicle gets the default, as before, and only `mavlink` is registered (it always means the default). `setVehicleAdapter()` still replaces the default. Tests assign a fake to one connection (`vehicleAdapters.assignConnection`); `halSetupRoutes.test.ts` runs a swarm action across two connections served by two different fakes. Assignments are in memory; nothing yet stores an adapter choice with the drone record.

## Firmware version (AUTOPILOT_VERSION)

`getFirmwareInfo` runs `mavlink_inspector.py --firmware`: the heartbeat, then `scripts/mavlink_autopilot_version.py` asks for AUTOPILOT_VERSION with MAV_CMD_REQUEST_MESSAGE (512, param1 148) and, if that is refused or unanswered in half the time, with MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES (520). Only a reply from the system the request went to counts, and only a flight controller's heartbeat is asked (not a GCS, camera or gimbal). The result has `version` ("major.minor.patch"), `versionType` (official, rc, beta...), the git hash, board/vendor/product ids, and the MAV_PROTOCOL_CAPABILITY bitmask with its flag names (`protocolCapabilityFlags` in `capabilities.ts`). **Missing or unanswered degrades:** the heartbeat part is still returned, `version` and the flags are null, and `versionStatus` says why (`not-answered`, `no-version`, `no-autopilot-heartbeat`). A malformed version string is dropped, not passed on.

`GET /api/mavlink/inspector/firmware?connectionString=` (read-only; System Settings, like the other inspector routes; no command lease) returns the firmware info, the autopilot's capabilities and the profile a heartbeat detection would give; `profileFromIdentity(identity, now, firmware)` fills `firmwareVersion` only with a version the vehicle reported ("4.7.3", or "4.8.0-beta"). Nothing is stored automatically.

Against ArduCopter 4.7.3 SITL (instance 24, `tcp:127.0.0.1:6002`) the bridge answered the first request: version 4.7.3, type official, capabilities 64495, git hash `d9c5097c`, `request_message`. The 520 fallback and the not-answered path are covered by unit tests with a scripted link (`tests/python/test_autopilot_version.py`), not by a real autopilot that refuses 512.

**PX4 v1.18.0 SITL** (SIH quad, instance 5, `udpin:0.0.0.0:16752`): answers the first request (512, param1 148): version 1.18.0, type official, capabilities 59647, `request_message`. It refuses 520 with `MAV_RESULT_UNSUPPORTED` (3) and sends nothing (PX4 v1.18 removed MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES, PX4-Autopilot#27251), so the fallback cannot help on current PX4. PX4 puts its vendor version in bytes 0-2 of `flight_custom_version` and the first 5 bytes of the git hash, little-endian, in bytes 3-7; the bridge reported `000000d6f1dd5a93` and now decodes it for PX4 as `935addf1d6` (commit 935addf).

## Contract tests

`tests/critical/halContractSuite.ts` is the contract; `halContract.test.ts` runs it against the fake (as ArduPilot and as PX4) and against the real bridge adapter.

- **Offline part** (always runs): validate accepts and refuses with the upload's rules; CONDITION_CHANGE_ALT is refused exactly where the table says; a malformed connection string is refused before any vehicle call; a link with nothing on it gives a refusal with a message.
- **Vehicle part**: identify, armed state and firmware info from the heartbeat; `require_disarmed`; a mission reads back as uploaded (order, positions, hover time, DO_JUMP target, home iff seq 0 is home); a refused mission leaves the vehicle's mission alone; fence and rally round trips; parameter set/get and unknown-parameter refusal. For the bridge adapter this part runs only with `MOUSE_SITL_CONNECTION` set (SITL only: it changes the mission, fence, rally points and FENCE_MARGIN, then restores FENCE_MARGIN).

**Run on 2026-12-06 against ArduCopter 4.7.3 SITL** (`MOUSE_SITL_CONNECTION=tcp:127.0.0.1:5770 PYTHON_PATH=/usr/bin/python3`, pymavlink 2.4.49): **12/12 pass** for the bridge adapter. That run caught one bug the fake had hidden: `identify` looked for the heartbeat at the top level, but `mavlink_inspector.py` nests it under `snapshot`. It is fixed, and a unit test pins the real output shape.

Step 2 added to the contract: every new call refuses a malformed connection before any vehicle call and gives a refusal with a message on a link with nothing behind it; on a vehicle, the parameter list is `[{name, value}]`, firmware info has a version only when the vehicle reported one (otherwise a reason), the inspector gives a snapshot and live counts, and airframe detection reads FRAME_CLASS on ArduPilot and refuses elsewhere. Calibration and script upload run on the fakes only (`setupWrites`): on a shared SITL they would disturb other users. **Run on 2026-12-08 against ArduCopter 4.7.3 SITL** (instance 24, `MOUSE_SITL_CONNECTION=tcp:127.0.0.1:6002`, pymavlink from the SITL venv): **16 pass, 0 fail, 2 skipped** (the two fake-only tests) for the bridge adapter. `halSetupRoutes.test.ts` covers the moved routes' behaviour on fakes: calibration (disarmed check first, armed/no-heartbeat 409 with nothing sent, refusals recorded as failed, the old default texts), airframe (detect, apply only when disarmed, motor-matrix script before any parameter, failed upload changes nothing, failed write blocks the reboot, reconfigure), vehicle actions, dispatched commands (terminal param set still refused while armed), swarm across two adapters, SiK, parameters and the firmware route.

**Run against PX4 v1.18.0 SIH SITL** (2026-12-08, instance 5, `MOUSE_SITL_CONNECTION=udpin:0.0.0.0:16752`, an extra `onboard` MAVLink instance; pymavlink 2.4.50 from the SITL venv): first run **10 pass, 6 fail, 2 skipped**. The failures were real bridge bugs, now fixed (`tests/python/test_px4_bridges.py`): (1) the mission download never sent the final MISSION_ACK, so PX4 stayed in its transfer state and answered the next upload "Busy" (ArduPilot tolerates it); (2) the parameter bridge read PX4's integer parameters as floats (PX4 sends INT32 byte-wise: COM_DL_LOSS_T = 10 read as 1.4e-44) and wrote them as REAL32, which PX4 refuses ("param types mismatch"): every PX4 integer write failed, the lost-link plan included; it now reads the parameter's type first and encodes to match on PX4 only; (3) fence and rally upload failed with misleading errors ("Unable to read FENCE_ENABLE"; now a clear refusal); (4) PX4 refuses CONDITION_CHANGE_ALT (table corrected, refused offline); (5) the contract used FENCE_MARGIN, which PX4 does not have (the suite now uses NAV_ACC_RAD on PX4); (6) `require_disarmed` timed out once at 4 s with the host at load ~200 (PX4 heartbeats 1.5 s apart); it passed in the next runs. After the fixes: **16 pass, 0 fail, 2 skipped** (calibration and script upload, fake-only). The fakes and the ArduCopter contract still pass offline; the ArduCopter vehicle part was **not re-run** after these changes (ArduPilot SITL was not available to this run).

Also found on PX4 while testing signing: `mavlink_vehicle_control.py set_mode` passed pymavlink's PX4 mode tuple as one argument, so **every PX4 mode change** (including RTL/LAND/hold from the geofence enforcer and the Commands panel) failed with "required argument is not a float". Fixed by spreading the tuple; ArduPilot's integer mode is passed as before. Seen working after the fix: POSCTL and LOITER (Hold) confirmed from the heartbeat.

`halRoutes.test.ts` drives the real Express app with a fake adapter installed: the mission, fence and rally routes reach the adapter, refusals keep their status codes, the default messages are unchanged, profiles get their revision and conflict handling, and validate follows the drone's profile. 5 of its 6 tests fail on the pre-HAL code. The sixth pins the old default messages, so it passes on both.

## Limits

- `identify` and `getFirmwareInfo` use `mavlink_inspector.py`, which takes the first HEARTBEAT it hears. If that comes from a GCS or camera, the result says "unknown" (null) and no version is asked for; it does not guess.
- Only the pymavlink adapter exists. Per-drone selection is in place (above), but no adapter for a non-MAVLink vehicle has been written, and adapter choices are not persisted with the drone.
- On PX4 the bridges cannot upload or download fences and rally points (refused, see above), and the contract's calibration and script-upload tests ran on the fakes only.
