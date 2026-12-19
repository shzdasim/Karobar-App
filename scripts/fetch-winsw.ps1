#Requires -Version 5.1
<#
.SYNOPSIS
  Download the pinned WinSW wrapper for the City Pharmacy watcher
  service, verify its SHA-256, and place it where electron-builder
  packages it from.

.DESCRIPTION
  The WinSW binary is NEVER committed to git (see watcher/.gitignore).
  CI runs this on the Windows runner before electron-builder:

      - name: Fetch WinSW (pinned, SHA256-verified)
        if: matrix.platform == 'win'
        run: .\scripts\fetch-winsw.ps1

  (That workflow step must be added by Malik / a GitHub editor - the
  GitHub App used by Muse has no Workflows permission. Until it
  exists, a Windows City build fails closed in electron-builder
  because watcher/CityPharmacyWatcher.exe is missing; macOS/Linux
  builds do not reference it. See docs/shop-pc-watcher-service.md.)

  Pin: WinSW v2.14.2 (stable 2.x line), WinSW-x64.exe, from the
  official winsw/winsw GitHub release. To bump: change $Version and
  $ExpectedSha256 together, re-check the XML syntax in
  watcher/CityPharmacyWatcher.xml.template against that release's
  docs (2.x <user> vs 3.x <username>), and re-run the Windows
  acceptance checklist. Never bump one without the other.

  Idempotent: an existing destination whose hash already matches is
  kept. A mismatched/corrupt destination is replaced only after the
  fresh download verifies - a bad download never overwrites a good
  binary, and a hash mismatch deletes the download and fails.
#>
[CmdletBinding()]
param(
    [string]$Destination = (Join-Path $PSScriptRoot '..\watcher\CityPharmacyWatcher.exe'),
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Version = '2.14.2'
$ExpectedSha256 = '77bc980a0ad882ada588d7682ad4281fcdf4a540e6dd599e35d3a28d1f622448'
$Url = "https://github.com/winsw/winsw/releases/download/v$Version/WinSW-x64.exe"

$Destination = [IO.Path]::GetFullPath($Destination)
$DestinationDir = Split-Path -Parent $Destination
if (-not (Test-Path -LiteralPath $DestinationDir -PathType Container)) {
    New-Item -ItemType Directory -Path $DestinationDir -Force | Out-Null
}

function Get-Sha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

if ((Test-Path -LiteralPath $Destination -PathType Leaf) -and -not $Force) {
    $existingHash = Get-Sha256 $Destination
    if ($existingHash -eq $ExpectedSha256) {
        Write-Host "[fetch-winsw] WinSW v$Version already present and verified: $Destination"
        return
    }
    Write-Host "[fetch-winsw] Existing file hash $existingHash does not match the pin; re-downloading."
}

# GitHub requires TLS 1.2+; Windows PowerShell 5.1 may default lower.
[Net.ServicePointManager]::SecurityProtocol =
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$tempPath = Join-Path $DestinationDir ('.winsw-download-' + [Guid]::NewGuid().ToString('N') + '.tmp')
try {
    Write-Host "[fetch-winsw] Downloading WinSW v$Version from $Url"
    Invoke-WebRequest -Uri $Url -OutFile $tempPath -UseBasicParsing

    $actualHash = Get-Sha256 $tempPath
    if ($actualHash -ne $ExpectedSha256) {
        throw "SHA-256 mismatch for WinSW v$Version. Expected $ExpectedSha256, got $actualHash. Refusing to use this binary - do not update the pin to match an unverified download; check the official release page."
    }

    Move-Item -LiteralPath $tempPath -Destination $Destination -Force
    Write-Host "[fetch-winsw] Verified SHA-256 $actualHash"
    Write-Host "[fetch-winsw] WinSW v$Version ready: $Destination"
} finally {
    if (Test-Path -LiteralPath $tempPath) {
        Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue
    }
}
