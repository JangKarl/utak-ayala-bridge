# UTAK Mall Bridge (ayala-bridge) — Project Guide

> Companion doc for AI agents and new contributors. Authoritative current
> reference. (An older `.github/copilot-instructions.md` exists but is partly
> stale — e.g. it says port 3000; the real port is **3843** (HTTPS). Prefer this file.)

## What This Is

A Windows desktop service that sits between Utak POS devices (the React Native
app `utakmobile24`, mall mode `ayala`) and Ayala's mall reporting system. POS
devices push transaction / end-of-day data over authenticated HTTPS on the local network; the
bridge generates Ayala-compliant CSV text files into the mall's pickup folder
and coordinates **multiple terminals that share one store** so their
consolidated reports stay correct.

It ships as a **system-tray Electron app** with an embedded **Express API
server**, auto-starts on boot, and **auto-updates over the air** from a public
GitHub repo.

- **Live repo / OTA target:** `JangKarl/utak-ayala-bridge` (electron-updater).
  The repo is **public**, so clients download/update with **no token**. A
  GitHub token is only needed at *publish* time (see below) and must never be
  shipped with the client.
- **Port:** `3843`, HTTPS, fixed (the POS client pins it). Each POS must be
  paired first — see [docs/HTTPS_PAIRING.md](docs/HTTPS_PAIRING.md). During the
  migration window the old unauthenticated HTTP API also listens on `3800` until
  the tray's "Allow old POS" is unchecked ([src/security/legacyHttp.js](src/security/legacyHttp.js)).
- **Client:** `utakmobile24` → `src/mall/ayala/_shared/...` (helpers + `BridgeMonitorService`).

## Run / Build

```bash
npm install
npm run dev      # Same as start: HTTPS needs Electron safeStorage, so there is no headless mode
npm start        # Full Electron app + system tray
npm run build    # Windows NSIS installer -> dist/
npm run publish  # build + publish a release to GitHub (drives OTA auto-update)
npm test         # node --test test/
```

`npm test` runs the Node test runner over `test/` — no framework. It covers the
pure, file-level logic: atomic writes, the terminal registry, store-tz date
stamps, and which hourly drafts an EOD may finalize. The tray, the updater and
the Express layer are **not** covered — except `test/httpsPairing.test.js`, which
runs real TLS pairing and authenticated routes against a generated certificate.

Some date cases **must** run in a spawned child process: Node resolves the local
timezone once at startup, so setting `process.env.TZ` inside a test proves
nothing. See `test/dateFormat.test.js` and `test/fixtures/printDateStamps.js`.

**Releasing an update:** bump `version` in `package.json`, then `npm run publish`.
Publishing needs a GitHub token in **`electron-builder.env`** (`GH_TOKEN=…`) —
electron-builder loads that file automatically and never packages it. Use a
fine-grained PAT scoped to **only** this repo (Contents: Read & Write); do not
use a broad classic `repo` token, and never put the token in `.env` (which is a
runtime config file). Installed clients download in the background and install
when the bridge is idle (see the updater guards in `main.js`).

**Beta releases:** set a pre-release version (e.g. `2.53.0-beta.1`) and run
`npm run publish:beta`. Only PCs with tray → **Beta updates** on
(`betaUpdates` in `config.json` → `autoUpdater.allowPrerelease`) install it.
`sync-release-config.js` skips pre-releases, so the Back Office keeps pointing
at the stable build. Promote by publishing the same code as `2.53.0` with
`npm run publish`; beta PCs move to it because `2.53.0` > `2.53.0-beta.x`.

**Build gotcha:** `assets/icon.ico` must contain a 256×256 layer or the NSIS
build fails.

## Mall Selector (Ayala / ACC)

One app serves both malls. The mall is picked **once**, on a fresh install's
setup screen (with a Confirm step), and saved as `mall` in `config.json`;
`main.js` passes it as `BRIDGE_MALL` and **restarts** on change. **Unset means
Ayala**: every PC installed before the selector keeps working unchanged.

**It is locked after that.** The tray only shows the mall, and the window's
`chooseMall` refuses. A wrong switch stops a store's files while the tray
still says Running. A fresh install is one with no `lastVersion` (saved since
v2.51.0) **and** no `C:\UTAK\Temp\terminal_registry.json`, so an Ayala PC
updating from an older build never gets the picker. PCs from before the selector (no `mall`, no `welcome`)
count as locked to Ayala. Uninstalling does not reset it: `config.json` stays.

**Support reset:** quit the bridge, delete the `"mall"` line from
`%APPDATA%\ayala-bridge\config.json`, add `"welcome": true`, start it again.
The setup screen asks for the mall. For testing both modes on one PC, run a
second profile instead: `npx electron . --user-data-dir=<folder>`.
`bridge.js` loads only the selected mall's routes and jobs (Ayala's services
hydrate state and create `C:\AYALA` folders at require time).

The visible name is **UTAK Mall Bridge**. `appId`, package name, install folder
and `%APPDATA%\ayala-bridge` stay as they were: renaming them breaks OTA updates.

## ACC Mode (Rockwell / Alabang Town Center)

Shown to stores as **Rockwell**: Rockwell's malls now require this ACC CSV
file. The `acc` setting, routes and env names stay as they are, so existing
ATC installs keep working; only the visible labels changed.

ACC wants one CSV per business day, `MMDDYYCC.csv`, in a shared folder that
ACC's Pollsys collects. Two paths keep it on time and correct:

| Path | How | When |
|---|---|---|
| Cloud (primary) | `fun` functions `mall-acc-pending` / `-download` / `-ack` | Internet up, and the cloud holds at least as many sales as the laptop |
| Local (offline) | Tablets POST each sale + shift close; the bridge builds the file | Nothing sent `ACC_DEADLINE_MIN` (default 60) after the last close |

Once online, every local file is compared with the cloud's, only for days the
cloud has seen close and only when it holds ≥ the laptop's sale count. Same →
marked verified. Different → the cloud file is sent as the next attempt
(`CC` + 1). The cloud stays the source of truth for grand totals.

- **Generator:** `src/acc-core/` is a **generated copy** of
  `fun/functions/mall/acc/_core` + `shared/models/Transaction*.js`. Never edit
  it here: change `fun`, run `node scripts/sync-acc-core.js [path-to-fun]`, and
  commit the copy with the refreshed `test/fixtures/acc/`.
  `test/accCore.test.js` is the same golden file the cloud tests, so drift
  fails the build.
- **Services:** `accStore.service.js` (sales as JSON lines per day + state in
  `C:\UTAK\Temp\acc`; 45-day retention; unchecked offline days are never
  pruned), `accCloud.service.js` (HTTP, `x-bridge-key`), `accSender.service.js`
  (the rules above; one failing day never blocks the others). The job runs
  every 5 minutes (`src/jobs/acc.job.js`) and right after any `/acc/close`.
- **Setup:** tray → **Paste ACC Setup Code** (base64 `{"u": uid, "k": key}`,
  copied from the Admin) and **Select ACC Folder** (local or `\\server\share`,
  default `C:\ACC`). Env: `ACC_UID`, `ACC_KEY`, `ACC_FOLDER`,
  `ACC_DEADLINE_MIN`, `ACC_CLOUD_URL` (default prod), `ACC_STATE_DIR`.
- **Updates** never install while a sync is running (`accSender().running`).

| Method | Route (ACC mode only) | Purpose |
|---|---|---|
| GET | `/status`, `/acc/status` | Health + last file sent, online state, last error |
| POST | `/acc/transaction` | `{ txns: [{ key, val }] }`: raw RTDB transactions; a re-send replaces |
| POST | `/acc/close` | `{ shiftKey, terminal, count, lastReceiptNo? }`: starts the deadline |

## Araneta Mode (Araneta City LSMS)

Araneta's COIN application collects one file per business day from
`C:\ARANETA` (tray/window can change it; env `ARANETA_FOLDER`). Tablets pair
over HTTPS like Ayala (store code = mall code + contract number) and POST each sale; the bridge keeps the day's sales in `C:\UTAK\Temp\araneta`
and **rewrites `MMDDYYYY.txt` after every request**. The close also writes the
empty flag `Z<MMDDYYYY>.FLG`.

- **Record:** `src/araneta/buildRecord.js`, one comma-separated line of 66
  fields, CRLF, 2 decimals. Field 65 is the time (hhmmss), 66 the date
  (mmddyyyy), as Araneta's sample file has them (the guide's section 6 swaps them).
- **Formulas (tie to Araneta's sample):** GS = cash + charge payments + total
  discount; NGT = OGT + cash + charge; VAT = VS / 1.12 × 0.12;
  NS = GS − VAT − TD − SC − OC − OT; TS = GS − TD − SC − OC. VS and NVS come
  from the items, so GS can differ from VS + NVS + SC + TD by rounding, exactly
  as in Araneta's own sample.
- **Grand total:** the close's `oldGrandTotal` (from the POS) wins; otherwise the
  previous day's NGT on this PC, else `config.startingGrandTotal`.
- **Tenant values** arrive in `config` with each request (from the POS's mode
  settings): `mallCode`, `contractNumber`, `outletNumber`, `salesType`,
  `openField3`, `openField4`, `posNumber`, `serialNumber`, optional
  `discountMap` / `tenderMap` overrides (lowercase POS type → field).

| Method | Route (Araneta mode only) | Purpose |
|---|---|---|
| GET | `/status`, `/araneta/status` | Health, folder, last 7 days |
| POST | `/araneta/transaction` | `{ day?, txns: [{ key, val }], config? }`: a re-send replaces; rewrites that day's file |
| POST | `/araneta/close` | `{ day, oldGrandTotal?, zCount?, txns?, config? }`: final file + flag |

## Architecture

Two cooperating layers, intentionally separable:

| Layer | File | Responsibility |
|---|---|---|
| Electron shell | [main.js](main.js) | System tray, device list menu, IP watcher, directory picker, auto-updater, single-instance lock |
| HTTPS server | [bridge.js](bridge.js) | TLS server around the secure Express app, mounts routes, starts cron jobs + time watcher |
| Security | [src/security/](src/security/) | Bridge identity/cert, pairing (QR + typed code), per-device credentials, request scope checks, tray pairing window |

`bridge.js` exports `startServer(security)`; it needs a `BridgeSecurity` opened with
Electron `safeStorage`, so it no longer runs standalone. `main.js` loads `.env` (resolved relative to the executable when
packaged — CWD is unreliable under auto-start) and persisted `config.json` from
the Electron `userData` dir before requiring `bridge.js`.

### MVC layout under `src/`

```
src/
├── constants/ayala.js              # Field arrays (SOURCE OF TRUTH), PORT, dir paths
├── routes/ayala.routes.js          # Express routes + express-validator rules
├── controllers/ayala.controller.js # HTTP: validate → log → call service → respond
├── services/
│   ├── ayala.service.js            # CSV generation: EOD, per-transaction, hourly temp finalize, reprocess staging
│   ├── eodLock.service.js          # Cross-terminal EOD lock (one per ccode+day)
│   ├── terminalRegistry.service.js # Store-wide-unique TER_NO ownership + device presence
│   ├── reprocessState.service.js   # Which days/terminals are mid-reprocess
│   └── eodConsolidation.service.js # Per-terminal grand-total normalize + forward cascade, atomic file writes
├── jobs/
│   ├── ayala.job.js                # Hourly draft finalize cron + reprocess-finalize sweep cron
│   └── timeWatcher.js              # Detects manual system-clock changes, restarts cron
└── utils/index.js                  # formatValue, atomicWriteFile, local IPs, store-tz date helpers
```

**Rule:** controllers do HTTP/validation/logging; services hold logic and have
**no Express dependency** (they must be callable from cron jobs too). All
services are **singletons** (`module.exports = new X()`).

## Storage & State (no database — files are the source of truth)

| Path | What |
|---|---|
| `C:\AYALA\tenant_api\storage\app\OUTGOING` | **`UPLOADS_DIR`** — the mall pickup folder. Only ever holds *final* CSV files. Overridable via tray "Select Directory" or the window (persists `ayalaFolder` → `UPLOADS_DIR`, restart). The older `uploadsDir` key is deliberately ignored: a load-order bug ignored it from v2.50.0, so PCs that set it have written to the default ever since, and honoring it on update could move files away from the mall's pickup. |
| `C:\UTAK\Temp` | **`TEMP_DIR`** — hourly draft temp files + the JSON state mirrors below. |
| `C:\UTAK\Temp\.staging` | **`STAGING_DIR`** — in-progress reprocess rebuild (`EOD…` staging file + backed-up per-transaction files). Under TEMP so the mall never sees partial rebuilds. |
| `…\TEMP_DIR\terminal_registry.json` | TER_NO → owner device map, per ccode. |
| `…\TEMP_DIR\eod_locks.json` | Active EOD locks (TTL-mirrored). |
| `…\TEMP_DIR\reprocess_state.json` | Pending reprocesses (TTL-mirrored). |

Each stateful service keeps an in-memory structure mirrored to its JSON file:
**hydrate on construct, persist on mutate, evict on TTL**. A bridge restart
therefore preserves locks / ownership / pending reprocesses within their window.

## CSV File Format (unique to Ayala)

**Vertical** `FIELD,VALUE` rows (not columnar). One **column per terminal** in
consolidated files:

```csv
CCCODE,84106000000001070
MERCHANT_NAME,MAMONAKU KOHI
TER_NO,001,002
TRN_DATE,2026-02-01
GROSS_SLS,6000.00,4200.00
OLD_GRNTOT,12000.00,8000.00
NEW_GRNTOT,18000.00,12200.00
```

**Field arrays in [src/constants/ayala.js](src/constants/ayala.js) are the source
of truth:** `FILE_HEADER_FIELDS`, `TRANSACTION_FIELDS`, `ITEM_FIELDS`,
`EOD_FIELDS`. When adding a field, update the array first, then handle its
formatting in `formatValue()` ([src/utils/index.js](src/utils/index.js)).

**Formatting rules** (`formatValue`): money fields → 2 decimals (`.00`);
`QTY`/`QTY_SLD` → 3 decimals (`.000`); `STRANS`/`ETRANS` → zero-padded 8;
`TER_NO` → zero-padded 3 (in filenames and columns).

**File naming:**
- EOD (consolidated): `EOD{ccode}{mmddyy}.csv`
- Per-transaction: `{ccode}{mmddyy}{ter}_{lastTrnNo}.csv`
- Hourly draft (temp): `temp_{MM}_{DD}_{YY}_hour_{H}_ter_{TER}.csv`

`mmddyy` / the date in filenames is the **business date** sent by the POS, which
can differ from the server's calendar date (after-midnight sales still belong to
the previous shift). The hourly cron matches on **hour only** for this reason.

**Rule:** never derive a date or hour from machine-local time. Anything that ends
up in a filename, an EOD lock key, or a temp-file bucket goes through the store-tz
helpers in [src/utils/index.js](src/utils/index.js) — `mmddyy()`,
`mmddyyUnderscored()`, `parseWireDate()`, `nowTz()` — which resolve against
`TIMEZONE` (default `Asia/Manila`), not the PC's clock.

`new Date("YYYY-MM-DD")` is the specific trap: it parses as **UTC** midnight, but
`getMonth()/getDate()/getFullYear()` read back **machine-local**, so a POS PC on a
negative UTC offset names the file a day early and the mall rejects it with
*"TRN_DATE in filename not equal to TRN_DATE inside the file"* (v2.52.4). Parsing
is strict on purpose: the CSV stores the raw `TRN_DATE` string while the filename
stores the parsed one, so a date that merely *looks* parseable must be rejected
rather than guessed at.

An EOD may finalize an hourly draft whose **filename** date is a day off (drafts
left by pre-v2.52.4 builds) only when the `TRN_DATE` **inside** that draft matches
the day being closed. Filename-only matching would sweep up drafts belonging to a
genuinely different business day — EOD is routinely posted for a prior day while
today's drafts are still accumulating — closing the current hour early and
breaking `TRANSACTION_NO` dedup, which Ayala rejects with *"There are same
TRANSACTION_NO"*.

## HTTP API

Served over HTTPS on 3843. Except `POST /pair`, every request needs
`Authorization: Bearer <device token>` and is rejected unless its ccode/uid/device_id
(and each CSV record's `CCCODE`) match the paired device; `src/security/secureApp.js`
then overwrites those fields from the grant. All POST bodies are JSON. `ccode` = `tenantCode + contractNumber`. `ter_no` is
normalized to 3 digits server-side.

| Method | Route | Purpose |
|---|---|---|
| GET | `/status`, `/getStatus` | Health + registered devices |
| GET | `/devices?ccode=` | Devices with online state + last-seen |
| POST | `/endOfDay` | Generate consolidated EOD from `{ data: Daily \| Daily[] }`. Reprocess-aware (see below). |
| POST | `/checkPreviousEOD` | `{ ccode, mmddyy }` → does an EOD file exist |
| POST | `/transaction` | Append one txn `{ data: {…TRANSACTION_FIELDS, items[]} }` to the hourly draft |
| POST | `/hourly` | Append a batch `{ date, hour, data: [] }` to the hourly draft |
| GET | `/heartbeat?ccode&ter_no&device_id&device_name` | Connectivity check; updates device presence |
| POST | `/eod/start` | Claim the cross-terminal EOD lock `{ ccode, mmddyy, ter_no, device_id?, uid? }` |
| GET | `/eod/status?ccode&mmddyy&ter_no&device_id&uid` | Lock + upload + reprocess state for this terminal. **Omit `mmddyy`** → `{ reprocessPending: [...] }` filtered to this terminal's pending days |
| POST | `/eod/reprocess` | Raise a cross-terminal reprocess `{ ccode, mmddyy, ter_no?, device_id? }` |
| POST | `/terminal/register` | Claim a store-wide-unique TER_NO `{ ccode, ter_no, device_id, uid?, device_name?, force? }`. **409** on cross-device conflict |
| GET | `/terminal/check?ccode&ter_no&device_id` | Read-only availability (no mutation) |

## Multi-Terminal Coordination (the heart of this service)

A **store = one CCCODE**. Several POS devices — possibly on **different Utak
accounts (UIDs)** — can share it. The bridge is the *only* component that sees
all of them, so it owns coordination that Firebase can't do across UIDs.

The consolidated EOD file has **one column per TER_NO**. Three subsystems keep
that file coherent:

### 1. Terminal registry — unique TER_NO ([terminalRegistry.service.js](src/services/terminalRegistry.service.js))
Duplicate TER_NO is catastrophic: a second device's `/endOfDay` would overwrite
the first terminal's column → silent sales loss. `register()` **hard-rejects
(409)** when a *different* `device_id` already owns a TER_NO for the ccode;
idempotent for the same device. A device re-registering releases its old TER_NO.
- `force:true` is an **explicit, human-confirmed takeover** (POS setup modal
  only) for reinstall recovery, where a device's id regenerates. Silent backfill
  paths (`/heartbeat`, `/eod/*`) never pass `force`, so they can't steal a number.
- `/heartbeat` + `/eod/status` also `touch()` the registry → drives the tray's
  online/offline device list (60s online window).

### 2. EOD lock ([eodLock.service.js](src/services/eodLock.service.js))
One lock per `(ccode, mmddyy)`. The first terminal is the "leader"; **a
non-leader is still allowed to upload its own subset** (the bridge merges by
TER_NO). `selfUploaded` is computed by parsing the live EOD file's `TER_NO` row.
Lock TTL is refreshed after each successful `/endOfDay`.

### 3. Grand-total chain ([eodConsolidation.service.js](src/services/eodConsolidation.service.js))
Ayala validates a **per-terminal running total**: `NEW_GRNTOT[T] − OLD_GRNTOT[T]`
= that terminal's day net, and `OLD_GRNTOT[T]` = that terminal's `NEW_GRNTOT` on
its *previous active day*. **The bridge owns this chain.** The POS app sends
`OLD_GRNTOT=0` / `NEW_GRNTOT=day net`; on every `/endOfDay` the bridge:
- `normalizeTerminalGrandTotal()` — rewrites the day's OLD/NEW from the
  terminal's prior EOD (keeps the net invariant).
- `cascadeTerminalForward()` — shifts that terminal's OLD/NEW across all later
  days. **Other terminals' columns are never touched.** Writes are atomic
  (`atomicWriteFile`, Windows-safe rename-over-existing).

### Reprocess (regenerate a past day across all terminals)
Triggered by `POST /eod/reprocess` (raised from the POS after an EOD or bulk
upload). Flow:
1. **Raise** ([handleReprocess](src/controllers/ayala.controller.js)): snapshot
   the live EOD → copy into staging (so non-resubmitting terminals carry
   forward), compute the **expected terminal set** (registry ∪ live file's
   TER_NO row), mark the day dirty.
2. **Detect**: each terminal's `BridgeMonitorService` polls `/eod/status`, sees
   `reprocess.selfPending`, and **silently re-runs that day's hourly + daily**.
3. **Re-submit** (`/endOfDay` while reprocess active): writes into the **staging**
   file (never live), backs up the terminal's old per-transaction files, marks
   the terminal done.
   - **Gating:** if `NO_TRN > 0` but no regenerated hourly/per-transaction file
     was finalized this request → **409**. Ayala cross-foots EOD against the
     hourly files, so a reprocess must regenerate **both** (not EOD-only).
4. **Finalize** (all expected terminals done, *or* the 5-min window elapses via
   the sweep cron): atomic-swap staging → live, cascade each done terminal
   forward, clear state. Offline terminals are carried forward from the snapshot;
   they catch up on next launch.

TTL: a reprocess stays open 24h (terminals may be offline); the carry-forward
finalize window is 5 min.

## Background Jobs ([ayala.job.js](src/jobs/ayala.job.js))

- **Hourly finalize** (`0 * * * *`): finalizes the *previous* hour's per-terminal
  temp drafts → official per-transaction files (counts txns, updates `NO_TRN`,
  renames); deletes empty drafts.
- **Reprocess sweep** (`* * * * *`): finalizes any reprocess whose window elapsed
  (offline-terminal carry-forward).
- **Time watcher** ([timeWatcher.js](src/jobs/timeWatcher.js)): polls the clock
  every 15s; a jump > 2 min (manual change / demo) restarts the cron jobs so
  `node-cron` schedules don't drift.

## Conventions & Gotchas

- **Logging:** `electron-log` everywhere, context-prefixed: `[EndOfDay]`,
  `[Reprocess]`, `[Cron]`, `[TerminalRegister]`, etc. Tray → "View Logs".
- **Windows-only paths** are hardcoded (`C:\AYALA\...`, `C:\UTAK\Temp`).
- **Express 5** — async error semantics differ from v4; keep the
  try/catch-and-respond pattern in controllers.
- The bridge IP is shown in the tray and can change on the LAN; the POS resolves
  it via `ENDPOINT(mode)`. The IP watcher notifies on change.
- Don't write anything non-final into `UPLOADS_DIR` — staging/backups belong in
  `STAGING_DIR`.
- **Load order:** `constants/ayala.js` reads `UPLOADS_DIR` and `PORT` once, at
  first require. In `main.js`, nothing that pulls it in may be required before
  `.env` and `config.json` are applied, or the chosen folder/port is ignored.

## Window (`ui/`)

Tray click or reopening the shortcut shows one window; closing hides it to the
tray. `ui/app.js` renders `uiState()` from `main.js` and calls `uiActions`
through `ui/preload.js` (`window.bridge(action, arg)`, our window only).
- **Ayala:** first-run address screen that turns green when a tablet connects;
  status with the last 7 business days per store, read from `UPLOADS_DIR` by
  `src/services/ayalaDays.service.js` (closed / missing a terminal / no end of
  day / re-sending / open), tablets, copy address, open or change the folder.
- **ACC:** mall choice, setup code, folder, last 7 days, Send now.

## Field Support Tools (`tools/`)

`tools/Fix Bridge Connection.cmd` — the merchant double-clicks this; it
self-elevates and runs `tools/Fix-BridgeNetwork.ps1`. Support can pass the
tablet's IP (`Fix Bridge Connection.cmd 192.168.0.55`) to test the POS side too.

It is **safe to re-run**: a healthy setting is reported, never churned. Only a
genuinely broken address triggers the repair. It writes a full transcript to
`Desktop\ayala-bridge-check.txt` for the merchant to send in.

The repair's whole point is that **nobody types a gateway** — the usual field
fault is a hand-typed static IP whose gateway does not exist on that network, so
IPv4 shows "No network access", the tray still says Running, and the POS
heartbeat aborts at ~10 s. The script flips the adapter to DHCP, reads what the router
really serves, then re-applies that same subnet/gateway/DNS statically so the
POS's stored `ipAddress` keeps working but cannot be wrong.

| Failure | Handling |
|---|---|
| Bridge app not running | FAIL, stop — nothing else is meaningful |
| Port held by another process | FAIL, names the process |
| Secure port 3843 not listening | FAIL; heartbeat proof only comes from a paired POS |
| Which adapter the POS uses | Wi-Fi **or** LAN cable, by evidence: the `-PosIp` subnet, then the tray's pinned Bridge IP (`%APPDATA%\ayala-bridge\config.json`), then Wi-Fi, then a lone cable |
| Two cables, nothing says which (store LAN + mall link) | FAIL, stop — never guess: the repair would re-address the mall link |
| No network connected | FAIL, stop |
| Static IP on the wrong subnet | repaired (DHCP → re-apply static) |
| APIPA `169.254.x.x` (DHCP never answered) | repaired |
| Duplicate IP on the LAN | repaired |
| No default gateway | repaired |
| Router serving no IPv4 at all | FAIL — "router fault, not a PC fault" |
| Second default gateway (mall Ethernet) | WARN + exact action; **not** auto-cleared |
| Another adapter on the same subnet | WARN |
| Firewall **block** rule for the bridge | removed — a block beats an allow, and Cancel on the first Windows popup creates one |
| Port not allowed inbound | rule added, profile Any |
| Network profile Public | set to Private |
| Third-party AV/firewall (McAfee etc.) | WARN — can't be fixed from here |
| PC sleeping / hibernating on AC | disabled |
| Adapter power saving (idle drops) | `PnPCapabilities=24` on the chosen adapter; Wi-Fi also gets powercfg → Maximum Performance |
| MAC randomization breaking a DHCP reservation | disabled for the SSID (Wi-Fi only) |
| Tablet on a different network | FAIL, only detectable with `-PosIp` |
| Router AP/Client Isolation or Guest mode | FAIL — inferred from "ARP resolves but no ping reply" |

Ends by printing the IP and port. Support then sets that in the tray (Bridge
IP), the POS's Ayala settings, and RTDB `/{uid}/mode/ipAddress` +
`/{uid}/mall/ayala/mode/ipAddress` — all must agree.

Reachable from the tray as **Fix Connection**, so a merchant never has to find
the file. It ships via `extraResources` (`resources/tools/`), **not** `files[]`
— the app is packed into `app.asar` and a `.cmd` inside the archive cannot be
executed. The `.cmd` self-elevates, so Windows raises the UAC prompt itself.

## Client Side (for cross-repo work)

The POS app (`utakmobile24`) talks to this bridge from
`src/mall/ayala/_shared/`:
- `bridge/BridgeMonitorService.ts` — polls health + drains queue + runs the
  silent reprocess worker.
- `helpers/getBridgeEodStatus.ts` (`getBridgePendingReprocesses`),
  `claimBridgeEodLock.ts`, `registerDeviceTerminal.ts`,
  `raiseBridgeEodReprocess.ts`, `getAyalaBridgeDeviceId.ts`.
- `builders/DailyBuilder.ts` emits `OLD_GRNTOT=0` / `NEW_GRNTOT=day net` — this
  bridge owns the consolidated chain. Keep both sides in sync when changing the
  grand-total contract or any EOD field.
