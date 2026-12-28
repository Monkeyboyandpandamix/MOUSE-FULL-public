# Mathematical validation (2026-12-05)

`server/flightDynamics.ts` is advisory only. Its outputs feed the `/api/stabilization/*` status endpoints and never reach a vehicle.
The old MANUAL_CONTROL path (`/api/stabilization/actuate`), which took its numbers from client-side code, was removed (STAB-1); the wind-envelope supervisor (`scripts/stabilization_supervisor.py`) uses only flight-controller modes and GUIDED position targets.
None of this validation says anything about real flight stability.

## Verified correct (with reference values, all covered by tests)

| Formula | Location | Reference |
|---|---|---|
| Haversine, R = 6 371 000 m | `geofenceEnforcer.ts`, `routes.ts`, 7 client files | (0,0)→(0,1°) = 111 194.93 m; (60,0)→(60,1°) = 55 596.93 m |
| Ray-casting point-in-polygon | `geofenceEnforcer.ts` | Concave U-shape notch correctly outside |
| Initial bearing, atan2 argument order, normalized to [0, 360) | `MLNavigationEngine.tsx:93`, `FlightPathOptimizerPanel.tsx:493` | 90°, 180°, 270° cardinal cases (by review) |
| Air density ρ = p / (R_d·T), with p in hPa × 100 and T in °C + 273.15 | `flightDynamics.ts` | 1013.25 hPa, 15 °C → 1.2250 kg/m³ (ISA) |
| Rotor thrust T = k_t·ω², ω = rpm·2π/60 | `flightDynamics.ts` | 4 rotors at 5000 rpm, k_t = 1e-5 → 10.966 N |
| mph → m/s factor 0.44704 | `FlightPathOptimizerPanel.tsx` | Exact by definition; the Open-Meteo request uses `wind_speed_unit=mph` |

## Defects corrected (tests in `tests/critical/flightDynamics.test.ts`)

| ID | Was | Now | Hand reference |
|---|---|---|---|
| D5 | dt = -150 gave negative covariance and NaN uncertainty | dt ∉ (0, 1] s is rejected with RangeError; the API returns 400 | — |
| D6 | A missing temperature made ρ and wind compensation NaN; a partial IMU frame made the state NaN | Incomplete frames are not fused | — |
| D7 | Payload weight subtracted twice; CG offset produced a horizontal force | Weight counted once; no CG force | m = 2.5 + 1 kg: F_z = -34.3233 N |
| D8 | Payload torque used the NED sign in a z-up frame | τ = r × F = (-m g y, +m g x, 0) | 1 kg at y = 0.1 m: τ_x = -0.980665 N·m |
| D9 | Thrust rotation used R_x·R_y order and ignored yaw | Third column of R_zyx(ψ, θ, φ) | φ = θ = 45°, ψ = 0: F_x = T·sinθ·cosφ, F_y = -T·sinφ |
| D11 | Power = k_q·ω³·0.001 | k_q·ω³ (W) | 4 rotors at 5000 rpm, k_q = 1e-7 → 57.419 W |
| D12 | Wind compensation linear in w, with z factor 0.3 | -½ρC_dA·w\|w\| on every axis | w = 10 m/s → -1.1515 N |
| D13 | Camera height = slant / (cosφ·cosθ) | slant·cosφ·cosθ | slant 10 m, θ = 30° → 8.660 m |
| D14 | Yaw error not wrapped | wrapPi to [-π, π) | 3.13 - (-3.13) → -0.0232 rad |
| B1 | Battery 0% treated as 100% (`\|\| 100`) | `Number.isFinite` check, clamped to 0–100 | 0% → available energy ≈ 0, so an over-budget warning is shown |

## Not corrected (see REMAINING_ISSUES.md)

- **D1–D4:** the Kalman filter is not a valid EKF (degrees used as metres, no gravity removal, wrong measurement model, diagonal covariance only). The recommended fix is to stop estimating state on the server and display the autopilot's EKF outputs (GLOBAL_POSITION_INT, ATTITUDE and EKF_STATUS_REPORT) instead.
- **D10, D15, D16:** mixer and frame-table inconsistencies. These must be checked against ArduPilot motor-order diagrams before any change.
- **B2:** battery % from voltage assumes a linear 4S pack.
- **Not present anywhere in the code:** quaternion math, a voltage-based flight-time estimator, or a server PID with an integrator.
