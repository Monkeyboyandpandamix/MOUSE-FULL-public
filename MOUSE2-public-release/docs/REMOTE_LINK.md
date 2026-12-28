# Remote link: drones that dial in (REMOTE-LINK-1)

Use this when the ground-station server cannot reach the drone: the drone is on
cellular, behind NAT or CGNAT, or on a network you do not control. A small
program on the drone's companion computer (Raspberry Pi, Jetson...) opens an
**outbound** TLS WebSocket to the server and relays MAVLink both ways between the
flight controller and the server. Nothing listens on the drone.

```
flight controller ──serial/UDP/TCP── companion: remote_link.py ══TLS WebSocket══▶ server
                                                                                   │
                                     existing bridges ◀── tcp:127.0.0.1:<port> ◀───┘
```

On the server each enrolled device gets a local port, `127.0.0.1:<port>` (from
47100 by default), and its drone's connection string is set to
`tcp:127.0.0.1:<port>` automatically. Every feature that uses the drone's
connection string (telemetry stream, lost-link heartbeat, geofence enforcer,
commands, mission/fence upload, parameters, follow, GPS-denied) then works over
the relay unchanged. The port accepts several bridges at once (it is a small
MAVLink router), so the telemetry stream and a manual-control session can share
it with commands; a plain TCP link to a flight controller cannot.

## Security model

| Property | How |
|---|---|
| Enrollment | An admin (System Settings permission) creates a one-time code for one drone: 100 random bits, valid 1-5 min (5 by default) while the short-codes protection is on, else 1-60 min (15 by default); single use, stored only as a SHA-256 hash. The companion exchanges it once for a device credential. |
| Device credential | `mrl1_<deviceId>_<secret>`, 256-bit secret. The server stores only its SHA-256 hash and compares in constant time. Sent only in the `Authorization: Bearer` header, never in a URL; the request log redacts it. Kept on the drone in a file readable by its owner only (the companion refuses a group/world-readable file). |
| Rotation | `remote_link.py rotate` gets a new credential. The old one keeps working until the new one is first used, so a lost reply cannot lock the drone out. Re-enrolling a drone (new code) replaces its device and revokes the old one. With the short-codes protection on, a credential must rotate after 30 days: `remote_link.py run` does it by itself when the server asks (below), and after 7 more days the credential is refused (audited) until an admin re-enrolls the drone. |
| Revocation | Settings > Network > Remote link > Revoke: the drone's WebSocket is closed at once (close code 4403, socket cut 250 ms later), nothing more is relayed, and the local port and every bridge on it are closed. The credential is refused from then on. |
| TLS | Required unless the client is on the server's machine. The server refuses enroll, rotate and the WebSocket over plain HTTP from any other address (behind a proxy with `TRUST_PROXY`, it uses `X-Forwarded-Proto`). The companion refuses `http://` to anything but loopback, verifies the server against the system CAs or `--ca-file`, or checks a SHA-256 pin of its certificate (`--pin-sha256`) **before** sending anything. |
| Limits | Enrollment: 5 attempts per address per minute, and enrollment stops for a minute after 30 failures from all addresses. WebSocket and rotation: 10 failed logins per address per minute. Messages from a drone: 64 KiB each, 1 MiB/s; over that is dropped. |
| Backpressure | Never queued: a bridge whose socket is backed up (256 KiB) loses whole frames; frames to a drone whose WebSocket is backed up are dropped; the companion keeps at most 256 KiB from the flight controller and drops the oldest. |
| No stale commands | While the drone is not connected, frames from the bridges are dropped, and both ends discard what they held when a session ends: a command can never reach the vehicle late. |
| Lost link | The relay never sends MAVLink of its own. When it drops, the ground station's heartbeats stop reaching the vehicle, which is exactly what the vehicle's lost-link failsafe watches (Geofencing panel > Lost-link return). Verified in SITL below. |
| MAVLink signing | Frames are relayed byte for byte, signatures included, so `MOUSE_MAVLINK_SIGNING_KEY` works end to end (the vehicle checks the signatures; the relay cannot forge or strip them). Verified in SITL below. |
| Audit | Every enrollment created, used, refused or cancelled, every device enrolled, revoked, rotated and every refused login is appended to `DATA_DIR/remote_link_audit.jsonl` (no secrets), also at `GET /api/remote-link/audit`. |
| Simulator interlocks | A relay port is on 127.0.0.1 but is a real drone: the "simulator only" interlocks for experimental actuation and AI follow do **not** treat it as SITL. |

Anyone who can open TCP connections on the server's loopback interface can talk
to an enrolled drone through its local port, as with any local SITL or radio
bridge. Run nothing untrusted on the ground-station server.

## Protections (remote-link policy, owner decision 2026-12-08)

Three protections, each switchable by an admin in Settings > Network > Remote
link (or `PUT /api/remote-link/policy` with `{"requireSigning": bool,
"requireGcsFailsafe": bool, "shortCodes": bool}`, System Settings permission).
**At least one must stay on** (the server refuses to turn off the last one, 400);
**all three are on by default**. The policy is in `DATA_DIR/remote_link_policy.json`
(mode 0600); a damaged file counts as all three on. Every change, and every
refused change, is in the audit log.

| Protection | What it requires | When it is not met |
|---|---|---|
| **Require MAVLink signing** (`requireSigning`) | The drone's relay link (`tcp:127.0.0.1:<port>`) has a per-drone key in Settings > Network > MAVLink signing keys (as the link or an alias). | The drone is restricted (below). Provision the key from the MAVLink signing card: the signing script is allowed on the relay link for this. The key crosses the drone's link inside the relay's TLS WebSocket (and the flight controller's serial/UDP link on the drone), so it is not sent in clear over the internet. |
| **Require the vehicle's GCS failsafe** (`requireGcsFailsafe`) | The vehicle's GCS-failsafe parameter is on: ArduPilot `FS_GCS_ENABLE` (ArduPlane `FS_GCS_ENABL`) or PX4 `NAV_DLL_ACT` not 0. The autopilot is taken from the vehicle's heartbeat on the relay, never assumed; another autopilot has no known parameter, so it cannot pass (turn this protection off for it if another one stays on). | The drone is restricted. Turn the failsafe on (Geofencing > Lost-link return, or the Parameters panel; the parameter bridge is allowed). The server reads the parameter each time the drone connects, again after any write of one of those parameters on that link, and every 30 s while it is off or unknown. It never writes it. Until the first read has finished after a (re)connect, the drone is restricted. |
| **Short-lived codes and credentials** (`shortCodes`) | Enrollment codes last at most 5 minutes (5 by default); a device credential older than 30 days (since enrollment or the last completed rotation) must rotate. | A code for longer is refused. A connecting drone with a credential over 30 days old gets a `{"type":"rotate_required"}` text message on its WebSocket (connected drones are reminded hourly); `remote_link.py run` rotates and reconnects at once. A credential over 37 days old is refused (the WebSocket and the rotate route answer 401, audited as `credential expired`) until an admin re-enrolls the drone. |

**A restricted drone is not flown.** Every bridge on its relay link is refused
by the server (the error says which protection failed and what to do), except:

- setup: MAVLink signing (provision/rotate the key), parameters (read and write;
  the usual "only tuning parameters while armed" rule applies), identification
  (`mavlink_inspector.py`, used by the lost-link setup);
- recovery commands that only bring the vehicle down or hold it: RTL, LAND,
  hold, a change to a recovery mode (RTL, SMART_RTL, LAND, BRAKE, LOITER, HOLD,
  QLAND, QRTL, QLOITER, AUTO.LAND/RTL/LOITER), disarm (the autopilot refuses it in
  flight), and the "is it disarmed" check. These stay so that a drone that is
  already flying when it becomes restricted (a protection turned on, a failsafe
  parameter changed) can be brought back, and the geofence enforcer's RTL/LAND
  still reach it.

Refused: arm, takeoff, flight modes other than the recovery ones, missions,
fences, rally points, manual control, follow, calibration, GPS-denied setup,
link shares, and the telemetry stream (it retries on its own and starts once the
drone is no longer restricted). Bridges already running when the drone becomes
restricted are not stopped (stopping the stream would cut the ground station's
heartbeats in flight); the restriction applies to every new start. The device
list in Settings shows each drone's restriction and its reasons.

## Server setup

The relay WebSocket is `wss://<server>/api/remote-link/ws`. Either:

1. **Behind your TLS reverse proxy** (nginx, Caddy, a cloud load balancer) that
   already serves the app: make sure it passes WebSocket upgrades on that path
   and set `TRUST_PROXY` (e.g. `1`) so the server sees `X-Forwarded-Proto: https`.
   nginx:

   ```nginx
   location /api/remote-link/ws {
       proxy_pass http://127.0.0.1:5000;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_read_timeout 120s;
   }
   ```

2. **The server's own TLS listener** for drones only (serves enroll, rotate and
   the WebSocket, nothing else):

   ```bash
   MOUSE_REMOTE_LINK_TLS_PORT=8443
   MOUSE_REMOTE_LINK_TLS_CERT=/etc/mouse/tls/fullchain.pem
   MOUSE_REMOTE_LINK_TLS_KEY=/etc/mouse/tls/privkey.pem
   MOUSE_REMOTE_LINK_TLS_HOST=0.0.0.0   # default
   ```

   A self-signed certificate is fine if the drones pin it:
   `openssl x509 -in cert.pem -outform der | sha256sum` gives the pin.

Other settings: `MOUSE_REMOTE_LINK_PORT_BASE` (47100) and
`MOUSE_REMOTE_LINK_PORT_COUNT` (100) choose the local ports. They are bound to
127.0.0.1 only; do not forward them.

Run one server per `DATA_DIR` (the device registry, `remote_link.json`, is per
process, like accounts and sessions). The server has to be a long-running host:
a scale-to-zero platform drops the WebSockets.

## Companion setup

Needs Python 3.8+ and pymavlink (`pip install pymavlink`); nothing else.

```bash
sudo install -d -m 700 -o mouse /etc/mouse
sudo install -m 755 scripts/companion/remote_link.py /usr/local/bin/mouse-remote-link

# 1. In the app: Settings > Network > Remote link > choose the drone > Create one-time code.
# 2. On the companion, as the user the service runs as:
mouse-remote-link enroll --server https://gcs.example.com \
    --credential-file /etc/mouse/remote-link.json
#    (prompts for the code; or pipe it in with --code-stdin)
#    Self-signed server: add --pin-sha256 <hex> (or --ca-file /etc/mouse/ca.pem).
# 3. Try it:
mouse-remote-link run --credential-file /etc/mouse/remote-link.json --fc /dev/ttyAMA0 --baud 921600
```

`--fc` is any pymavlink connection: `/dev/ttyACM0` (USB), `/dev/ttyAMA0` with
`--baud` (a TELEM port), `udpin:0.0.0.0:14550` (mavlink-router or an
autopilot sending UDP), `tcp:127.0.0.1:5760`. Use a flight-controller port that
is set to MAVLink2 (`SERIALn_PROTOCOL=2`).

### systemd

`/etc/systemd/system/mouse-remote-link.service`:

```ini
[Unit]
Description=M.O.U.S.E. remote link (outbound MAVLink relay)
After=network-online.target
Wants=network-online.target

[Service]
User=mouse
Group=dialout
ExecStart=/usr/local/bin/mouse-remote-link run --credential-file /etc/mouse/remote-link.json --fc /dev/ttyAMA0 --baud 921600
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/etc/mouse
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

The program reconnects by itself (backoff 1 s doubling to 60 s with jitter, up
to 10 min after the server refuses the credential, e.g. revoked). It re-reads
the credential file on every connection, so a rotation needs no restart. When
the server asks for a new credential (short-codes protection), `run` rotates,
saves the new credential to the same file and reconnects at once (at most once a
minute); the credential file's directory must therefore be writable by the
service user (`ReadWritePaths=/etc/mouse` below).

Optional, if you prefer a fixed schedule as well: monthly rotation,
`/etc/systemd/system/mouse-remote-link-rotate.service` + `.timer`:

```ini
[Service]
Type=oneshot
User=mouse
ExecStart=/usr/local/bin/mouse-remote-link rotate --credential-file /etc/mouse/remote-link.json
```

```ini
[Timer]
OnCalendar=monthly
Persistent=true
[Install]
WantedBy=timers.target
```

## Firewall and NAT

- **Drone side:** outbound TCP to the server's HTTPS port only (443 or your
  `MOUSE_REMOTE_LINK_TLS_PORT`). No inbound rule, no port forwarding; works
  through CGNAT and most carrier firewalls. Carrier NATs drop idle flows after
  a few minutes: the server pings every 10 s, which keeps them open.
- **Server side:** open only the HTTPS port (or the TLS listener's). Never
  expose the 47100+ relay ports; they listen on 127.0.0.1.
- A drone that has not heard from the server for 30 s (`--idle-timeout`)
  reconnects; the server drops a drone that misses a ping for 10-20 s.

## Lost link over the relay

The relay is transparent: no heartbeats of its own, nothing queued. The vehicle's
GCS failsafe (set it in Geofencing > Lost-link return; it needs the server's
telemetry stream running so that heartbeats flow) therefore fires when the relay,
the cellular link or the server goes away, after `FS_GCS_TIMEOUT`. Cellular
links have latency spikes of seconds: do not set the timeout below 5 s.

## Verified (ArduCopter 4.7.3 SITL, one machine, 2026-12-07)

`tests/sitl/test_sitl_remote_link.py` with the companion dialing the server's
TLS listener with a pinned self-signed certificate, relaying SITL's SERIAL1:

- enrolment 0.16-0.40 s; relay connected and the first vehicle heartbeat on the
  server 0.27-0.68 s after the companion started;
- `PARAM_REQUEST_READ` round trip through the relay: median 46-49 ms, max 69-76 ms (20 requests,
  TLS listener); in later runs through the plain loopback WebSocket, median 100-101 ms (max 105-841 ms)
  against 42-51 ms directly on SITL's SERIAL0, on a machine at load average ~115;
- telemetry stream started on the drone's (relay) connection: 5 rows after 2.4 s;
- `set_mode` LOITER / STABILIZE through the API and the relay: confirmed on the
  vehicle in 0.75-1.66 s including the API call and bridge start-up;
- relay killed in flight (GUIDED hover at 10 m, `FS_GCS_ENABLE=3`,
  `FS_GCS_TIMEOUT=5` set through the relay by the lost-link route): SMART_RTL
  4.5 s after the kill, then landed and disarmed; the server marked the link
  down; the companion restarted and the link was up again in 0.2 s;
- `tests/sitl/test_sitl_signing.py` with its signed link pointed at the relay
  port: signed commands obeyed, unsigned ignored, wrong key refused, signed
  telemetry stream delivers rows.

Remote-link policy (2026-12-10, ArduCopter SITL `-I50`, same test, "require
signing" off for the run): on connect the server read SITL's `FS_GCS_ENABLE`
(0 by default) through the relay and restricted the drone; `FS_GCS_ENABLE=0`
written through the relay by the Parameters route gave "blocked" 4.0 s after
the request, `arm` was then refused by the server (the vehicle stayed disarmed)
while `set_mode RTL` went through; `FS_GCS_ENABLE=1` lifted the restriction
4.1-4.8 s after the request (two runs); telemetry stream, mode changes and, in
the flying run, the relay-loss failsafe (SMART_RTL 4.4 s after the kill) then
worked as above.
The automatic credential rotation and the signing protection were tested with
fakes only (unit, HTTP and Python tests), not against SITL.

Not tested: real cellular/NAT links and their latency, any real companion or
flight controller, a reverse proxy in front (the `X-Forwarded-*` handling is
unit-tested only), more than one drone at a time in SITL, long runs.
