#Requires -Version 5.1
<#
.SYNOPSIS
  Register (or re-register) and start the CityPharmacyWatcher service.

.DESCRIPTION
  City Pharmacy channel only. Run by the City NSIS installer
  (watcher/installer.nsh customInstall) after the app files are in
  place, and safe to run by hand from an elevated PowerShell for repair:

    powershell -NoProfile -ExecutionPolicy Bypass -File `
      "C:\Program Files\City Pharmacy Karobar\resources\watcher\install-watcher.ps1" `
      -InstallDir "C:\Program Files\City Pharmacy Karobar"

  Idempotent: an existing service is stopped, unregistered and
  re-registered from the freshly rendered XML, then started. That is
  what makes an app update pick up a new WinSW binary / XML / exe path.

  Data safety: %ProgramData%\CityPharmacy\watcher-config.json is seeded
  ONLY if absent and is never overwritten, merged or deleted here.
  Logs and all other ProgramData content are likewise preserved.

  Requires Administrator (service registration). The City installer is
  per-machine, so it is already elevated when it calls this.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$InstallDir,

    # Defaults to the City desktop executable inside -InstallDir.
    [string]$ExecutablePath,

    [string]$ProgramDataDir = (Join-Path $env:ProgramData 'CityPharmacy'),

    [switch]$NoStart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ServiceName = 'CityPharmacyWatcher'
$WatcherDir = $PSScriptRoot
$WinSwExe = Join-Path $WatcherDir 'CityPharmacyWatcher.exe'
$TemplatePath = Join-Path $WatcherDir 'CityPharmacyWatcher.xml.template'
$RenderedXmlPath = Join-Path $WatcherDir 'CityPharmacyWatcher.xml'
$ConfigPath = Join-Path $ProgramDataDir 'watcher-config.json'
$LogDir = Join-Path $ProgramDataDir 'logs'

function Write-Step([string]$Message) {
    Write-Host "[watcher-install] $Message"
}

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Administrator rights are required to register the CityPharmacyWatcher service. Re-run the City Pharmacy installer and accept the Windows (UAC) prompt, or run this script from an elevated PowerShell.'
    }
}

function Invoke-WinSw([string]$Command) {
    Write-Step "WinSW $Command"
    & $WinSwExe $Command
    if ($LASTEXITCODE -ne 0) {
        throw "WinSW '$Command' failed with exit code $LASTEXITCODE. See $LogDir for the wrapper log."
    }
}

function Wait-ServiceGone([int]$TimeoutSeconds = 20) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ($null -eq (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
            return $true
        }
        Start-Sleep -Milliseconds 500
    }
    return ($null -eq (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue))
}

function Stop-WatcherService {
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -eq $svc) { return }
    $svc.Refresh()
    if ($svc.Status -ne 'Stopped') {
        Write-Step "Stopping existing $ServiceName service (status: $($svc.Status))"
        Stop-Service -Name $ServiceName -Force
        $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(45))
    }
}

function Set-WatcherAcl([string]$Path, [bool]$IsDirectory) {
    # SYSTEM + Administrators: full. Standard users: modify, so the
    # desktop app (running as the shop user) can write watcher-config
    # and read logs. The executable itself stays in per-machine
    # Program Files, which standard users cannot modify - that, not
    # this ACL, is the privilege boundary. watcher-config.json must
    # therefore be treated by the runtime as data only, never as a
    # command/executable path to launch.
    try {
        $acl = Get-Acl -LiteralPath $Path
        $inheritance = 'None'
        if ($IsDirectory) { $inheritance = 'ContainerInherit, ObjectInherit' }
        foreach ($ruleSpec in @(
                @{ Identity = 'NT AUTHORITY\SYSTEM'; Rights = 'FullControl' },
                @{ Identity = 'BUILTIN\Administrators'; Rights = 'FullControl' },
                @{ Identity = 'BUILTIN\Users'; Rights = 'Modify' }
            )) {
            $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
                $ruleSpec.Identity, $ruleSpec.Rights, $inheritance, 'None', 'Allow')
            $acl.SetAccessRule($rule)
        }
        Set-Acl -LiteralPath $Path -AclObject $acl
    } catch {
        Write-Warning "[watcher-install] Could not set ACL on $Path : $($_.Exception.Message). The service (LocalSystem) is unaffected, but the desktop app may be unable to write watcher-config.json."
    }
}

Assert-Administrator

if (-not (Test-Path -LiteralPath $InstallDir -PathType Container)) {
    throw "InstallDir does not exist: $InstallDir"
}
$InstallDir = (Resolve-Path -LiteralPath $InstallDir).Path

if ([string]::IsNullOrWhiteSpace($ExecutablePath)) {
    $ExecutablePath = Join-Path $InstallDir 'City Pharmacy Karobar.exe'
}
if (-not (Test-Path -LiteralPath $ExecutablePath -PathType Leaf)) {
    throw "Watcher executable does not exist: $ExecutablePath"
}
$ExecutablePath = (Resolve-Path -LiteralPath $ExecutablePath).Path
$ProgramDataDir = [IO.Path]::GetFullPath($ProgramDataDir)
if (-not (Test-Path -LiteralPath $WinSwExe -PathType Leaf)) {
    throw "WinSW wrapper missing: $WinSwExe. In a packaged build this means the CI fetch step (scripts/fetch-winsw.ps1) did not run; in a dev checkout, run scripts/fetch-winsw.ps1 first. The binary is never committed to git."
}
if (-not (Test-Path -LiteralPath $TemplatePath -PathType Leaf)) {
    throw "WinSW XML template missing: $TemplatePath"
}

# --- ProgramData: create if needed, never delete anything -----------
foreach ($dir in @($ProgramDataDir, $LogDir)) {
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        Write-Step "Created $dir"
    }
}
Set-WatcherAcl $ProgramDataDir $true
Set-WatcherAcl $LogDir $true

# Transcript for post-mortem of installer-time failures (append only).
try {
    Start-Transcript -Path (Join-Path $LogDir 'install-watcher.log') -Append | Out-Null
    $transcriptStarted = $true
} catch {
    $transcriptStarted = $false
}

try {
    # --- Config: seed once, preserve byte-for-byte afterwards -------
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
        Write-Step "Preserving existing config: $ConfigPath"
    } else {
        $seed = [ordered]@{
            schemaVersion = 1
            enabled       = $true
        } | ConvertTo-Json
        # UTF-8 without BOM: a BOM breaks strict JSON parsers.
        [IO.File]::WriteAllText($ConfigPath, $seed + "`r`n",
            (New-Object Text.UTF8Encoding($false)))
        Write-Step "Seeded new config: $ConfigPath"
    }
    Set-WatcherAcl $ConfigPath $false

    # --- Render the WinSW XML beside the wrapper exe ----------------
    $xml = [IO.File]::ReadAllText($TemplatePath)
    $replacements = [ordered]@{
        '__INSTALL_DIR__'      = $InstallDir
        '__EXECUTABLE_PATH__'  = $ExecutablePath
        '__PROGRAM_DATA_DIR__' = $ProgramDataDir
        '__CONFIG_PATH__'      = $ConfigPath
        '__LOG_DIR__'          = $LogDir
    }
    foreach ($key in $replacements.Keys) {
        $escaped = [Security.SecurityElement]::Escape([string]$replacements[$key])
        $xml = $xml.Replace($key, $escaped)
    }
    if ($xml -match '__[A-Z_]+__') {
        throw "Unreplaced placeholder left in rendered XML: $($Matches[0])"
    }
    [IO.File]::WriteAllText($RenderedXmlPath, $xml,
        (New-Object Text.UTF8Encoding($false)))
    Write-Step "Rendered $RenderedXmlPath"

    # --- (Re)register ------------------------------------------------
    $existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        Stop-WatcherService
        Invoke-WinSw 'uninstall'
        if (-not (Wait-ServiceGone)) {
            throw "$ServiceName is still registered after WinSW uninstall (a handle may be open in Services.msc - close it and re-run). Config and logs in $ProgramDataDir were not touched."
        }
    }

    Invoke-WinSw 'install'

    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -eq $svc) {
        throw "WinSW reported success but service $ServiceName is not registered."
    }

    # Belt and braces: enforce delayed-auto-start and failure actions
    # through SCM as well as the XML, so a WinSW version that ignores
    # an element cannot silently downgrade the service. sc.exe needs
    # a space after '=' in each option.
    & sc.exe config $ServiceName 'start=' 'delayed-auto' | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "[watcher-install] sc.exe config delayed-auto failed (exit $LASTEXITCODE); relying on the WinSW XML startmode."
    }
    & sc.exe failure $ServiceName 'reset=' '3600' 'actions=' 'restart/10000/restart/30000/restart/60000' | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "[watcher-install] sc.exe failure actions failed (exit $LASTEXITCODE); relying on the WinSW XML onfailure actions."
    }
    # Also apply failure actions when the process exits cleanly with an
    # error reported to SCM, not only on a crash.
    & sc.exe failureflag $ServiceName '1' | Out-Null

    # The seeded config has no sqlitePath yet: the headless exe would
    # fatal-exit on it and the service would crash-loop to "Installed
    # but stopped" with no plain reason (Malik, 3.1.53). Register
    # only; the Settings panel Install/Start writes the real config
    # (sqlitePath/storageDir) and starts the service.
    $configReady = $false
    try {
        $configText = [IO.File]::ReadAllText($ConfigPath)
        $configReady = $configText -match '"sqlitePath"\s*:\s*"[^"]+"'
    } catch { }
    if ($NoStart) {
        Write-Step "$ServiceName registered (delayed auto-start, LocalSystem); not started (-NoStart)."
    } elseif (-not $configReady) {
        Write-Warning "[watcher-install] $ServiceName registered but NOT started: $ConfigPath has no sqlitePath yet. Open Karobar Settings -> Customer App -> Shop PC 24/7 -> Watcher service -> Start (writes the real config and starts it)."
    } else {
        Write-Step "Starting $ServiceName"
        Start-Service -Name $ServiceName
        $svc.Refresh()
        $svc.WaitForStatus('Running', [TimeSpan]::FromSeconds(45))
        Write-Step "$ServiceName is Running. Config: $ConfigPath  Logs: $LogDir"
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch { }
    }
}
