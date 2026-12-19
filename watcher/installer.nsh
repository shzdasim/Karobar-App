; City Pharmacy Karobar - NSIS customisation for the shop-PC watcher
; service (CityPharmacyWatcher, WinSW). CITY CHANNEL ONLY: this file is
; referenced solely by electron-builder.city.yml (nsis.include). The
; public electron-builder.yml has no include and no watcher, and must
; stay that way.
;
; Why four macros, not just customInstall/customUnInstall:
; electron-builder inserts customInstall AFTER the old version is
; uninstalled and the new files are extracted, so stopping the service
; there would be too late - the running watcher (the app exe itself,
; in session 0 as LocalSystem) would hold the files being replaced.
; The stop therefore happens in customInit (.onInit, before anything
; is touched) and customUnInit (un.onInit), while customInstall does
; the re-register + start after extraction and customUnInstall does
; the unregister on a true uninstall.
;
; Update vs uninstall: an update runs the PREVIOUS version's
; uninstaller with ${isUpdated} set. There the service is only
; stopped, never unregistered, and the new installer's customInstall
; re-registers it from the new XML/binary. A true uninstall removes
; the service registration only - %ProgramData%\CityPharmacy (config,
; logs) and all shop data are preserved by uninstall-watcher.ps1.
;
; Elevation: the City installer is per-machine (see
; electron-builder.city.yml), so installer and uninstaller run
; elevated after one UAC prompt and may manage the service. A
; standard user without admin credentials cannot install/update/
; uninstall the City build - that is the accepted cost of a
; LocalSystem service, and it must be told to Malik, not hidden.

; Stop the service if it exists and wait until it is fully stopped.
; No-op (exit 0) when the service is not registered (fresh install).
; $$ is NSIS escaping for a literal $ in the PowerShell command.
; Usage MUST be backtick-quoted (ExecWait `${CITY_WATCHER_STOP_CMD}`):
; the command contains single quotes ('Stopped'), so single-quoting
; the expansion breaks makensis (run #48: ExecWait got 14 params).
!define CITY_WATCHER_STOP_CMD `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$s = Get-Service -Name CityPharmacyWatcher -ErrorAction SilentlyContinue; if ($$null -ne $$s) { $$s.Refresh(); if ($$s.Status -ne 'Stopped') { Stop-Service -Name CityPharmacyWatcher -Force -ErrorAction Stop; $$s.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(45)) } }"`

!macro customInit
  ; Before uninstallOldVersion and before any file is extracted:
  ; release the lock the running watcher holds on the app exe and on
  ; resources\watcher\CityPharmacyWatcher.exe.
  DetailPrint "Stopping City Pharmacy Watcher service (if running)..."
  ExecWait `${CITY_WATCHER_STOP_CMD}` $0
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "The City Pharmacy Watcher service could not be stopped, so setup cannot safely replace the app files.$\r$\n$\r$\nNothing has been changed. Wait a minute and run setup again. If it keeps failing, restart the PC and run setup before opening Karobar." /SD IDOK
    Abort
  ${EndIf}
!macroend

!macro customInstall
  ; Files are extracted; (re)register the service from the new
  ; binary/XML and start it. install-watcher.ps1 preserves
  ; %ProgramData%\CityPharmacy\watcher-config.json byte-for-byte.
  DetailPrint "Registering City Pharmacy Watcher service..."
  ${If} ${FileExists} "$INSTDIR\resources\watcher\install-watcher.ps1"
    ExecWait 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\watcher\install-watcher.ps1" -InstallDir "$INSTDIR"' $0
  ${Else}
    StrCpy $0 1
  ${EndIf}
  ${If} $0 != 0
    ; Do not Abort here: app files are already installed and aborting
    ; would leave a half-registered install. Fail loudly instead -
    ; the watcher is what keeps orders/OTP alive at night, so a
    ; silent failure would strand the shop. Details are in
    ; %ProgramData%\CityPharmacy\logs\install-watcher.log.
    DetailPrint "ERROR: City Pharmacy Watcher service registration failed (exit $0)."
    MessageBox MB_OK|MB_ICONEXCLAMATION "Karobar was installed, but the City Pharmacy Watcher service could not be registered or started (exit $0).$\r$\n$\r$\nOnline orders and WhatsApp OTP will only work while Karobar is open until this is fixed.$\r$\n$\r$\nRun this setup again and accept the Windows administrator prompt. If it still fails, see C:\ProgramData\CityPharmacy\logs\install-watcher.log." /SD IDOK
  ${EndIf}
!macroend

!macro customUnInit
  ; Stop before the app-running check and before any file removal,
  ; on both true uninstall and update (old uninstaller).
  ExecWait `${CITY_WATCHER_STOP_CMD}` $0
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "The City Pharmacy Watcher service could not be stopped, so uninstall cannot safely continue.$\r$\n$\r$\nNothing has been removed. Wait a minute and try again, or restart the PC and uninstall before opening Karobar." /SD IDOK
    Abort
  ${EndIf}
!macroend

!macro customUnInstall
  ; Runs before the installed files are removed, so the scripts in
  ; resources\watcher are still present.
  ${If} ${isUpdated}
    ; Update: registration and ProgramData config stay; the new
    ; installer's customInstall re-registers and restarts the
    ; service. customUnInit above already stopped it.
    DetailPrint "Update: City Pharmacy Watcher service kept, will be re-registered."
  ${Else}
    DetailPrint "Removing City Pharmacy Watcher service (config and shop data are kept)..."
    ${If} ${FileExists} "$INSTDIR\resources\watcher\uninstall-watcher.ps1"
      ExecWait 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\watcher\uninstall-watcher.ps1"' $0
    ${Else}
      ; Partial install: fall back to SCM directly. sc.exe query
      ; exits 1060 when the service was never registered - that is
      ; success for our purposes, not a reason to trap the uninstall.
      ExecWait 'sc.exe query CityPharmacyWatcher' $0
      ${If} $0 == 0
        ExecWait 'sc.exe stop CityPharmacyWatcher' $0
        ExecWait 'sc.exe delete CityPharmacyWatcher' $0
      ${Else}
        StrCpy $0 0
      ${EndIf}
    ${EndIf}
    ${If} $0 != 0
      ; Abort before files are removed so the shop is not left with
      ; a service pointing at a deleted executable.
      MessageBox MB_OK|MB_ICONSTOP "The City Pharmacy Watcher service could not be removed (exit $0), so uninstall has been stopped and nothing was removed.$\r$\n$\r$\nTry again and accept the Windows administrator prompt. Your config, logs and shop data in C:\ProgramData\CityPharmacy are untouched either way." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend
