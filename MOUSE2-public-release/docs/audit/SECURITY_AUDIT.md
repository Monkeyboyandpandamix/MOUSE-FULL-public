# Security audit, threat model and permission matrix (2026-12-05)

## Scope and method

The audit was a manual code review of the parts listed below, followed by fixes and regression tests.

- **Reviewed:** `server/` (with focus on `routes.ts`, `routes/middleware.ts`, `authStore.ts`, `sessionStore.ts`, `rateLimit.ts`, `pluginToolRunner.ts` and `firebaseAdmin.ts`), `electron/`, `scripts/*.py` and git-tracked data files.
- **Not tested:** no dynamic testing against a running deployment, and no Firebase rules (none are in the repository).

## Architecture as built (trust boundaries)

```
Browser / Electron  --HTTPS + x-session-token-->  Express (server/)  --spawn argv-->  python pymavlink  --MAVLink (no signing)-->  Flight controller
        |                                               |
        +--WebSocket (auth message, 8 s deadline)------>+--> optional Firebase (Firestore sessions/audit, RTDB, Storage)
```

How the main controls work:

- **Authentication:** username and password, hashed with scrypt (N=16384, per-user salt) and compared in constant time. The session token is 256-bit random, sent in a header (no cookie, so CSRF is not an issue), with a 24 h absolute lifetime. It is now stored as SHA-256.
- **Authorization:** a global `/api` gate runs `apiPermissionForRequest(path, method, body)` against `ROLE_PERMISSIONS` (admin, operator, viewer). A second layer of prefix guards and per-route `requirePermission` adds defence in depth. Roles come only from the server-side session.
- **No direct vehicle exposure from the server:** the server opens MAVLink links only through child processes. Mission, fence, rally and log transfers go through the vehicle adapter (`server/hal/`, HAL-1), which spawns them with `safeSpawn` like every other bridge call, so connection validation and kill deadlines are unchanged. However, the connection string comes from the request, so a client can still choose where those links go (see RI-S9).

## Threat model (STRIDE, condensed)

| Asset | Threat | Current control | Gap / follow-up |
|---|---|---|---|
| Vehicle command path | Spoofing / elevation: a viewer sends flight commands | Permission gate, now case-normalized (AUD-SEC-003) | Deny-by-default for unknown routes (RI-SEC10) |
| Vehicle command path | Tampering: an attacker on the MAVLink link injects commands | None | MAVLink2 signing (RI-S9) |
| Vehicle command path | Repudiation / false success: the UI shows a command as done when the vehicle refused it | ACK matched by command ID; only ACCEPTED counts (AUD-SAF-002) | Missions and fences still report false success (RI-S1, RI-S4) |
| Sessions | Token theft from disk, git or Firestore | Hashed at rest (AUD-SEC-002); file untracked | Old tokens remain in git history (OWN-2) |
| Accounts | Default credentials | Weak list refused; startup audit (AUD-SEC-001) | **Live accounts still need rotation (OWN-1)** |
| Session backend | Operator points Firebase at their own project to plant an admin session | Admin-only writes (AUD-SEC-004) | Sign session documents, or verify against the auth store, before trusting the role |
| Credentials in state | NTRIP password in API responses or logs | Redacted when stored (AUD-SEC-005) | |
| Server availability | Spawn ENOENT crashes the process | Partial | RI-R1 |
| Internal network | SSRF via firmware URL; port scan | `system_settings` permission only | RI-SEC1, RI-SEC4 |
| Filesystem | Path traversal in dataflash and geotag routes | `system_settings` / `access_flight_recorder` only | RI-SEC2 |
| Browser | Clickjacking, MIME sniffing | Headers (AUD-SEC-009) | Full CSP (RI-SEC9) |

## Permission matrix (role × sensitive API, enforced server-side)

✔ = allowed, ✖ = 403. This is generated from `shared/permissions.ts` and `apiPermissionForRequest`, and the rows marked † are covered by `tests/critical/authorization.test.ts`.

| Endpoint (any letter case) | Permission | admin | operator | viewer |
|---|---|---|---|---|
| `POST /api/mavlink/vehicle/action` {arm, disarm, reboot} † | arm_disarm | ✔ | ✔ | ✖ |
| `POST /api/mavlink/vehicle/action` {takeoff, set_mode, gimbal} † | flight_control | ✔ | ✔ | ✖ |
| `POST /api/commands/dispatch` {arm, disarm, abort} † | arm_disarm | ✔ | ✔ | ✖ |
| `POST /api/commands/dispatch` {terminal} † | run_terminal | ✔ | ✔ | ✖ |
| `POST /api/drone/follow` † | flight_control | ✔ | ✔ | ✖ |
| `/api/mavlink/mission/*`, `/rally/*` † | mission_planning | ✔ | ✔ | ✖ |
| `/api/mavlink/fence/*` † | manage_geofences | ✔ | ✔ | ✖ |
| `POST /api/cloud/config` † | user_management | ✔ | ✖ | ✖ |
| `GET /api/cloud/config` | system_settings | ✔ | ✔ | ✖ |
| `/api/admin/*` † | user_management | ✔ | ✖ | ✖ |
| `DELETE /api/flight-logs/:id`, `/flight-sessions/:id` † | delete_records | ✔ | ✖ | ✖ |
| `POST /api/backlog/*`, `/motor-telemetry`, `/sensor-data`, `/telemetry/record` † | system_settings | ✔ | ✔ | ✖ |
| `GET` telemetry, map and camera endpoints | view_* | ✔ | ✔ | ✔ |
| `/api/health`, `/api/auth/login`, `/api/auth/logout`, `/api/runtime-config`, `/api/cloud/config/public`, `/api/google/callback` | public | — | — | — |

**Not yet covered by the matrix:** WebSocket event filtering (`canReceiveWsEvent`), Firebase rules, and the onboard side. The companion computer has no authorization layer of its own; it trusts whatever opens the MAVLink link.

## Addendum: cleanup pass (2026-12-08)

- **SEC-SAKEY (Critical, owner action OWN-5).** A Firebase service-account private key was tracked in `attached_assets/` (two copies of a pasted credential file). The 2026-12-05 review checked only `data/` and `.env`. Anyone with read access to the repository or its history could get admin access to Firestore, RTDB and Storage, bypassing every rule. Fixed in the tree: the files are untracked and gitignored, and the CI `secrets` job now fails on any committed PEM private key or service-account JSON. **Not fixed by code:** the key must be revoked, and history purged.
- Every other tracked file was scanned for PEM keys, AWS/Google/GitHub/Stripe token patterns and service-account JSON. The only other hit, the Firebase web API key, is a public client identifier, not a secret.
