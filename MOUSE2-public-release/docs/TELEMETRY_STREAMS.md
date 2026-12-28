# Server geofence feed (telemetry streams)

The server enforces geofences, and shows live attitude for a real vehicle, only
while it receives that vehicle's position. It gets it from a **telemetry
stream**: one long-lived MAVLink reader per drone
(`scripts/mavlink_telemetry_stream.py`, managed by
`server/services/telemetryStream.ts`).

The stream needs a MAVLink link **of its own**. The command bridges open the
drone's command link (`connectionString`) per command, and serial ports, TCP
connections and UDP listeners can only be held by one process at a time. The
server refuses to start a stream on the command link for that reason.

There are two ways round this:

- **Link share (built in).** One process (`scripts/mavlink_link_share.py`,
  managed by `server/services/linkShare.ts`) owns the exclusive link and serves
  it on `127.0.0.1`. While it runs, every bridge the server starts for that link
  goes through it, so the stream can use the command link itself and manual
  control becomes one continuous session instead of short bursts. Start it with
  `MOUSE_LINK_SHARE=/dev/ttyACM0:115200` (comma-separated) at server start, or
  `POST /api/mavlink/link-share/start {"connectionString"}` (needs Flight Control
  and System Settings; `GET /api/mavlink/link-share` for status, `.../stop` to
  stop). It passes whole MAVLink frames unchanged, so signing still works; a
  program that falls behind loses whole frames rather than slowing the others.
  It restarts by itself if the link drops (2 s back-off, doubling to 30 s);
  meanwhile bridges open the link directly. Starting or stopping a share counts
  as acting on the drone for the command lease. Only programs started by the
  server use it: an external ground station still needs its own link.
- **A router** on the companion computer or ground station that splits the
  flight controller's link into several outputs: one for commands and one for
  the stream.

## Start and stop

- **UI:** Geofencing panel → *Server geofence feed*. Enter the stream's link and
  press *Start feed*. The badge reads *Live* only while positions arrive (a row
  within the last 3 s). Needs the Flight Control permission.
- **API:** `POST /api/telemetry/streams {"droneId", "connectionString"}`,
  `DELETE /api/telemetry/streams/:droneId`, `GET /api/telemetry/streams`.
- **At server start:** `MOUSE_TELEMETRY_STREAMS="<droneId>=<link>;<droneId2>=<link>"`.

Streams restart on their own after link loss (2 s back-off, doubling to 30 s).

## Router examples

These have **not** been tested against a router in this repository's test runs
(the SITL tests use the simulator's own spare ports). Adapt device names,
baud rates and ports to your hardware.

### mavlink-router (`/etc/mavlink-router/main.conf`)

```ini
[General]
# Commands: the drone's connectionString in M.O.U.S.E. is tcp:127.0.0.1:5760
TcpServerPort = 5760

[UartEndpoint fc]
Device = /dev/ttyACM0
Baud = 115200

# Stream: start the feed with udpin:0.0.0.0:14551
[UdpEndpoint mouse_stream]
Mode = Normal
Address = 127.0.0.1
Port = 14551
```

### MAVProxy

```bash
mavproxy.py --master=/dev/ttyACM0,115200 --out=tcpin:127.0.0.1:5760 --out=udpout:127.0.0.1:14551
```

Command link `tcp:127.0.0.1:5760`, stream link `udpin:0.0.0.0:14551`.

### ArduPilot SITL

SITL opens extra TCP ports once a client is connected on 5760: commands on
`tcp:127.0.0.1:5760`, stream on `tcp:127.0.0.1:5763` (SERIAL2). This is what
`tests/sitl/test_sitl_server.py` uses.

## What the feed is not

The server geofence is a backstop. It reacts to positions at 4 Hz and starts a
bridge per action; in SITL a vehicle flying out of a 60 m zone was held at
83–89 m. Upload the fence to the flight controller (*Upload to FC*): its
onboard fence is the primary protection.
