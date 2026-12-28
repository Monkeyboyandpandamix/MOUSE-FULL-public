# MOUSE-FULL-public

Public files for **M.O.U.S.E** (Multi-purpose Operational Unmanned Aerial System for Emergency Response & Environmental Monitoring): the ground control station software and the airframe design files.

## Contents

| Path | What it is |
|---|---|
| [`MOUSE2-public-release/`](MOUSE2-public-release/) | Ground control station: React web client, Node/Express server, Electron desktop wrapper, and Python MAVLink/companion scripts for ArduPilot and PX4. Start with its [README](MOUSE2-public-release/README.md). |
| [`CNC Router/`](CNC%20Router/) | CNC router (VCarve) files and screenshots for cutting the airframe. |
| [`Drone Brace.stl`](Drone%20Brace.stl) | 3D-printable brace for the frame. |
| [`MOUSE_FULL_PUBLIC_FILE_LIST.md`](MOUSE_FULL_PUBLIC_FILE_LIST.md) | Every file in this repository with its size. |

## Quick start (ground control station)

```bash
git clone https://github.com/Monkeyboyandpandamix/MOUSE-FULL-public.git
cd MOUSE-FULL-public/MOUSE2-public-release
cp .env.example .env
npm install
npm run dev
```

Then open http://localhost:5000. Platform start scripts (`start-macos.sh`, `start-linux.sh`, `start-windows.bat`, `start-pi-onboard.sh`) and the full setup guide are in the release folder's README.

## Status and safety

The flight code has been tested in ArduCopter SITL and partly in PX4 SITL, **not on real hardware**. Read `MOUSE2-public-release/AUDIT_PROGRESS.md` and `MOUSE2-public-release/docs/audit/REMAINING_ISSUES.md` before any flight, and follow your local aviation rules.

## What is not in this repository

This is a sanitized copy of a private development repository. It has no credentials, API keys, user accounts, flight or session data, or Firebase project configuration. Bring your own keys through `.env`.
