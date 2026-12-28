# Working on M.O.U.S.E. GCS

A map of the code and the rules that keep it safe to change. The README
describes what the app does; [AUDIT_PROGRESS.md](AUDIT_PROGRESS.md) and
[docs/audit/REMAINING_ISSUES.md](docs/audit/REMAINING_ISSUES.md) say what has
been checked and what is still open.

## Set up

```bash
nvm use                      # Node 22 (.nvmrc); 20.19+ also works
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
python3 -m pip install -r requirements.txt
cp .env.example .env         # optional: every setting has a default
npm run dev                  # server + client with live reload on :5000
```

On first start the server creates admin, operator and viewer accounts with
random passwords in `data/bootstrap_credentials.txt`. Keep the checkout out of
iCloud-synced folders (Desktop, Documents): evicted files make git, npm and the
tests hang.

## Where things are

| Path | What it holds |
|---|---|
| `server/index.ts` | Start-up: `.env`, Python check, `createApp()`, static files or Vite, listen, shutdown |
| `server/app.ts` | Express app: security headers, body limits, request log, routes, API 404, error handler |
| `server/routes.ts` | Shared state (WebSocket, runtime processes) and the calls that register each route module |
| `server/routes/*.ts` | One module per area, `registerXRoutes(app, deps)`; `deps.ts` is what they may use from `routes.ts` |
| `server/routes/middleware.ts` | Authentication, and `apiPermissionForRequest`: the permission each `/api` path needs |
| `server/storage.ts`, `server/storage/` | `IStorage` with two implementations: JSON files (default) and SQLite (`USE_DB=1`) |
| `server/db/migrations/` | Numbered SQL migrations, applied in order at start-up |
| `server/hal/` | Vehicle adapter: one interface over ArduPilot and PX4 (see docs/audit/HAL.md) |
| `server/services/` | Longer-running pieces: telemetry streams, airspace, AI brief, media staging |
| `scripts/` | Python bridges the server spawns (pymavlink); `scripts/companion/` runs on a companion computer |
| `shared/` | Zod schemas and types used by both server and client |
| `client/src/pages/home.tsx` | The main screen: lazy-loads one panel per sidebar item |
| `client/src/components/panels/` | One panel per feature; `settings/` holds parts of the Settings panel |
| `client/src/lib/api.ts` | Typed helpers for every API the client calls |
| `electron/` | Desktop wrapper: starts the built server and opens it in a window |
| `tests/critical/` | Server tests (Node test runner); `tests/python/`, `tests/sitl/` |

## Adding a feature

**An API route.** Add or extend a module in `server/routes/`, register it in
`server/routes.ts`, and give its path a permission in
`apiPermissionForRequest` (a path with no rule needs `system_settings`, so
only admins reach it until you add one). Validate the body
with a Zod schema from `shared/`. Add a probe for a new module to
`MODULE_PROBES` in `tests/critical/httpRoutes.test.ts`, and tests for the
behaviour. Async handlers may throw: the error reaches the error handler, and
5xx details go to the log, not the client.

**Stored data.** Add the methods to `IStorage` and implement them in both
`FileStorage` and `DbStorage`; `covStorageParity.test.ts` runs the same
scenario against both. A new table needs the next numbered migration. File
writes go through `writeFileAtomicSync` (`server/atomicFile.ts`).

**A panel.** Create it in `client/src/components/panels/`, lazy-load it in
`home.tsx`, add the sidebar item with the permission it needs, and call the
server through `lib/api.ts`. Every input, select and icon button needs a name
(`id` + `htmlFor`, or `aria-label`): `a11yNames.test.ts` fails otherwise.

## Rules

- **Flight behaviour needs the owner's decision.** A change to what is sent to
  a vehicle (arming, modes, missions, failsafes, gamepad output) is listed in
  REMAINING_ISSUES with **[needs owner decision]** first, and is tested in
  SITL before it is called done.
- **No hardware assumptions.** Detect the autopilot, camera or sensor at run
  time and handle its absence; never hard-code one build's parts.
- **Never show made-up values.** Unknown is shown as unknown ("—"), not 0 or a
  default location.
- **Runtime data stays out of git.** Everything the server writes goes to
  `DATA_DIR` (default `./data`, ignored).
- **Secrets come from the environment** or files outside the repository;
  `npm run check:secrets` fails on committed private keys, `.env` and
  runtime data.

## Checks before a pull request

```bash
npx tsc --noEmit
npm test                     # server suites, in a temporary DATA_DIR
npm run test:client
npm run test:python
npm run check:secrets       # no credentials or runtime data in git
npm run build && npm start   # the production build starts and serves
```

There is no hosted CI, so these are the checks.
