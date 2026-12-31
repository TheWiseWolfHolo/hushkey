<#
.SYNOPSIS
  Stops other accounts on this machine from changing the files hushkey runs from.

.DESCRIPTION
  A folder created on a non-system drive or shared root inherits whatever that parent grants, which
  on Windows often includes "Authenticated Users: Modify". Every account that can log on, sandbox
  accounts included, could then rewrite hushkey's code, its window program and the pages the
  confirmation windows show.

  This script cuts the install directory off from inherited permissions and grants:
    SYSTEM, Administrators   full control
    the owner account        Modify   (default, so scripts/install-local.ps1 keeps working without elevation)
    Users                    Read & execute

  With -AdminOnly the owner account also gets Read & execute only. Nothing running as you can then
  change the installed files, and installing or upgrading needs an elevated terminal.

  Run without -Apply to see the current permissions and what would change. Changing the ACL of a
  directory you do not own needs an elevated terminal; for one you own (the usual case after
  scripts/install-local.ps1) an ordinary terminal is enough.

.EXAMPLE
  pwsh -NoProfile -File scripts\harden-install-acl.ps1            # show only
  pwsh -NoProfile -File scripts\harden-install-acl.ps1 -Apply
  pwsh -NoProfile -File scripts\harden-install-acl.ps1 -Apply -AdminOnly
#>
param(
    [string]$InstallDir = $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\Hushkey' } else { Join-Path $HOME 'AppData\Local\Programs\Hushkey' }),
    [switch]$Apply,
    [switch]$AdminOnly
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $InstallDir)) { throw "$InstallDir does not exist." }

$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ownerRight = if ($AdminOnly) { '(OI)(CI)RX' } else { '(OI)(CI)M' }

Write-Host "Current permissions on ${InstallDir}:"
& $icacls $InstallDir | Select-Object -SkipLast 2 | ForEach-Object { "  $_" }

# Well-known SIDs, so the script does not depend on the display language of account names.
$grants = @(
    '*S-1-5-18:(OI)(CI)F',       # SYSTEM
    '*S-1-5-32-544:(OI)(CI)F',   # Administrators
    "*${me}:$ownerRight",        # the account running this script
    '*S-1-5-32-545:(OI)(CI)RX'   # Users
)

Write-Host ''
Write-Host 'Would set (inheritance removed, applied to everything inside):'
$grants | ForEach-Object { "  $_" }

if (-not $Apply) {
    Write-Host ''
    Write-Host 'Nothing changed. Run again with -Apply to make the change.'
    exit 0
}

# The directory itself: no inheritance from above, and exactly the grants listed.
& $icacls $InstallDir /inheritance:r /grant:r @grants /C /Q
if ($LASTEXITCODE -ne 0) { throw "icacls failed ($LASTEXITCODE). If access was denied, run this from an elevated terminal." }
foreach ($sid in @('*S-1-5-11', '*S-1-1-0')) {   # Authenticated Users, Everyone
    & $icacls $InstallDir /remove:g $sid /C /Q | Out-Null
}
# Everything inside: drop whatever each file carries and inherit from the directory. (Granting
# container flags to files directly leaves them with no usable entry at all.)
& $icacls (Join-Path $InstallDir '*') /reset /T /L /C /Q
if ($LASTEXITCODE -ne 0) { throw "icacls /reset failed ($LASTEXITCODE)." }
# Prove the result is usable before reporting success.
$probe = Join-Path $InstallDir 'package.json'
if (Test-Path -LiteralPath $probe) { [void][System.IO.File]::ReadAllBytes($probe) }

Write-Host ''
Write-Host "Permissions on $InstallDir now:"
& $icacls $InstallDir | Select-Object -SkipLast 2 | ForEach-Object { "  $_" }
Write-Host ''
Write-Host 'Done. `hushkey doctor` should no longer list this directory under "Worth fixing".'
