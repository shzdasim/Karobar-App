# City Pharmacy Watcher service (`watcher/`)

City Pharmacy channel only. The public Karobar App build does not
package, install or reference anything in this folder.

Full operator/developer guide: `docs/shop-pc-watcher-service.md`.

## What this is

`CityPharmacyWatcher` is a Windows service that runs the City desktop
executable in headless watcher mode (`--city-watcher-service`), so online-order /
WhatsApp-OTP watching stays alive 24/7 on the shop PC — before login,
after a reboot/Windows Update, and while the desktop app is closed.
It is wrapped with [WinSW](https://github.com/winsw/winsw) (Windows
Service Wrapper, MIT licence, © The WinSW contributors).

- Start: **Automatic (Delayed Start)**, account **LocalSystem**
- Failure: restart after 10s, then 30s, then 60s (repeating);
  failure count resets after 1 hour healthy. Never reboots the PC.
- Config: `%ProgramData%\CityPharmacy\watcher-config.json`
  (seeded once, preserved byte-for-byte on update and uninstall)
- Logs: `%ProgramData%\CityPharmacy\logs\` (roll-by-size, 10 MB × 8)

## Files

| File | Purpose |
| --- | --- |
| `CityPharmacyWatcher.xml.template` | WinSW 2.x service definition template; `__PLACEHOLDER__`s are rendered at install time. |
| `install-watcher.ps1` | Render XML, seed/preserve config, (re)register + start the service. Idempotent; elevated. |
| `uninstall-watcher.ps1` | Stop + unregister the service only. Never deletes config, logs or shop data. |
| `installer.nsh` | NSIS macros (city builder only): stop before file replace, re-register after, unregister on true uninstall. |
| `CityPharmacyWatcher.exe` | **Not in git.** WinSW v2.14.2 `WinSW-x64.exe` renamed; fetched + SHA-256-verified by `scripts/fetch-winsw.ps1`. |
| `CityPharmacyWatcher.xml` | **Not in git / not shipped.** Rendered beside the exe at install time. |

Installed layout: `<InstallDir>\resources\watcher\` (via
`win.extraResources` in `electron-builder.city.yml`).

## Building a Windows City installer locally

```powershell
.\scripts\fetch-winsw.ps1   # pinned WinSW v2.14.2, SHA-256 checked
npx electron-builder --win --config electron-builder.city.yml --publish never
```

Without the fetch step the Windows build fails closed (missing
`extraResources` file) rather than shipping an installer whose
service registration would fail on the shop PC. macOS/Linux City
builds never reference the binary.

In CI the fetch step must run on the Windows runner before
electron-builder — see `docs/shop-pc-watcher-service.md` for the exact
workflow snippet. That workflow edit needs Malik / a GitHub editor
(the Muse GitHub App has no Workflows permission).

## Manual repair (elevated PowerShell)

```powershell
# Re-register + start after a failed install/update:
& "C:\Program Files\City Pharmacy Karobar\resources\watcher\install-watcher.ps1" `
    -InstallDir "C:\Program Files\City Pharmacy Karobar"

Get-Service CityPharmacyWatcher
sc.exe qc CityPharmacyWatcher        # start type / account / binary path
sc.exe qfailure CityPharmacyWatcher  # restart actions

# Remove the service only (config/logs/data preserved):
& "C:\Program Files\City Pharmacy Karobar\resources\watcher\uninstall-watcher.ps1"
```
