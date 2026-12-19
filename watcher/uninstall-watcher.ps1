#Requires -Version 5.1
<#
.SYNOPSIS
  Stop and unregister the CityPharmacyWatcher service. Nothing else.

.DESCRIPTION
  City Pharmacy channel only. Run by the City NSIS uninstaller
  (watcher/installer.nsh customUnInstall) on a true uninstall - never
  on an update, where the service is only stopped and then
  re-registered by the new installer's customInstall.

  Removes ONLY the Windows service registration. It deliberately does
  NOT delete:
    %ProgramData%\CityPharmacy\watcher-config.json  (operator config)
    %ProgramData%\CityPharmacy\logs\                (watcher logs)
    any shop database, storage, userData or Documents data
  so a later reinstall picks up exactly where the shop left off.
  Deleting that data is a manual, deliberate act - see
  docs/shop-pc-watcher-service.md.

  Safe to run when the service is already gone (exit 0), and falls
  back to sc.exe if the WinSW wrapper exe is missing (partial install).
#>
[CmdletBinding()]
param(
    [string]$ProgramDataDir = (Join-Path $env:ProgramData 'CityPharmacy')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ServiceName = 'CityPharmacyWatcher'
$WinSwExe = Join-Path $PSScriptRoot 'CityPharmacyWatcher.exe'
$LogDir = Join-Path $ProgramDataDir 'logs'

function Write-Step([string]$Message) {
    Write-Host "[watcher-uninstall] $Message"
}

$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($null -eq $svc) {
    Write-Step "$ServiceName is not registered; nothing to do. Data in $ProgramDataDir left untouched."
    return
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Administrator rights are required to remove the CityPharmacyWatcher service. Re-run the uninstaller and accept the Windows (UAC) prompt, or run this script from an elevated PowerShell.'
}

# Best-effort transcript; the log folder is preserved data.
$transcriptStarted = $false
try {
    if (Test-Path -LiteralPath $LogDir -PathType Container) {
        Start-Transcript -Path (Join-Path $LogDir 'uninstall-watcher.log') -Append | Out-Null
        $transcriptStarted = $true
    }
} catch {
    $transcriptStarted = $false
}

try {
    $svc.Refresh()
    if ($svc.Status -ne 'Stopped') {
        Write-Step "Stopping $ServiceName (status: $($svc.Status))"
        Stop-Service -Name $ServiceName -Force
        $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(45))
    }

    if (Test-Path -LiteralPath $WinSwExe -PathType Leaf) {
        Write-Step 'WinSW uninstall'
        & $WinSwExe uninstall
        if ($LASTEXITCODE -ne 0) {
            throw "WinSW 'uninstall' failed with exit code $LASTEXITCODE."
        }
    } else {
        Write-Step "WinSW wrapper missing ($WinSwExe); falling back to sc.exe delete."
        & sc.exe delete $ServiceName | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "sc.exe delete $ServiceName failed with exit code $LASTEXITCODE."
        }
    }

    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        if ($null -eq (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
            break
        }
        Start-Sleep -Milliseconds 500
    }
    if ($null -ne (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
        throw "$ServiceName is still registered after uninstall (a handle may be open in Services.msc - close it, reboot if needed, then run: sc.exe delete $ServiceName). Data in $ProgramDataDir was not touched."
    }

    Write-Step "$ServiceName removed. Config, logs and shop data in $ProgramDataDir were preserved."
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch { }
    }
}
