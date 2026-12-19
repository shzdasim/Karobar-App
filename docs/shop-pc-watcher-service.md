# Shop-PC watcher service — `CityPharmacyWatcher`

City Pharmacy channel only (branch `city-pharmacy`, config
`electron-builder.city.yml`). The public Karobar App installer
(`electron-builder.yml`, per-user, no service) is untouched by
everything in this document.

## Why

The shop PC is the always-on watcher for the customer app: online
orders, prescription relay and WhatsApp OTP must keep working at
night, after a reboot / Windows Update restart, before anyone logs
in, and while the desktop app is closed. A login item + sleep blocker
(the existing keep-alive work) covers "user logged in, app open"; a
Windows service covers the rest. This document is the
installer/packaging half: registering that service safely on
install, update and uninstall.

## Shape

| Item | Value |
| --- | --- |
| Service name / display name | `CityPharmacyWatcher` / City Pharmacy Watcher |
| Wrapper | WinSW **v2.14.2** (`WinSW-x64.exe`, stable 2.x), renamed `CityPharmacyWatcher.exe` |
| WinSW SHA-256 pin | `77bc980a0ad882ada588d7682ad4281fcdf4a540e6dd599e35d3a28d1f622448` |
| Binary in git | **Never.** Fetched in CI by `scripts/fetch-winsw.ps1`, hash-verified, placed at `watcher/CityPharmacyWatcher.exe` for packaging (`watcher/.gitignore`) |
| Wrapped executable | `<InstallDir>\City Pharmacy Karobar.exe --city-watcher-service` |
| Account | `LocalSystem` (runs before/without login) |
| Start | Automatic, **delayed** auto-start |
| On failure | Restart after 10s / 30s / 60s (last repeats); failure count resets after 1h healthy; **no reboot action** |
| Stop budget | 30s graceful (`stoptimeout`); installer waits 45s |
| Config | `%ProgramData%\CityPharmacy\watcher-config.json` — seeded once if absent, **preserved byte-for-byte** on update and uninstall |
| Logs | `%ProgramData%\CityPharmacy\logs\` — WinSW roll-by-size 10 MB × 8, plus `install-watcher.log` / `uninstall-watcher.log` transcripts |
| Installed files | `<InstallDir>\resources\watcher\` (exe, XML template, rendered XML, install/uninstall scripts, README) via `win.extraResources` |

Source files: `watcher/` (template, scripts, `installer.nsh`,
README), `scripts/fetch-winsw.ps1`, the `win.extraResources` + `nsis`
blocks in `electron-builder.city.yml`.

### Runtime contract (owned outside packaging — must hold)

Packaging assumes the desktop executable honours this; if any item is
missing the service will install and then misbehave, so each is on
the acceptance checklist:

1. `--city-watcher-service` mode (also signalled by env `CITY_PHARMACY_WATCHER=1`,
   config path in `CITY_PHARMACY_WATCHER_CONFIG`, install dir in
   `CITY_PHARMACY_INSTALL_DIR`, log dir in `CITY_PHARMACY_LOG_DIR`)
   opens **no window**, needs no desktop/session, and does the
   order/OTP watching headlessly.
2. Watcher and desktop UI must not fight: no single-instance lock
   that blocks the UI because the service holds it (or vice versa),
   and exactly one of them owns the backend port / WhatsApp sidecar /
   SQLite writes at a time (or they coordinate explicitly). The
   existing login-item auto-start + this service must not double-run
   the watcher.
3. Fatal error ⇒ exit non-zero, so SCM failure actions restart it.
   Clean stop (service stop) ⇒ exit 0 within 30s, flushing OTP/order
   state.
4. `watcher-config.json` is **data only**: never launch a command,
   executable or script path taken from it, and validate any path in
   it. (Standard users can modify the file — see ACL below — while
   the service runs as SYSTEM. The privilege boundary is the
   per-machine install dir, not the config.)
5. The service runs in session 0 as LocalSystem: no mapped drives,
   no user profile, no `%APPDATA%` of the shop user. Anything it
   needs (DB path, storage dir, Firebase credentials) must reach it
   through `watcher-config.json` / ProgramData, written by the
   desktop app — not by reading the shop user's profile.

## Install / update / uninstall flow

electron-builder inserts `customInstall` **after** the old version is
uninstalled and files are extracted, so stopping the service there
would be too late (the running watcher is the app exe itself and
locks the files being replaced). `watcher/installer.nsh` therefore
uses four macros:

| Phase | Macro | Action |
| --- | --- | --- |
| Install/update start | `customInit` (`.onInit`) | Stop `CityPharmacyWatcher` if registered, wait ≤45s for Stopped. Failure ⇒ message + abort, nothing changed. Fresh install: no-op. |
| Files | (electron-builder) | Uninstall old version (update), extract new files incl. `resources\watcher\`. |
| Install/update end | `customInstall` | Run `install-watcher.ps1 -InstallDir $INSTDIR`: create/preserve ProgramData + config, render XML, unregister any stale registration, register, enforce delayed-auto + failure actions via `sc.exe`, start, wait for Running. Failure ⇒ loud message box with log path (install itself is already complete, so no abort into a half-registered state). |
| Uninstall/update start | `customUnInit` (`un.onInit`) | Stop the service, wait ≤45s. Failure ⇒ message + abort, nothing removed. |
| Uninstall | `customUnInstall` | **True uninstall:** run `uninstall-watcher.ps1` — stop + unregister the service only; failure aborts before files are removed so no service is left pointing at a deleted exe. **Update** (`${isUpdated}`, old uninstaller): stop only; registration + config stay for the new `customInstall` to re-register. |

Data preservation rules, in all three flows:

- `%ProgramData%\CityPharmacy\` (config, logs) is never deleted,
  and an existing `watcher-config.json` is never overwritten or
  merged — the install script only seeds it when absent.
- App data is untouched by the installer change:
  `deleteAppDataOnUninstall: false`, and the shop database/storage
  live outside the install dir.
- Uninstall removes **only** the service registration (plus the app
  files electron-builder normally removes). Reinstalling later picks
  the same config up again.

Known timing caveats:

- If setup is abandoned after `customInit` stopped the service
  (one-click install makes this hard, but killing setup does it),
  the watcher stays stopped until the next install or a manual
  `Start-Service CityPharmacyWatcher`.
- `customUnInstall` changes take effect one version later: the
  uninstaller that runs is the one written by the previously
  installed version. The first per-machine build's own uninstall
  behaviour is only exercised when that build is uninstalled or
  updated — test exactly that, not just install.
- Patch updates (`karobar-patch.tar.gz`) cannot deliver the service,
  the WinSW binary or NSIS changes. Shipping this requires a full
  City installer **and** a `minShellVersion` bump in `package.json`
  on the city branch, or patched installs will silently stay
  service-less.

## Per-machine installer — the decision Malik must accept

The City installer switches from per-user to **per-machine**
(`nsis.perMachine: true`, city config only). This is not cosmetic:

- A `LocalSystem` service must not point at an executable in a
  user-writable folder (`%LOCALAPPDATA%\Programs\...`): any standard
  user could replace it and get SYSTEM execution at next boot.
  Program Files closes that hole.
- Registering/removing a service needs elevation, so install,
  update and uninstall each show **one UAC prompt** and need admin
  credentials. A shop user without admin rights cannot update the
  City build. (The desktop app itself still runs unelevated.)
- Install location moves to `C:\Program Files\City Pharmacy
  Karobar`. The old per-user City install is replaced by the update
  flow; app data (`%APPDATA%\City Pharmacy Karobar`, Documents data)
  is preserved, and the login-item auto-start is re-pointed on first
  launch of the new build. Verify on a copy of the shop PC that no
  duplicate per-user copy/shortcut is left behind — if one is,
  uninstall the old per-user build first, then install per-machine.
- Unsigned installer + service registration + PowerShell scripts is
  exactly the shape SmartScreen/antivirus heuristics flag. Expect a
  SmartScreen warning until/unless the City installer is signed;
  test with the shop PC's actual antivirus.

If per-machine/UAC is not acceptable, the honest alternatives are:
keep per-user + login-item keep-alive only (no pre-login coverage),
or a per-user scheduled task at logon (same limit). A SYSTEM service
pointing into a user profile is not an acceptable middle option.

### ProgramData ACL

`install-watcher.ps1` sets `%ProgramData%\CityPharmacy` (and the
config file) to: SYSTEM + Administrators FullControl, **Users
Modify** — so the desktop app running as the shop user can write
`watcher-config.json` and read logs. Combined with runtime-contract
item 4 (config is data only), that keeps the boundary at the
install dir. If the desktop app turns out not to need to write the
config, tighten Users to ReadAndExecute in the same script.

## CI: the fetch step that still needs a human

The Muse GitHub App has **no Workflows permission**, so the
workflow change cannot be pushed from here. Malik (or anyone with
GitHub editor access) must add to
`.github/workflows/city-pharmacy-desktop.yml`:

1. Path triggers, so watcher-only changes build a desktop app:

   ```yaml
       paths:
         # ... existing entries ...
         - 'watcher/**'
         - 'scripts/fetch-winsw.ps1'
   ```

2. In the `build` job, after checkout and **before**
   `npx electron-builder`:

   ```yaml
       - name: Fetch WinSW (pinned, SHA256-verified)
         if: matrix.platform == 'win'
         run: .\scripts\fetch-winsw.ps1
   ```

Until that step exists, a Windows City build **fails closed** in
electron-builder (`watcher/CityPharmacyWatcher.exe` missing from
`extraResources`) — deliberate: better a red build than a shop-PC
installer that cannot register its service. macOS/Linux builds are
unaffected (the resources are Windows-only). Local Windows builds:
run `.\scripts\fetch-winsw.ps1` once first.

Bumping WinSW later: change version + SHA-256 together in
`scripts/fetch-winsw.ps1`, re-check the XML template against that
release's schema (2.x `<serviceaccount><user>` vs 3.x
`<username>` — do not mix), update the pin in the template header,
`watcher/README.md` and this doc, and re-run the Windows checklist.
WinSW is MIT-licensed; attribution is in `watcher/README.md`.

## Operating it

```powershell
Get-Service CityPharmacyWatcher
sc.exe qc CityPharmacyWatcher        # BINARY_PATH_NAME, START_TYPE (delayed), account
sc.exe qfailure CityPharmacyWatcher  # restart actions
Restart-Service CityPharmacyWatcher  # elevated
Get-Content "$env:ProgramData\CityPharmacy\logs\CityPharmacyWatcher.wrapper.log" -Tail 50
Get-Content "$env:ProgramData\CityPharmacy\logs\install-watcher.log" -Tail 50
```

Repair a broken registration (elevated): re-run
`resources\watcher\install-watcher.ps1 -InstallDir "<InstallDir>"`
from the installed folder — it re-renders the XML and re-registers
without touching the config.

Deliberately wiping watcher data (only when Malik says so, never as
part of uninstall): stop/unregister the service, then delete
`%ProgramData%\CityPharmacy` by hand.

Troubleshooting first checks: service present? start type delayed
auto? account LocalSystem? wrapper log in ProgramData logs? config
present and valid JSON? `--city-watcher-service` mode actually headless (no
window, no single-instance fight with the UI)? antivirus quarantined
`CityPharmacyWatcher.exe` or the PowerShell scripts?
