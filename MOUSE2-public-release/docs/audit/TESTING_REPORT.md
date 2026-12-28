# Testing, coverage, build and dependency report (2026-12-05)

All figures below were measured in a scratch mirror with a fresh `npm ci --ignore-scripts` (see AUDIT_PROGRESS.md for why).
Node 22, TypeScript 5.6.3. Counts updated at the end of pass 4.

SITL: `tests/sitl/` run once on 2026-12-05 against ArduCopter 4.7.3 SITL (macOS arm64, pymavlink 2.4.50): **9 / 9 pass** (5 ground, 4 simulated flight with `MOUSE_SITL_FLY=1`), MAVLink2 signing **5 / 5** (`test_sitl_signing.py`: signed bridge obeyed, unsigned ignored, wrong key refused, signed telemetry stream, key removed afterwards), the server end-to-end tests (`test_sitl_server.py`: login, GUIDED/arm/takeoff through `/api/commands/dispatch`, geofence enforcer hold fed by posted flight logs and, separately, by the server's own telemetry stream, abort → LAND) pass 2/2, and the stabilization trial fails as expected (STAB-1: the browser stabilizer pushes a LOITER hover ~50 m downwind; the flight controller alone holds within 0.03 m). On 2026-12-06 a mission round trip (takeoff, patrol, DO_JUMP, RTL) was uploaded and read back: ArduPilot stored the 35 m patrol radius and jump target 2 with the fixed bridge, and radius 0 with the old one (MISSION-PARAMS). The first run failed 4 of 5 ground tests and exposed two bridge bugs (SITL-1, SITL-2), both fixed.

CSP: the production build (`node dist/index.cjs`) was driven in a browser with the full policy, report-only and then enforced (`CSP_ENFORCE=1`). All 22 sidebar panels and a real tesseract OCR pass (worker, wasm, language data) ran with zero violations after the RI-SEC9b fixes. Google sign-in and TF.js model downloads were not exercised.

Armed-state guards (2026-12-06, ArduCopter SITL, same build): disarmed → `require_disarmed` passes; armed in GUIDED → `require_disarmed`, `reboot` and the firmware bridge's armed check refuse; after disarm → passes.

Lost-link return (2026-12-07, ArduCopter SITL, `test_sitl_lost_link.py`): with the ground-station heartbeat coming from the server's telemetry stream and the copter in LOITER after an L-shaped flight, killing the stream put the vehicle in SMART_RTL 4.5 s later (timeout 5 s); it flew back through the corner of the L (0.2 m) and landed at home. The first run failed on a test bug (home read before the GPS fix), fixed. Rerun after merging the follow, GPS-denied and airframe branches (all three change the telemetry stream): 3 passes in a row (SMART_RTL after 4.7-4.8 s, corner 0.1-0.4 m, landed at home). The first two attempts on a freshly started simulator failed before the link was cut (connection reset by SITL; then the vehicle not reaching the second leg in time), so they did not exercise the failsafe; the test now reports mode, position and flight-controller messages when it times out. Pass 5 suites in the mirror: tsc clean; server 355 pass / 7 skipped / 0 fail; client 92/92; Python 90/90; build OK.

Link share (2026-12-07, RI-S5b, ArduCopter SITL `-I24`, `test_sitl_link_share.py`): one single-client SITL TCP port shared by the telemetry stream, a manual-control session fed every 100 ms, two one-shot mode changes and an observer. Passed 2 / 2: throttle override seen 61 times in 4 s, largest gap 0.11 and 0.13 s (before: 4-5 bursts per 3 s), 0 CRC errors, both mode changes accepted. The first run found a bug (a serial read timeout applied to TCP sockets, so the share could not open a TCP link); fixed before these runs. Suites after this change, in the mirror: `tsc` clean; `npm test` 449 (442 pass, 7 skipped, 0 fail); client 103 / 103; Python 234 (4 skipped); build passes.

Pass 5 fixes (2026-12-08, merged branch, scratch mirror): `tsc` clean; `npm test` 523 (516 pass, 7 skipped, 0 fail); client 114 / 114; Python 285 (4 skipped); build passes; `npm audit --omit=dev` 0. SITL on the merged code: frames and motor loss 6/6 (app alert 1.4 s after the failure); PX4 follow 6/6 including the lost-target hover (30 s in Offboard, 0.71 m drift). Terminal `param set`, per-drone signing rotation and the lost-link ID check were each run against ArduCopter SITL by their builds (see AUDIT_PROGRESS.md).

COV-6 (2026-12-08, scratch mirror): `tsc` clean; `npm test` 554 (547 pass, 7 skipped, 0 fail); client 154 / 154 in 26 files; Python 285 (4 skipped; one run failed the timing test `test_resends_until_expiry_then_stops` at load average ~57, it passed on the immediate re-run; no Python code changed); build passes. New: `mavlinkMissionRoutes.test.ts` (15), `googleRoutes.test.ts` (12), `dbStorageRace.test.ts` (4), and client `AutomationPanel` (11), `MappingPanel` (8), `SettingsPanel` (12), `VideoFeed` (9).

Not run anywhere: any hardware test. PX4 SITL: v1.18 SIH only (GPSDN-PX4, FOLLOW-PX4).

PX4 SITL (2026-12-06/07): PX4-Autopilot **v1.18.0** (official repository, tag build), headless SIH quad (`PX4_SIM_MODEL=sihsim_quadx`, `make px4_sitl`), macOS arm64, pymavlink 2.4.50, Python 3.14. Other applications kept this host at load average 600-950 on 8 cores, so SIH ran at 0.14-0.2x real time; every PX4 run used `MOUSE_SITL_TIME_SCALE=8` (stretches the tests' wall-clock waits and the bridges' `--timeout`, nothing else).

- First ground run, unmodified code: **1 / 5 pass** (mission rejected, fence and rally failed with misleading errors, every mode change failed). Takeoff, geofence hold and the server stream were then checked by hand and in the flight and server tests. Real bugs found and fixed, each with a unit test that fails on the old code (commits 006617a, f2d060f):
  - PX4-1: every `set_mode` failed ("required argument is not a float"): pymavlink's PX4 mode tuple was passed to `set_mode()` whole. LAND, RTL, hold and abort could not be commanded on PX4.
  - PX4-2: the server's ArduPilot mode names (GUIDED, AUTO, BRAKE, ...) were "Unknown mode" on PX4. They now map to PX4 modes (GUIDED → Hold, AUTO → Mission) only when the vehicle lacks the mode; the reply names both.
  - PX4-3: takeoff to 15 m was **accepted but the vehicle never climbed** and auto-disarmed (PX4 log: "Already higher than takeoff altitude"): PX4 reads NAV_TAKEOFF param7 as AMSL (home was 489 m) and finite param5/6 as a target lat/lon. PX4 now gets home AMSL + height and NaN position; with no known home altitude the takeoff is refused, not sent. SITL: climbed to 15.0 m.
  - PX4-4: geofence **hold did not stop a PX4 vehicle flying a go-to**: PX4 flies DO_REPOSITION inside Hold (LOITER), so asking for LOITER again changed nothing; in SITL it flew on past 54 m. Hold on PX4 is now DO_REPOSITION "pause" (change-mode flag, NaN position); success needs the ACK and Hold. SITL (test_c, final code): the vehicle stopped more than 20 m short of the go-to target and stayed stopped.
  - PX4-5: any mission with an ROI item was rejected (INVALID_PARAM5_X): PX4 now gets DO_SET_ROI_LOCATION.
  - PX4-6: the server telemetry stream counted **0 rows**: PX4 sends VFR_HUD airspeed NaN, Python wrote a bare `NaN`, and the server's `JSON.parse` dropped the row (63/63 rows rejected in a 20 s capture; 63/63 accepted after the fix). The server geofence therefore got no positions from the stream on PX4.
  - Fence and rally use ArduPilot's FENCE_POINT/RALLY_POINT protocol and parameters, which PX4 does not have. They now refuse PX4 up front ("not supported on PX4; nothing was sent") instead of "Unable to read FENCE_ENABLE". PX4 fence/rally upload is **not implemented** (see REMAINING_ISSUES PX4-FENCE).
- Test assumptions made autopilot-specific (not bugs): no home item at seq 0 on PX4; Hold instead of BRAKE; go-to by DO_REPOSITION (PX4 takes position targets only in Offboard); PX4 refuses POSCTL until stick input is flowing, so the manual-session test starts the sticks first; after the session PX4's manual-control-loss failsafe takes it to Hold (seen: LOITER) instead of ArduPilot's LOITER braking; the stabilization trial is skipped (it uses ArduPilot SITL's wind and RC port).
- Final runs on the fixed code: bridges **9 / 9 pass** (5 ground, 4 simulated flight: abort → LAND descends and disarms, in-air disarm refused and reported refused, geofence hold stops a go-to, manual session moves the vehicle and stops sending at expiry), twice (before and after the scratch rebuild). Server end-to-end **2 / 2 pass** (GUIDED → Hold, arm, takeoff via `/api/commands/dispatch`; hold engaged 71.5 m from home with posted flight logs and 72.9 m with the server's own stream, 60 m zone; abort → LAND). An earlier server run before PX4-6 was fixed: 1 / 2 (stream test failed, 0 rows).
- Not run against PX4: MAVLink signing (`test_sitl_signing.py`), fence/rally upload (refused), fixed-wing/VTOL airframes, the browser UI.

ArduCopter regression after these changes (2026-12-07, ArduCopter 4.7.3 rebuilt from tag Copter-4.7.3, same platform, `MOUSE_SITL_TIME_SCALE` 4 for the bridges and 2 for the server): bridges **9 / 9 pass**, stabilization trial fails as expected (53.6 m drift with the browser stabilizer vs 0.01 m without), server end-to-end **2 / 2** (hold at 89.9 m poster and 82.5 m stream; the first is just inside the test's 90 m limit), signing **5 / 5**.

Server end-to-end SITL test, re-run after RI-S5b: it first failed on both the new build and the previous commit (stops at 92-123 m against the 90 m limit, one false hold right after takeoff, one timeout). Cause in the test harness: it centred the zone on the vehicle's position *before* arming, which on a freshly started SITL can predate GPS lock, so the zone (and the distance measured from it) was off. The zone is now created once the vehicle is armed. Re-run on a fresh SITL (machine load average ~80 from other applications): **2 / 2 pass**, hold at 83.8 m (poster) and 84.8 m (stream), in line with the earlier 83-89 m.

Note: in the owner's own checkout (with its local `.env` and `data/`), `tests/critical/telemetryStream.test.ts` hangs at import; it passes in 1.4 s in the clean mirror. All counts below are from the mirror.

## Baseline (before the audit)

- **Tests:** `tests/critical/` held 4 files. `authStore.test.ts` **failed** on a clean checkout because it depended on a default password committed in `data/auth_users.json`.
- **Python tests:** none.
- **CI:** none.
- **Coverage:** never measured.

## Now

| Check | Command | Result |
|---|---|---|
| Typecheck | `npx tsc --noEmit` | 0 errors |
| TS tests | `npm test` | **258 pass, 0 fail, 7 skipped** (265 in 36 files; the 7 are the bridge adapter's vehicle contract, which runs only with `MOUSE_SITL_CONNECTION` and passed 12/12 against ArduCopter 4.7.3 SITL on 2026-12-06). New in HAL-1: the vehicle adapter contract (fake as ArduPilot and PX4, real bridges offline), mission/fence/rally routes through the adapter with unchanged messages, hardware-profile revisions and conflicts, capability detection from heartbeats. Earlier: auth, sessions, authorization matrix, geofence, redaction and headers, spawn/SSRF/path guards, command templates, backtrace, login lockout, flight-dynamics math, command service, plugin runner, idempotency, connection validation, route inventory, manual control, battery curve, navigation estimator, stabilizer actuation gating and mapping, server telemetry streams, on-demand SRI-pinned OCR loading, CSP report logging, geofence feed status, login lockout shared across instances, manual-control preemption and latest-wins queue, accessible names of client controls and form fields, theme and toast colour contrast, keyboard access to maps and drag handles, no controls nested in role=button, the real Express app over HTTP (sessions, login limits and lockout, authorization by path spelling, validation before bridges, body limits, headers), one data directory, one HTTP probe per route module, behaviour of missions and waypoints (validation, partial updates, cascade delete), user administration (create, disable, role change, password reset and delete each end the account's sessions; no self-disable) cloud configuration (secrets never returned; service-account path limited to `.json` files), drones (validated partial edits, position updates), team messages (DMs reach only their parties, sender/admin-only edits, earlier text of edited or deleted messages kept from recipients) and automation (scripts owned by their author, takeoff altitude ceiling), flight sessions and media (edits do not reset defaults; client-supplied paths never uploaded), file storage under concurrent writes (no lost changes, atomic writes, corrupt files refused), text-to-speech command building (no option or PowerShell injection), recorded telemetry validation and list limits, 3D-mapping frame input, camera settings, stabilization/servo input validation, no route shadowed by an earlier parameterised route, MAVLink parameter names and import size, the serial passthrough connection, and configuration workflows (airframe, mode mapping, optional hardware, calibration) stopping unless the vehicle is confirmed disarmed, and geofence altitudes left blank meaning no limit rather than 0 m |
| Client tests | `npm run test:client` | **72 / 72 pass** in 13 files (Vitest 4, jsdom, Testing Library): flight-control deck (viewers get no controls, arm-only users cannot fly or abort, ABORT always available to flight controllers, takeoff/land only when armed, arm state follows telemetry), command dispatch (no command without a connection, success only on ACK, server refusals surfaced), survey pattern generation (lanes inside the area, cross lanes, corridor geometry at any latitude, compass heading), server geofence feed card (viewer sees state but no controls, start sends the trimmed link, stop targets this drone only, stale feed shown as a warning), map keyboard access on a real Leaflet map (label, Enter/Space place at the centre, nested keys ignored, crosshair removed on unmount), card and drag-handle keyboard helpers, no-fly-zone geometry and the avoidance planner, and the Geofencing panel (zone creation keeps a 0 m floor and a blank ceiling as no limit; zero/negative radius, out-of-range coordinates and floor above ceiling refused; no editing without the permission), the Mission Planning panel (waypoints added at the altitude typed, 0 m included; blank altitude and cleared action fields refused; numeric action parameters saved) waypoint action-parameter parsing, the selected-drone store (no re-announcement loop), keyboard panning limits for the zoomed camera image, and axe-core (WCAG A/AA) on the flight-control deck, geofence feed card, Geofencing and Mission Planning panels |
| Python tests | `npm run test:python` | **88 / 88 pass** (HAL capability table checked against the mission bridge; MAVLink2 signing key derivation, timestamps and connection setup, telemetry stream rows, runtime dependency check, ACK matching, autopilot-heartbeat filtering, str/bytes param ids, manual-control session, BME688 baseline and labelling, mode confirmation, armed-state checks (require_disarmed, reboot refused while armed, takeoff ceiling setting), firmware flashing refused while armed and uploader timeout, mission build/validation (loiter radius in param3, per-action ranges, jump targets per autopilot, change-altitude refused for ArduPilot) and upload protocol, fence layout and fail-safe restore, rally units) |
| Production build | `npx tsx script/build.ts` | Pass. Client 22 s; `dist/index.cjs` is 1.3 MB; the largest chunk is TF.js at 1.07 MB |
| Desktop package (macOS arm64) | `CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --config electron-builder.config.cjs --mac dir --arm64`, then the app run with `--user-data-dir` and driven over DevTools | Build fails on the old config (cannot load). After ELECTRON-PKG: builds; server healthy in ~12 s on a loaded machine; login, drone, Geofencing panel, IPC, pop-up denial, navigation block, open and save dialogs work; Cmd+Q exits and stops the server. Unsigned; DMG, x64, Windows and Linux not built |
| Prod dependency audit | `npm audit --omit=dev` | 63 (5 critical, 32 high) before; 29 (0 critical, 9 high) after pass 1; **13 (0 critical, 4 high, 9 moderate)** after the zod 4 upgrade in pass 4. The rest are grpc-js and uuid inside Firebase/Google libraries, not reachable here (see DEP-002b) |

## Coverage (Node built-in V8 coverage, `npm run test:coverage`)

**Re-measured 2026-12-08 (COV-6), before and after in the same mirror: files loaded by the Node tests 79.51 → 82.28% lines, 77.46 → 77.61% branches, 73.70 → 77.56% functions.** 90% is not reached.

| File | Lines before | Lines after | Branches after | Functions after | Tests |
|---|---|---|---|---|---|
| `routes/mavlinkMission.ts` | 66.74 | 74.78 | 88.97 | 77.78 | `mavlinkMissionRoutes.test.ts`, `halRoutes.test.ts` (the rest is dataflash analyze/replay and geotag, which spawn Python) |
| `routes/google.ts` | 47.47 | 93.04 | 74.65 | 100 | `googleRoutes.test.ts` |
| `googleAuth.ts` | 61.24 | 88.55 | 71.72 | 96.97 | `googleRoutes.test.ts` |
| `googleDrive.ts` | 38.57 | 83.33 | 58.97 | 90.91 | `googleRoutes.test.ts` |
| `googleSheets.ts` | 40.47 | 67.32 | 72.22 | 53.33 | `googleRoutes.test.ts` |
| `storage/dbStorage.ts` | 43.41 | 78.73 | 55.36 | 59.43 | `dbStorageRace.test.ts` |

Google calls in `googleRoutes.test.ts` go to a fake transport (`google.options({ adapter })`, plus the OAuth2 code exchange and refresh replaced on the client prototype); any other outbound HTTP(S) or fetch to a non-loopback host is refused and fails the file. Client coverage is still not measured (no `@vitest/coverage-v8`; not added).


**Re-measured 2026-12-06 (pass 4, after the route-coverage work): files loaded by the Node tests: 72.84% lines, 74.45% branches, 65.82% functions** (earlier the same day: 69.18 / 71.75 / 61.49; pass 1: 66.67 / 70.65 / 46.13). The four weakest safety-relevant modules now have behaviour tests over HTTP with a fake bridge behind `safeSpawn` (`tests/critical/support/routeHarness.ts`):

| File | Lines before | Lines after | Branches after | Tests |
|---|---|---|---|---|
| `routes/commands.ts` | 41.8 | 96.1 | 76.7 | `commandRoutes.test.ts` |
| `routes/mavlinkControl.ts` | 43.9 | 92.5 | 82.8 | `mavlinkControlRoutes.test.ts` |
| `routes/mavlinkLinks.ts` | 38.0 | 95.3 | 80.9 | `mavlinkLinkRoutes.test.ts` |
| `services/FCStateService.ts` | 32.2 | 100.0 | 90.0 | `fcStateService.test.ts` |

They cover authorization per role, input refused before any process starts, ACK handling (accepted, IN_PROGRESS, refused, missing), bridge failures (error JSON, garbage output, spawn failure, hang/timeout), the command lease and the rate limit. Four bugs found and fixed: CMD-TAKEOFF-ALT, LEASE-KEY, SIK-OVERRIDES, SWARM-SYNC (AUDIT_PROGRESS.md). Lowest safety-relevant module now: `routes/mavlinkMission.ts` 34.7% (owned by a parallel session). Client and Python coverage are not instrumented (no V8 coverage provider for Vitest is installed; `coverage.py` is not installed). Under the parallel full run, `httpRoutes.test.ts` "one address gets five login attempts a minute" failed once with `ECONNRESET` and passed alone; treat it as a known flake. On 2026-12-06 `npm run test:client` timed out 4-13 tests (5 s default) in `GeofencingPanel`/`MissionPlanningPanel` while the machine's load average was ~800 from parallel sessions; all 72 pass with `--testTimeout=30000`.

Per file (pass 1 values below; for current per-file values run `npm run test:coverage`):

| File | Line % | Branch % |
|---|---|---|
| `redact.ts` | 100 | 100 |
| `permissions.ts` | 100 | 100 |
| `securityHeaders.ts` | 90.2 | 85.7 |
| `flightDynamics.ts` | 89.1 | 78.5 |
| `commandService.ts` | 88.9 | 76.0 |
| `geofenceEnforcer.ts` | 86.7 | 70.0 |
| `middleware.ts` | 80.2 | 73.5 |
| `authStore.ts` | 73.3 | 65.9 |
| `sessionStore.ts` | 70.4 | 77.8 |

**Project-wide coverage is far below 90%, and the target is not met.** The reasons:

- The route handlers (now in `server/routes/*.ts`) are loaded through the HTTP test, but most routes are only probed once per module, not tested.
- The client (about 38.7k lines) has a test runner (Vitest) since pass 4 but only 4 test files.
- Of the Python scripts, only the vehicle-control, mission, fence and rally bridges (and `mavlink_common.py`) are tested.

V8 reports only files that were loaded, so no honest project-wide percentage exists yet. A realistic plan to reach 90% is in REMAINING_ISSUES.md, under "Programme scope not started".

## Verification levels

| Level | What it covers |
|---|---|
| Automated tests | Everything in the AUDIT_PROGRESS issue table marked with a test file |
| Simulation (SITL) | ArduCopter 4.7.3 and PX4 v1.18.0 (SIH quad) via `tests/sitl/`; see the SITL paragraphs at the top. PX4 fence/rally and signing not covered |
| Hardware | **None** |

## CI

None. The GitHub Actions workflows (`ci.yml`, `sitl.yml`) were removed on
2026-12-27 at the owner's request. The checks they ran are run locally:
`npx tsc --noEmit`, `npm run test:coverage`, `npm run test:client`,
`npm run test:python`, `npm audit --omit=dev --audit-level=critical`, a
build, and `npm run check:secrets` (the credential guard).

## Pass 6 final run (2026-12-08, merged branch: signing restart, dependency move, HAL step 2, coverage pass and its follow-up fixes)
- `npx tsc --noEmit`: clean. `npm run build`: passes.
- `npm test`: 597 tests, 584 pass, 0 fail, 13 skipped (SITL-only contract and opt-in tests).
- Client (`vitest`): 26 files, 155 tests, all pass.
- Python: 294 tests, OK (4 skipped).
- `npm run test:coverage` (server, files the Node tests load): lines 83.78 %, branches 78.31 %, functions 79.12 % (pass 5: 79.51 / 77.46 / 73.70). 90 % is not reached. Client and Python coverage are not measured (no coverage tool installed for them).
- Not re-run on this merged code: SITL suites (the HAL bridge contract ran against ArduCopter SITL on its branch: 16 pass, 2 skipped), hardware.

## Cleanup pass run (2026-12-08, after removing unused imports and dead code)
- `npx tsc --noEmit`: clean. `npx tsx script/build.ts`: passes.
- `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`: 200 diagnostics before, 47 after. The remaining ones are listed in AUDIT_PROGRESS.md under "Cleanup pass".
- `npm test`: 597 tests, 584 pass, 0 fail, 13 skipped. Client (`vitest`): 155/155 pass. Python: 294 tests OK (4 skipped). All the same as before the cleanup.
- Not re-run: SITL and hardware. No flight-control code changed.

## PX4 SITL pass (2026-12-08/10, PX4 v1.18.0 SIH SITL, instance 5)
- HAL bridge contract (`halContract.test.ts` with `MOUSE_SITL_HAL_CONTRACT`): first run 10 pass / 6 fail / 2 skipped, then 15/1/2, final 16 pass / 0 fail / 2 skipped. The failures were bridge bugs (PX4 integer parameters, unacknowledged mission download, CONDITION_CHANGE_ALT, fence/rally, mode changes), fixed with tests; see `docs/audit/HAL.md`.
- Firmware version: PX4 answers MAV_CMD_REQUEST_MESSAGE (1.18.0 official, git hash shown) and answers the old 520 request UNSUPPORTED.
- Signing (`test_sitl_px4_signing.py`): passed on the sixth run. Runs 1-5 found two bridge bugs (a signed frame read without the key taken as unsigned; PX4's signing clock lag) and a test cleanup problem.
- Lost link (`test_sitl_px4_lost_link.py`, report only): passed twice; Return after 15.0 / 15.5 s, straight home, landed 0.3 / 0.4 m from home.
- Follow (`test_sitl_px4_follow.py`): 5/6 twice; the walking-person scenario fails as described in FOLLOW-HW.
- GPS-denied (`test_sitl_px4_gps_denied.py`): passed twice.
- After the fixes, in a mirror of this branch: `npx tsc --noEmit` clean; `npm test` 597 tests, 584 pass, 0 fail, 13 skipped; Python 313 tests OK (4 skipped).
- Not re-run after these bridge changes: the ArduCopter SITL suites (contract, signing, rotation), the client tests (no client code changed). No hardware.

## Coverage pass 2 (2026-12-10, COV-7)

All numbers measured in a scratch mirror of this branch; coverage output stays outside the repository (`coverage/` is gitignored).

| Suite | Tool | Before | After |
|---|---|---|---|
| Server (files the Node tests load) | `npm run test:coverage` | lines 83.77 %, branches 78.29 %, functions 79.12 % | **lines 94.09 %, branches 81.45 %, functions 91.37 %** |
| Client (all of `client/src`, loaded or not) | `npm run test:client:coverage` (new: `@vitest/coverage-v8` 4.1.12, config in `vitest.config.ts`) | lines 15.94 % (first measurement) | lines 21.68 %, statements 21.23 %, branches 17.23 %, functions 20.76 % |
| Python (all of `scripts/`, imported or not) | `coverage run --source=scripts -m unittest discover -s tests/python` (coverage.py 7.18 in a local venv; not added to `requirements.txt`, which is runtime-only) | statements 56 % (first measurement) | statements 63 % |

The server figure counts only files the Node tests load (as before); the client and Python figures count every file, which is why they are far lower: most of `client/src` is UI panels with no tests, and several Python scripts only run on a companion computer. Python coverage of subprocesses spawned by tests is not collected.

**Server, per file (lines):** `routes/shared.ts` 69.01 → 97.67, `routes.ts` 76.72 → 90.94, `routes/missions.ts` 49.41 → 88.28, `routes/cloud.ts` 49.01 → 92.59, `cloudSync.ts` 58.95 → 98.42, `cloudRetryQueue.ts` 57.25 → 94.93, `services/MissionExecutionService.ts` 46.95 → 100, `routes/mavlinkMission.ts` 75.68 → 92.72, `routes/admin.ts` 60.14 → 95.80, `routes/operator.ts` 48.25 → 95.10, `routes/debugEvents.ts` 45.91 → 93.08, `routes/backlog.ts` 55.03 → 97.13, `routes/audio.ts` 40.71 → 96.79, `routes/firmware.ts` 40.42 → 90.00, `routes/plugins.ts` 38.96 → 94.96, `routes/telemetryData.ts` 64.89 → 95.73, `routes/airspace.ts` 53.10 → 98.97, `services/Mapping3DService.ts` 40.14 → 100, `routes/servo.ts` 72.97 → 96.40, `storage/dbStorage.ts` 78.73 → 99.51, `storage.ts` 80.52 → 89.30, `authStore.ts` 85.63 → 95.89. Still below 90 %: `googleSheets.ts` 67.32 and `services/appConfigService.ts` 78.70 (the remainder needs a cloud back end), `routes/mavlinkConfig.ts` 89.74.

**Client, per file (lines):** `ControlDeck.tsx` 40.56 → 85.35, `EmergencyProtocolController.tsx` 0 → 100, `GeofencingPanel.tsx` 46.15 → 81.53, `SwarmOpsPanel.tsx` 0 → 72.16, `AppStateContext.tsx` 1.72 → 100, `TelemetryContext.tsx` 0 → 100, `usePermissions.ts` 0 → 100, `useNoFlyZones.ts` 0 → 96.92, `lib/api.ts` 13.04 → 100, `lib/fcSync.ts` 49.01 → 100, `lib/clientState.ts` 36.58 → 97.56. The stabilizer files being removed upstream (`mlStabilizer.ts`, `autoStabilizer.ts` and their components) were deliberately not tested.

**Python, per file (statements):** `mavlink_vehicle_control.py` 57 → 83, `mavlink_fence.py` 42 → 88, `mavlink_rally.py` 31 → 86, `mavlink_mission.py` 58 → 86, `mavlink_common.py` 75 → 84, `mavlink_calibration.py` 0 → covered, `servo_control.py` 0 → covered.

**Tests added.** Server (`tests/critical/cov*.test.ts`, through `createApp()` over HTTP with the fake spawner of `support/routeHarness.ts`, fake Firestore/RTDB/FAA/OpenAIP; nothing reaches the network or a vehicle): admin, data, settings, runtime state, shared helpers, WebSocket, missions, mission runs, cloud, cloud retry queue, DataFlash, firmware and servo, plugins, telemetry and airspace, audio/mapping/automation, MAVLink parameters, storage parity (FileStorage and DbStorage on the same scenarios), auth store. Client: `ControlDeck.more.test.tsx`, `EmergencyProtocolController.test.tsx`, `GeofencingPanel.more.test.tsx`, `SwarmOpsPanel.test.tsx`, `AppStateContext.test.tsx`, `usePermissions.test.tsx`, `useNoFlyZones.test.tsx`, `fcSync.test.ts`, `api.test.ts`, `clientSession.test.ts`. Python: `test_bridge_command_flows.py` (vehicle actions, fence, rally and MAVLink signing setup against a simulated flight controller), `test_mission_flows.py` (mission upload/download round trip over the mission protocol), `test_calibration_servo.py`. Each new Python safety test was checked to fail when the guard it covers is removed (takeoff altitude bound, fence re-enable after a failed upload, send-after-expiry in the manual session).

**Flaky test made deterministic.** `ManualSessionLoopTests.test_resends_until_expiry_then_stops` counted real 20 Hz sends during a 300 ms wall-clock window and failed under load (3 < 4 at load average ~57). It now runs `cmd_manual_session` on a virtual clock injected through the module's `time` (sleep advances virtual time; the fake stdin keeps input open until virtual 0.5 s, then closes). The behaviour checked is the same and stricter: 6-7 re-sends of the latest setpoint, every one within its 300 ms ttl, none after expiry while input stays open, and the session ends when input closes. 120/120 passes at load average ~67; removing the expiry check makes it fail (13 sends). No script change. `covCloudRetryQueue.test.ts` (new in this pass) failed once at load ~50 because a timer tick landed while the previous flush was still saving (`flushing` still set, so the tick is skipped by design); the test now ticks again until the flush starts, as the real 5-minute timer would, and only reads a completely written queue file: 48/48 passes with 16 copies in parallel.

**Final run (mirror, 2026-12-10).**
- `npx tsc --noEmit`: clean. `npm run build`: passes.
- `npm test`: 783 tests, 767 pass, 0 fail, 13 skipped (SITL-only and opt-in), 3 todo (known vehicle-commanding issues left for the owner, see REMAINING_ISSUES COV-7).
- Client (`npx vitest run --testTimeout=60000`): 36 files, 241 pass, 1 expected failure (`it.fails`, the drone-selection mismatch in REMAINING_ISSUES COV-7).
- Python: 346 tests OK (4 skipped).
- Not run: SITL and hardware. Valid commands are sent exactly as before; the only change on the vehicle side is that a parameter write with no numeric value, which used to write 0, is now refused with 400 (COV-7 fixes).

## Audit pass 6 SITL run (2026-12-09/10, ArduCopter and ArduPlane 4.7.3 SITL, instances 30-38)
Per-suite numbers are in `tests/sitl/README.md` ("Audit pass 6 re-run"). Summary:
- Copter suites: bridges 5/5 ground and 9/9 flight, signing 5/5, signing rotation 2/2, server 2/2 on the rerun (first run 1/2: 90.8 m against the 90 m bound at load ~140; bound kept), link share 2/3 (one 0.87 s gap at load ~140; the 0.6 s bound kept), lost link 2/2 after a harness fix, remote link 5/5, GPS-denied 3/3, follow 3/3, frames and motor loss 12/12, stabilization 3/3 on the rerun (2/3 first, wall-clock window). HAL bridge-adapter contract against SITL: 52 pass, 0 fail, 2 skipped.
- Harness fixes (no assertion weakened): `test_sitl_server.py` import error; `test_sitl_lost_link.py` never drained the stream pipe, which blocked the stream and its heartbeats (real GCS-failsafe mid-flight); `test_sitl_stabilization.py` measured its window in wall time, now simulated time.
- New: five frame layouts flown for motor loss (Y6, quad H, octa X, octaquad, regular pentagon), the ESC RPM rule exercised (`SIM_VIB_MOT_MAX`), and ArduPlane lost-link (`test_sitl_plane_lost_link.py`: RTL 2/2, land 1/1).
- Detector change (advisory only, `shared/motorHealth.ts`): weak lone-score warning on 6+ motors; odd counts >= 5 need the corroborated form. Fixture regenerated from 14 SITL recordings; `motorHealth.test.ts` 55/55.
- Mirror checks after the change: `npx tsc --noEmit` clean; `npm test` 621 tests, 608 pass, 0 fail, 13 skipped; Python 294 OK (4 skipped).

## Pass 6 integration run (2026-12-10, all six pass-6 branches merged, head 4a9b5dc)
Merged onto UX-1/UX-2: Plane/PX4 lost-link retrace, coverage pass 2 (COV-7), PX4 SITL fixes, remote-link protections, ArduPilot SITL pass 6, and owner decisions DEC-A/B/C (motor auto-LAND, follow video-loss RTL, PX4 COM_OBL_RC_ACT Hold). Run in a scratch mirror of the merged tree:
- `npx tsc --noEmit`: clean. `npm run build`: passes.
- `npm test`: 850 tests, 834 pass, 0 fail, 13 skipped (SITL-only and opt-in), 3 todo (COV-7 vehicle-commanding issues left for the owner).
- Client (`npx vitest run --testTimeout=60000`): 41 files, 262 pass, 1 expected failure (COV7-TARGET).
- Python (`unittest discover -s tests/python`): 390 tests OK (4 skipped).
- Merge fixes: the coverage pass's parameter-route test fake now answers the disarmed check (written before PARAM-ARMED; the check is unchanged); `scripts/mavlink_params.py` keeps the PX4 branch's integer-parameter fix with the retrace branch's helper names as wrappers; `test_sitl_plane_lost_link.py` uses the plain `rtl` action (it measured the plain return before the Plane retrace was merged).
- Under heavy machine load (iCloud's file provider, load average up to ~50) one full run had 1 server and 3 client timing failures; all passed on the rerun with no change. SITL suites were not re-run on the merged tree (each branch's SITL results are in its own section above). No hardware.

## COV-7 High fixes run (2026-12-10, on top of 9ce4d4a)
- `npx tsc --noEmit`: clean. `npm run build`: passes.
- `npm test`: 853 tests, 840 pass, 0 fail, 13 skipped, 0 todo (the three COV-7 todos are now real tests).
- Client: 41 files, 264 pass, no expected failures left.
- Python: 391 tests OK (4 skipped); new bridge test for `mission_start` (ArduPilot AUTO, PX4 MISSION, refused ACK, mode not confirmed, no mission mode).
- ArduCopter 4.7.3 SITL (`-I0`, quad +): `test_sitl_bridges.py` SitlFlightTests.test_e_mission_start_from_ground_then_stop_lands, 1/1 pass (51 s). Control: arm in LOITER, then `set_mode` AUTO only (the old mapping): after 15 s altitude 0.008 m, and the vehicle had disarmed itself. Not run: the other SITL suites, PX4 SITL, hardware.
