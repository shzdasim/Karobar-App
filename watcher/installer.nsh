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
; Exit codes (the ONLY contract with the macros below):
;   0 = service absent, already stopped, or now stopped - safe.
;   2 = service exists but Windows denied the stop (not elevated).
;   3 = service still not stopped after 60s, or unexpected error.
; Every path exits EXPLICITLY. Regression (2026-12-20, Malik shop
; PC, fresh 3.1.50 setup after restart, watcher never installed):
; the old one-liner ended in `if ($null -ne $s) { ... }` with no
; exit statement. With the service absent, Get-Service fails
; (silently), $? stays False, the empty if does not reset it, and
; powershell.exe exits 1 - so setup aborted claiming it could not
; stop a service that did not exist. Never rely on $? here.
; The loop (not WaitForStatus) also covers StartPending right after
; a reboot (delayed auto-start): Stop-Service throws while the
; service is still starting, so retry until Stopped or deadline.
; 60s > WinSW <stoptimeout> 30sec in the XML template.
; $$ is NSIS escaping for a literal $ in the PowerShell command.
; Usage MUST be backtick-quoted (ExecWait `${CITY_WATCHER_STOP_CMD}`):
; the command contains single quotes ('Stopped'), so single-quoting
; the expansion breaks makensis (run #48: ExecWait got 14 params).
!define CITY_WATCHER_STOP_CMD `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "try { $$deadline = (Get-Date).AddSeconds(60); while ($$true) { $$s = Get-Service -Name CityPharmacyWatcher -ErrorAction SilentlyContinue; if ($$null -eq $$s) { exit 0 }; $$s.Refresh(); if ($$s.Status -eq 'Stopped') { exit 0 }; if ((Get-Date) -gt $$deadline) { exit 3 }; try { Stop-Service -Name CityPharmacyWatcher -Force -ErrorAction Stop } catch { if ($$_.Exception.Message -match 'Cannot open|Access is denied|denied') { exit 2 } }; Start-Sleep -Seconds 2 } } catch { exit 3 }"`

; Shared stop-or-abort for install and uninstall. ${VERB} is
; "setup" or "uninstall" for the plain-English message. Only a
; genuinely unstoppable running service (or a denied stop) aborts;
; absent/stopped (exit 0) never reaches a MessageBox.
!macro CityWatcherStopOrAbort VERB
  DetailPrint "Stopping City Pharmacy Watcher service (if running)..."
  ExecWait `${CITY_WATCHER_STOP_CMD}` $0
  ${If} $0 == 2
    MessageBox MB_OK|MB_ICONSTOP "Windows would not let ${VERB} stop the City Pharmacy Watcher service, because ${VERB} is not running as administrator.$\r$\n$\r$\nNothing has been changed. Right-click the setup file, choose 'Run as administrator', accept the Windows prompt, and try again." /SD IDOK
    Abort
  ${ElseIf} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "The City Pharmacy Watcher service is still running and could not be stopped, so ${VERB} cannot safely replace the app files.$\r$\n$\r$\nNothing has been changed. Wait a minute and run ${VERB} again. If it keeps failing, restart the PC and run ${VERB} before opening Karobar." /SD IDOK
    Abort
  ${EndIf}
!macroend

; Close real Karobar processes before files are replaced.
; Regression (2026-12-20, Malik shop PC, 3.1.51 setup):
; "City Pharmacy Karobar cannot be closed" with everything
; closed and only setup running. electron-builder default
; CHECK_APP_RUNNING matches ANY process whose path starts
; with $INSTDIR (no separator, no classification): the UI,
; renderer/gpu children, the backend fork and the WhatsApp
; sidecar are all the same exe (ELECTRON_RUN_AS_NODE), and
; the headless watcher service is that exe too. Closing the
; window can leave backend/sidecar orphans (stopBackend
; SIGTERMs only the backend; on Windows that orphans the
; sidecar), the old per-user copy lives in a different
; $INSTDIR than the new per-machine one, and the OLD
; uninstaller checks running processes BEFORE customUnInit
; stops the service and before elevation. Fix: elevated
; customInit/customUnInit stop the service, then run this
; script across BOTH install dirs before the old uninstaller
; or the section check ever runs; customCheckAppRunning
; replaces the default check with the same script.
; Excluded: setup itself, uninstallers, the WinSW wrapper
; and the --city-watcher-service headless process (the
; service stop above owns those). UI with a window gets a
; graceful CloseMainWindow and is never force-killed
; (exit 4 = close it manually); windowless UI/backend/
; sidecar orphans are stopped, then forced. Every scan is
; logged to %ProgramData%\CityPharmacy\logs\
; installer-process-check.log. Exit codes:
;   0 clear / closed   2 stop denied   3 still running/error
;   4 UI window still open (manual close, unsaved work safe)
!macro CityCloseAppProcessesOrAbort VERB ACTION
  DetailPrint "Closing Karobar processes (if any)..."
  InitPluginsDir
  FileOpen $1 "$PLUGINSDIR\city-close-app.ps1" w
  FileWrite $1 "$$ErrorActionPreference = 'Continue'$\r$\n"
  FileWrite $1 "$$logDir = Join-Path $$env:ProgramData 'CityPharmacy\logs'$\r$\n"
  FileWrite $1 "try { New-Item -ItemType Directory -Force -Path $$logDir | Out-Null } catch { $$logDir = $$env:TEMP }$\r$\n"
  FileWrite $1 "$$log = Join-Path $$logDir 'installer-process-check.log'$\r$\n"
  FileWrite $1 "function Log($$m) { try { Add-Content -Path $$log -Value ((Get-Date -Format s) + ' ' + $$m) } catch {} }$\r$\n"
  FileWrite $1 "$$script:denied = $$false$\r$\n"
  FileWrite $1 "try {$\r$\n"
  FileWrite $1 "  Log ('--- close-app check instdir=' + $$env:CITY_KAROBAR_INSTDIR + ' pid=' + $$PID)$\r$\n"
  FileWrite $1 "  $$dirs = @()$\r$\n"
  FileWrite $1 "  function AddDir($$d) { if ($$d) { $$script:dirs += $$d.TrimEnd('\') } }$\r$\n"
  FileWrite $1 "  AddDir $$env:CITY_KAROBAR_INSTDIR$\r$\n"
  FileWrite $1 "  AddDir (Join-Path $$env:LOCALAPPDATA 'Programs\City Pharmacy Karobar')$\r$\n"
  FileWrite $1 "  AddDir (Join-Path $$env:ProgramFiles 'City Pharmacy Karobar')$\r$\n"
  FileWrite $1 "  $$regKey = $$env:CITY_KAROBAR_INSTALL_REGISTRY_KEY$\r$\n"
  FileWrite $1 "  if ($$regKey) {$\r$\n"
  FileWrite $1 "    foreach ($$hive in @('HKCU:', 'HKLM:')) {$\r$\n"
  FileWrite $1 "      try { AddDir (Get-ItemProperty -Path ($$hive + '\' + $$regKey) -ErrorAction Stop).InstallLocation } catch {}$\r$\n"
  FileWrite $1 "    }$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  $$dirs = @($$dirs | Select-Object -Unique)$\r$\n"
  FileWrite $1 "  Log ('dirs: ' + ($$dirs -join ' | '))$\r$\n"
  FileWrite $1 "  function Kind($$p) {$\r$\n"
  FileWrite $1 "    $$c = [string]$$p.CommandLine$\r$\n"
  FileWrite $1 "    if ($$c -match 'whatsapp-agent\.mjs') { return 'sidecar' }$\r$\n"
  FileWrite $1 "    if ($$c -match 'src\\index\.js') { return 'backend' }$\r$\n"
  FileWrite $1 "    if ($$c -match '--type=') { return 'electron-child' }$\r$\n"
  FileWrite $1 "    return 'ui'$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  function Scan {$\r$\n"
  FileWrite $1 "    $$found = @()$\r$\n"
  FileWrite $1 "    foreach ($$p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {$\r$\n"
  FileWrite $1 "      if ($$p.ProcessId -eq $$PID) { continue }$\r$\n"
  FileWrite $1 "      if (-not $$p.ExecutablePath) {$\r$\n"
  FileWrite $1 "        if ($$p.Name -eq 'City Pharmacy Karobar.exe') { Log ('unknown-path same-name pid=' + $$p.ProcessId + ' session=' + $$p.SessionId + ' (not blocking)') }$\r$\n"
  FileWrite $1 "        continue$\r$\n"
  FileWrite $1 "      }$\r$\n"
  FileWrite $1 "      $$inDir = $$false$\r$\n"
  FileWrite $1 "      foreach ($$d in $$dirs) {$\r$\n"
  FileWrite $1 "        if ($$p.ExecutablePath.StartsWith($$d + '\', [System.StringComparison]::OrdinalIgnoreCase)) { $$inDir = $$true; break }$\r$\n"
  FileWrite $1 "      }$\r$\n"
  FileWrite $1 "      if (-not $$inDir) { continue }$\r$\n"
  FileWrite $1 "      if ($$p.Name -eq 'CityPharmacyWatcher.exe') { Log ('exclude watcher wrapper pid=' + $$p.ProcessId); continue }$\r$\n"
  FileWrite $1 "      if ($$p.Name -like 'Uninstall*.exe' -or $$p.Name -eq 'old-uninstaller.exe' -or $$p.Name -like 'CityPharmacyKarobar-Setup*.exe') { Log ('exclude setup/uninstaller pid=' + $$p.ProcessId + ' name=' + $$p.Name); continue }$\r$\n"
  FileWrite $1 "      if ([string]$$p.CommandLine -match '--city-watcher-service') { Log ('exclude headless watcher pid=' + $$p.ProcessId + ' (service stop owns it)'); continue }$\r$\n"
  FileWrite $1 "      $$found += $$p$\r$\n"
  FileWrite $1 "    }$\r$\n"
  FileWrite $1 "    return $$found$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  function LogAll($$list, $$label) {$\r$\n"
  FileWrite $1 "    foreach ($$p in $$list) { Log ($$label + ' pid=' + $$p.ProcessId + ' kind=' + (Kind $$p) + ' session=' + $$p.SessionId + ' path=' + $$p.ExecutablePath + ' cmd=' + $$p.CommandLine) }$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  function StopOne($$p, $$force) {$\r$\n"
  FileWrite $1 "    try {$\r$\n"
  FileWrite $1 "      if ($$force) { Stop-Process -Id $$p.ProcessId -Force -ErrorAction Stop }$\r$\n"
  FileWrite $1 "      else { Stop-Process -Id $$p.ProcessId -ErrorAction Stop }$\r$\n"
  FileWrite $1 "      Log ('stopped pid=' + $$p.ProcessId + ' force=' + $$force)$\r$\n"
  FileWrite $1 "    } catch {$\r$\n"
  FileWrite $1 "      if ($$_.Exception.Message -match 'denied|Access') { $$script:denied = $$true }$\r$\n"
  FileWrite $1 "      Log ('stop failed pid=' + $$p.ProcessId + ': ' + $$_.Exception.Message)$\r$\n"
  FileWrite $1 "    }$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  $$c = @(Scan); LogAll $$c 'found'$\r$\n"
  FileWrite $1 "  if ($$c.Count -eq 0) { Log 'clear: nothing to close'; exit 0 }$\r$\n"
  FileWrite $1 "  foreach ($$p in @($$c | Where-Object { (Kind $$_) -eq 'ui' })) {$\r$\n"
  FileWrite $1 "    try {$\r$\n"
  FileWrite $1 "      $$proc = Get-Process -Id $$p.ProcessId -ErrorAction Stop$\r$\n"
  FileWrite $1 "      if ($$proc.MainWindowHandle -ne 0) { [void]$$proc.CloseMainWindow(); Log ('CloseMainWindow pid=' + $$p.ProcessId) }$\r$\n"
  FileWrite $1 "    } catch { Log ('close-window failed pid=' + $$p.ProcessId + ': ' + $$_.Exception.Message) }$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  $$deadline = (Get-Date).AddSeconds(6)$\r$\n"
  FileWrite $1 "  while ((Get-Date) -lt $$deadline) {$\r$\n"
  FileWrite $1 "    Start-Sleep -Seconds 1$\r$\n"
  FileWrite $1 "    $$c = @(Scan)$\r$\n"
  FileWrite $1 "    if (@($$c | Where-Object { (Kind $$_) -eq 'ui' }).Count -eq 0) { break }$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  $$uiLeft = @($$c | Where-Object { (Kind $$_) -eq 'ui' })$\r$\n"
  FileWrite $1 "  $$uiWithWindow = @()$\r$\n"
  FileWrite $1 "  foreach ($$p in $$uiLeft) {$\r$\n"
  FileWrite $1 "    try { if ((Get-Process -Id $$p.ProcessId -ErrorAction Stop).MainWindowHandle -ne 0) { $$uiWithWindow += $$p } } catch {}$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  if ($$uiWithWindow.Count -gt 0) { LogAll $$uiWithWindow 'ui-still-open'; exit 4 }$\r$\n"
  FileWrite $1 "  foreach ($$kind in @('ui', 'electron-child', 'backend', 'sidecar')) {$\r$\n"
  FileWrite $1 "    foreach ($$p in @($$c | Where-Object { (Kind $$_) -eq $$kind })) { StopOne $$p $$false }$\r$\n"
  FileWrite $1 "    Start-Sleep -Seconds 1$\r$\n"
  FileWrite $1 "    $$c = @(Scan)$\r$\n"
  FileWrite $1 "    if ($$c.Count -eq 0) { Log 'clear after graceful stop'; exit 0 }$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  $$deadline = (Get-Date).AddSeconds(20)$\r$\n"
  FileWrite $1 "  while ((Get-Date) -lt $$deadline) {$\r$\n"
  FileWrite $1 "    foreach ($$p in $$c) { if ((Kind $$p) -ne 'ui') { StopOne $$p $$true } }$\r$\n"
  FileWrite $1 "    Start-Sleep -Seconds 1$\r$\n"
  FileWrite $1 "    $$c = @(Scan)$\r$\n"
  FileWrite $1 "    if ($$c.Count -eq 0) { Log 'clear after force stop'; exit 0 }$\r$\n"
  FileWrite $1 "  }$\r$\n"
  FileWrite $1 "  LogAll $$c 'still-running'$\r$\n"
  FileWrite $1 "  if ($$script:denied) { exit 2 }$\r$\n"
  FileWrite $1 "  exit 3$\r$\n"
  FileWrite $1 "} catch {$\r$\n"
  FileWrite $1 "  Log ('error: ' + $$_.Exception.Message)$\r$\n"
  FileWrite $1 "  exit 3$\r$\n"
  FileWrite $1 "}$\r$\n"
  FileClose $1
  System::Call 'kernel32::SetEnvironmentVariable(t "CITY_KAROBAR_INSTDIR", t "$INSTDIR")i.r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "CITY_KAROBAR_INSTALL_REGISTRY_KEY", t "${INSTALL_REGISTRY_KEY}")i.r0'
  ExecWait 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\city-close-app.ps1"' $0
  ${If} $0 == 4
    MessageBox MB_OK|MB_ICONEXCLAMATION "Karobar is still open. Please save your work, close Karobar, then run ${VERB} again.$\r$\n$\r$\nNothing has been changed yet." /SD IDOK
    ${ACTION}
  ${ElseIf} $0 == 2
    MessageBox MB_OK|MB_ICONSTOP "Windows would not let ${VERB} close a Karobar background process, because ${VERB} is not running as administrator.$\r$\n$\r$\nRight-click the setup file, choose 'Run as administrator', and try again. Details: C:\ProgramData\CityPharmacy\logs\installer-process-check.log" /SD IDOK
    ${ACTION}
  ${ElseIf} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "A Karobar background process could not be closed, so ${VERB} cannot safely replace the app files.$\r$\n$\r$\nOpen Task Manager, end every 'City Pharmacy Karobar' process (do not end this setup), then run ${VERB} again. Details: C:\ProgramData\CityPharmacy\logs\installer-process-check.log" /SD IDOK
    ${ACTION}
  ${EndIf}
!macroend

; Replace electron-builder default app-running check (any
; process under $INSTDIR) with the classifying script above.
!macro customCheckAppRunning
  !insertmacro CityCloseAppProcessesOrAbort "setup" Quit
!macroend

!macro customInit
  ; Before uninstallOldVersion and before any file is extracted:
  ; release the lock the running watcher holds on the app exe and on
  ; resources\watcher\CityPharmacyWatcher.exe. The installer itself
  ; is RequestExecutionLevel admin (perMachine), so UAC elevation
  ; has already happened before .onInit; exit 2 here means the
  ; elevation was somehow not granted.
  !insertmacro CityWatcherStopOrAbort "setup"
  ; Elevated here, before uninstallOldVersion runs the OLD
  ; uninstaller (whose baked-in check runs before its own
  ; customUnInit/elevation and matches any process under its
  ; $INSTDIR): close UI/backend/sidecar orphans across the
  ; per-machine and old per-user install dirs first.
  !insertmacro CityCloseAppProcessesOrAbort "setup" Abort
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
  ; on both true uninstall and update (old uninstaller). The
  ; uninstaller starts unelevated (RequestExecutionLevel user) but
  ; electron-builder's initMultiUser elevates before customUnInit
  ; for per-machine installs; if that elevation was declined, the
  ; stop exits 2 and the message says to run as administrator.
  ; Absent/stopped service exits 0 and never blocks uninstall.
  !insertmacro CityWatcherStopOrAbort "uninstall"
  ; initMultiUser has elevated by now: close any UI/backend/
  ; sidecar orphans the unelevated check could not touch.
  !insertmacro CityCloseAppProcessesOrAbort "uninstall" Abort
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
