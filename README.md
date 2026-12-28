# MOUSE-FULL-public

Public files for **M.O.U.S.E** (Multi-purpose Operational Unmanned Aerial System for Emergency Response & Environmental Monitoring): the ground control station software and the airframe design files.

## Contents

| Path | What it is |
|---|---|
| [`MOUSE2-public-release/`](MOUSE2-public-release/) | Ground control station: React web client, Node/Express server, Electron desktop wrapper, and Python MAVLink/companion scripts for ArduPilot and PX4. Start with its [README](MOUSE2-public-release/README.md). |
| [`CNC Router/`](CNC%20Router/) | CNC router (VCarve) files and screenshots for cutting the airframe. |
| [`Drone Brace.stl`](Drone%20Brace.stl) | 3D-printable brace for the frame. |
| [`LICENSE`](LICENSE) | Terms of use: free to use, copy and modify in good intent, with credit. |
| [`MOUSE_FULL_PUBLIC_FILE_LIST.md`](MOUSE_FULL_PUBLIC_FILE_LIST.md) | Every file in this repository with its size. |

## Quick start (ground control station)

```bash
git clone https://github.com/Monkeyboyandpandamix/MOUSE-FULL-public.git
cd MOUSE-FULL-public/MOUSE2-public-release
cp .env.example .env              # optional: only needed for cloud services and API keys
npm install
pip install -r requirements.txt   # Python packages for the flight controller link
npm run dev
```

Then open http://localhost:5000. On first start the server writes random passwords for the `admin`, `operator` and `viewer` accounts to `data/bootstrap_credentials.txt`; sign in with those and change them.

You need Node.js 20.19+ or 22.12+ and Python 3. The platform start scripts (`start-macos.sh`, `start-linux.sh`, `start-windows.bat`, `start-pi-onboard.sh`) install, build and start in one step. The full guide is in the [release README](MOUSE2-public-release/README.md#quick-start).

## Status and safety

The flight code has been tested in ArduCopter SITL and partly in PX4 SITL, **not on real hardware**. Read `MOUSE2-public-release/AUDIT_PROGRESS.md` and `MOUSE2-public-release/docs/audit/REMAINING_ISSUES.md` before any flight, and follow your local aviation rules.

## What is not in this repository

This is a sanitized copy of a private development repository. It has no credentials, API keys, user accounts, flight or session data, or Firebase project configuration. Bring your own keys through `.env`.

---

## License

Created by Mohammad Agha Mohammadi as a demonstration for an undergraduate thesis project at Guilford College. Anyone acting in good intent may use, copy, modify, update and improve it, as long as they **give credit** to the original author, including when another project or paper is based on it. See [LICENSE](LICENSE) for the full terms and how to cite it.
