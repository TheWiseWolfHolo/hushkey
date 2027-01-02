param(
    [string]$InstallDir = '',
    [switch]$RebuildNative,
    [switch]$CleanRustTarget,
    # Installs without running the test suite first. For emergencies only.
    [switch]$SkipTests,
    [switch]$SkipBrowserTests,
    [switch]$NoShortcut,
    [switch]$DesktopShortcut,
    [switch]$EnableAutostart
)

$ErrorActionPreference = 'Stop'

function Get-Sha256Hex([string]$FilePath) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $stream = [System.IO.File]::OpenRead($FilePath)
        try {
            return ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
        } finally {
            $stream.Dispose()
        }
    } finally {
        $sha.Dispose()
    }
}

function Get-ProdDepsHash([string]$LockFilePath) {
    try {
        $raw = Get-Content -LiteralPath $LockFilePath -Raw -Encoding UTF8
        $lock = $null
        if ($PSVersionTable.PSEdition -eq 'Core') {
            $lock = $raw | ConvertFrom-Json -AsHashtable
        } else {
            Add-Type -AssemblyName System.Web.Extensions
            $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
            $ser.MaxJsonLength = [int]::MaxValue
            $lock = $ser.DeserializeObject($raw)
        }
        if ($null -eq $lock -or (-not $lock.ContainsKey('packages')) -or $null -eq $lock['packages']) {
            return Get-Sha256Hex $LockFilePath
        }
        $pkgs = $lock['packages']
        $entries = New-Object 'System.Collections.Generic.List[string]'
        foreach ($key in $pkgs.Keys) {
            if ([string]$key -eq '') { continue }
            $pkgEntry = $pkgs[$key]
            if ($null -eq $pkgEntry) { continue }
            if ($pkgEntry.ContainsKey('dev') -and [bool]$pkgEntry['dev']) { continue }
            $ver = if ($pkgEntry.ContainsKey('version') -and $null -ne $pkgEntry['version']) { [string]$pkgEntry['version'] } else { '' }
            $res = if ($pkgEntry.ContainsKey('resolved') -and $null -ne $pkgEntry['resolved']) { [string]$pkgEntry['resolved'] } else { '' }
            $int = if ($pkgEntry.ContainsKey('integrity') -and $null -ne $pkgEntry['integrity']) { [string]$pkgEntry['integrity'] } else { '' }
            $entries.Add("$key`t$ver`t$res`t$int")
        }
        if ($entries.Count -eq 0) {
            return Get-Sha256Hex $LockFilePath
        }
        $arr = $entries.ToArray()
        [System.Array]::Sort($arr, [System.StringComparer]::Ordinal)
        $canonical = [string]::Join("`n", $arr)
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($canonical)
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            return ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
        } finally {
            $sha.Dispose()
        }
    } catch {
        return Get-Sha256Hex $LockFilePath
    }
}

function Remove-DirectoryBestEffort([string]$Path, [int]$Retries = 2) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    for ($attempt = 0; $attempt -le $Retries; $attempt++) {
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
            return
        } catch {
            if ($attempt -lt $Retries) {
                Start-Sleep -Milliseconds 150
            } else {
                Write-Warning "[hushkey] Could not remove stale directory $Path (still in use); will retry on next install: $_"
            }
        }
    }
}

function Remove-PathSafe([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        # Delete only the directory junction/symlink itself; never Remove-Item -Recurse on a reparse point in PS 5.1.
        [System.IO.Directory]::Delete($Path)
    } elseif ($item.PSIsContainer) {
        Remove-Item -LiteralPath $Path -Force -Recurse
    } else {
        Remove-Item -LiteralPath $Path -Force
    }
}

function Install-ExecutableSafe([string]$SourcePath, [string]$DestPath) {
    if ([System.IO.Path]::GetFullPath($SourcePath) -ieq [System.IO.Path]::GetFullPath($DestPath)) {
        return
    }
    $destDir = Split-Path -Parent $DestPath
    $destLeaf = Split-Path -Leaf $DestPath
    if ($destDir -and (Test-Path -LiteralPath $destDir)) {
        Get-ChildItem -LiteralPath $destDir -Filter "$destLeaf.old*" -File -ErrorAction SilentlyContinue | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
        }
    }
    $newPath = "$DestPath.new"
    $oldPath = "$DestPath.old"
    if (Test-Path -LiteralPath $newPath) {
        Remove-Item -LiteralPath $newPath -Force
    }
    Copy-Item -LiteralPath $SourcePath -Destination $newPath -Force
    $movedOld = $false
    $actualOldPath = $oldPath
    if (Test-Path -LiteralPath $DestPath) {
        if (Test-Path -LiteralPath $actualOldPath) {
            $actualOldPath = "$DestPath.old.$([DateTime]::UtcNow.Ticks)"
        }
        Rename-Item -LiteralPath $DestPath -NewName (Split-Path -Leaf $actualOldPath) -Force
        $movedOld = $true
    }
    try {
        Rename-Item -LiteralPath $newPath -NewName $destLeaf -Force
    } catch {
        if ($movedOld -and (Test-Path -LiteralPath $actualOldPath) -and (-not (Test-Path -LiteralPath $DestPath))) {
            try {
                Rename-Item -LiteralPath $actualOldPath -NewName $destLeaf -Force
            } catch {
                Write-Warning "[hushkey] Failed to roll back $actualOldPath -> $DestPath : $_"
            }
        }
        throw
    }
    if ($movedOld -and (Test-Path -LiteralPath $actualOldPath)) {
        try {
            Remove-Item -LiteralPath $actualOldPath -Force -ErrorAction Stop
        } catch {
            Write-Host "[hushkey] Note: previous binary $actualOldPath is still in use and will be cleaned up on the next install."
        }
    }
}

function New-HushkeyShortcut([string]$ShortcutPath, [string]$TargetPath, [string]$WorkingDir, [string]$IconLocation = '') {
    $parent = Split-Path -Parent $ShortcutPath
    if ($parent -and (-not (Test-Path -LiteralPath $parent))) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $resolvedIcon = if ($IconLocation) { $IconLocation } else { "$TargetPath,0" }
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($ShortcutPath)
        $shortcut.TargetPath = $TargetPath
        $shortcut.Arguments = '--launch-ui'
        $shortcut.WorkingDirectory = $WorkingDir
        $shortcut.IconLocation = $resolvedIcon
        $shortcut.Description = 'Hushkey Secret Manager'
        $shortcut.Save()
    } finally {
        [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
    }
}

function Invoke-ShellIconCacheRefresh([string[]]$UpdatedPaths, [string[]]$UpdatedDirs = @()) {
    try {
        if (-not ('HushkeyShellNotify' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HushkeyShellNotify {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern void SHChangeNotify(uint wEventId, uint uFlags, string dwItem1, IntPtr dwItem2);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
}
'@
        }
        foreach ($itemPath in $UpdatedPaths) {
            if ($itemPath -and (Test-Path -LiteralPath $itemPath)) {
                [HushkeyShellNotify]::SHChangeNotify(0x00002000, 0x0005, $itemPath, [IntPtr]::Zero)
            }
        }
        foreach ($dirPath in $UpdatedDirs) {
            if ($dirPath -and (Test-Path -LiteralPath $dirPath)) {
                [HushkeyShellNotify]::SHChangeNotify(0x00001000, 0x0005, $dirPath, [IntPtr]::Zero)
            }
        }
        [HushkeyShellNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
    } catch {
        Write-Warning "[hushkey] Could not notify Windows Shell icon cache via SHChangeNotify: $_"
    }
    try {
        $ie4uinit = Join-Path $env:SystemRoot 'System32\ie4uinit.exe'
        if (Test-Path -LiteralPath $ie4uinit) {
            & $ie4uinit -show 2>$null | Out-Null
            $global:LASTEXITCODE = 0
        }
    } catch {
        # Best-effort only; never fatal and never restarts explorer.exe.
    }
}

function Resolve-DefaultInstallDir([string]$RepoRootPath) {
    $hardenedDefault = 'D:\Program Files\Hushkey'
    $normalizedRepo = [System.IO.Path]::GetFullPath($RepoRootPath).TrimEnd('\')
    try {
        $npmPrefixRaw = (& npm prefix -g 2>$null | Out-String).Trim()
        $global:LASTEXITCODE = 0
        if ($npmPrefixRaw) {
            $globalLink = Join-Path $npmPrefixRaw 'node_modules\hushkey'
            if (Test-Path -LiteralPath $globalLink) {
                $linkItem = Get-Item -LiteralPath $globalLink -Force
                $rawTarget = ($linkItem.Target | Select-Object -First 1)
                if ($rawTarget) {
                    $resolvedTarget = if ([System.IO.Path]::IsPathRooted($rawTarget)) {
                        $rawTarget
                    } else {
                        Join-Path (Split-Path -Parent $globalLink) $rawTarget
                    }
                    $fullTarget = [System.IO.Path]::GetFullPath($resolvedTarget)
                    if (
                        (Test-Path -LiteralPath $fullTarget -PathType Container) -and
                        ($fullTarget.TrimEnd('\') -ine $normalizedRepo) -and
                        (
                            (Test-Path -LiteralPath (Join-Path $fullTarget 'installation.json')) -or
                            (Test-Path -LiteralPath (Join-Path $fullTarget 'package.json'))
                        )
                    ) {
                        return $fullTarget
                    }
                }
            }
        }
    } catch {
        $global:LASTEXITCODE = 0
    }
    if (Test-Path -LiteralPath (Join-Path $hardenedDefault 'installation.json')) {
        return $hardenedDefault
    }
    return $hardenedDefault
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $PSBoundParameters.ContainsKey('InstallDir') -or [string]::IsNullOrWhiteSpace($InstallDir)) {
    $InstallDir = Resolve-DefaultInstallDir -RepoRootPath $RepoRoot
} else {
    $InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
}
$NativeExeSrc = Join-Path $RepoRoot 'native\target\release\hushkey-window.exe'
$LocalBinExe = Join-Path $RepoRoot 'bin\hushkey-window.exe'
$InstalledBinDir = Join-Path $InstallDir 'bin'
$InstalledBinExe = Join-Path $InstalledBinDir 'hushkey-window.exe'

Push-Location -LiteralPath $RepoRoot
try {
    Write-Host "[hushkey] Building TypeScript in $RepoRoot ..."
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed ($LASTEXITCODE)" }

    $existingNativeExe = if (Test-Path -LiteralPath $NativeExeSrc) {
        $NativeExeSrc
    } elseif (Test-Path -LiteralPath $LocalBinExe) {
        $LocalBinExe
    } elseif (Test-Path -LiteralPath $InstalledBinExe) {
        $InstalledBinExe
    } else {
        $null
    }

    $sourcePkg = Get-Content -LiteralPath (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json
    $nativeSourcesStale = $false
    if ($existingNativeExe) {
        $binMtimeUtc = (Get-Item -LiteralPath $existingNativeExe).LastWriteTimeUtc
        $nativeInputs = @()
        foreach ($relPath in @('native\Cargo.toml', 'native\Cargo.lock', 'native\build.rs', 'assets\hushkey.ico', 'native\src\icon_64.rgba')) {
            $candidate = Join-Path $RepoRoot $relPath
            if (Test-Path -LiteralPath $candidate) { $nativeInputs += Get-Item -LiteralPath $candidate }
        }
        $nativeSrcDir = Join-Path $RepoRoot 'native\src'
        if (Test-Path -LiteralPath $nativeSrcDir) {
            $nativeInputs += Get-ChildItem -LiteralPath $nativeSrcDir -Filter '*.rs' -Recurse -File
        }
        $latestSource = $nativeInputs | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
        if ($latestSource -and ($latestSource.LastWriteTimeUtc -gt $binMtimeUtc)) {
            $nativeSourcesStale = $true
            Write-Host "[hushkey] Detected newer native source ($($latestSource.Name)); triggering native rebuild..."
        } else {
            $existingVer = try { (& $existingNativeExe --version | Out-String).Trim() } catch { '' }
            if ($LASTEXITCODE -ne 0 -or $existingVer -ne $sourcePkg.version) {
                $nativeSourcesStale = $true
                Write-Host "[hushkey] Existing native binary version ('$existingVer') != package.json ('$($sourcePkg.version)'); triggering native rebuild..."
            }
        }
    }

    if ($RebuildNative -or (-not $existingNativeExe) -or $nativeSourcesStale) {
        Write-Host "[hushkey] Building native window helper..."
        & npm run build:native
        if ($LASTEXITCODE -ne 0) { throw "npm run build:native failed ($LASTEXITCODE)" }
    }

    $ChosenNativeExe = if (Test-Path -LiteralPath $NativeExeSrc) {
        $NativeExeSrc
    } elseif (Test-Path -LiteralPath $LocalBinExe) {
        $LocalBinExe
    } elseif (Test-Path -LiteralPath $InstalledBinExe) {
        $InstalledBinExe
    } else {
        throw "Could not locate hushkey-window.exe. Run with -RebuildNative."
    }

    # Nothing is copied into the install directory until the suite passes on what is about to be installed.
    # The tests use their own throwaway vaults and answer their own confirmations, so no window opens.
    if ($SkipTests) {
        Write-Host "[hushkey] -SkipTests: installing without running the tests."
    } else {
        Write-Host "[hushkey] Running the test suite..."
        $hadRequireBrowser = Test-Path Env:HUSHKEY_REQUIRE_BROWSER
        $prevRequireBrowser = $env:HUSHKEY_REQUIRE_BROWSER
        try {
            if ($SkipBrowserTests) {
                Remove-Item Env:HUSHKEY_REQUIRE_BROWSER -ErrorAction SilentlyContinue
            } else {
                $env:HUSHKEY_REQUIRE_BROWSER = '1'
            }
            & node --test
            if ($LASTEXITCODE -ne 0) { throw "Tests failed ($LASTEXITCODE); nothing was installed." }
        } finally {
            if ($hadRequireBrowser) {
                $env:HUSHKEY_REQUIRE_BROWSER = $prevRequireBrowser
            } else {
                Remove-Item Env:HUSHKEY_REQUIRE_BROWSER -ErrorAction SilentlyContinue
            }
        }
    }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    New-Item -ItemType Directory -Path $InstalledBinDir -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $RepoRoot 'bin') -Force | Out-Null

    # Stop any running Hushkey tray host cleanly before replacing the native binary.
    $wasTrayRunning = $false
    $stoppedRunningTray = $false
    $trayProbeMutex = $null
    try {
        if ([System.Threading.Mutex]::TryOpenExisting('Local\HushkeyTrayHost', [ref]$trayProbeMutex)) {
            $wasTrayRunning = $true
        }
    } catch {
        $wasTrayRunning = $false
    } finally {
        if ($null -ne $trayProbeMutex) {
            $trayProbeMutex.Dispose()
            $trayProbeMutex = $null
        }
    }
    $stopTrayHelper = if (Test-Path -LiteralPath $InstalledBinExe) { $InstalledBinExe } else { $ChosenNativeExe }
    if ($stopTrayHelper -and (Test-Path -LiteralPath $stopTrayHelper)) {
        try {
            $null = '' | & $stopTrayHelper --stop-tray 2>$null
            if ($wasTrayRunning) {
                $afterProbe = $null
                try {
                    if (-not [System.Threading.Mutex]::TryOpenExisting('Local\HushkeyTrayHost', [ref]$afterProbe)) {
                        $stoppedRunningTray = $true
                    }
                } finally {
                    if ($null -ne $afterProbe) { $afterProbe.Dispose() }
                }
            }
        } catch {
            # Older binary versions may not recognize --stop-tray; ignore cleanly.
        }
        $global:LASTEXITCODE = 0
    }
    if ($stoppedRunningTray) {
        Write-Host "[hushkey] Note: stopped running Hushkey tray host before replacing binary (not auto-restarted from installer)."
    }

    # Keep a lightweight local copy for dev/test and already-open MCP sessions before cleaning native/target
    Install-ExecutableSafe -SourcePath $ChosenNativeExe -DestPath $LocalBinExe
    Install-ExecutableSafe -SourcePath $ChosenNativeExe -DestPath $InstalledBinExe

    # Two-phase unified swap for dist, assets, and skills: stage all `.new` trees first, then swap together
    # so any failure rolls back every directory to a consistent version.
    $stagedDirs = @()
    foreach ($dirName in @('dist', 'assets', 'skills')) {
        $srcDir = Join-Path $RepoRoot $dirName
        if (-not (Test-Path -LiteralPath $srcDir)) { continue }
        $dstDir = Join-Path $InstallDir $dirName
        $newDir = "$dstDir.new"
        $oldDir = "$dstDir.old"
        Get-ChildItem -LiteralPath $InstallDir -Filter "$dirName.old*" -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            Remove-DirectoryBestEffort -Path $_.FullName -Retries 1
        }
        if (Test-Path -LiteralPath $newDir) {
            Remove-Item -LiteralPath $newDir -Recurse -Force
        }
        if (Test-Path -LiteralPath $oldDir) {
            $oldDir = "$dstDir.old.$([DateTime]::UtcNow.Ticks)"
        }
        Copy-Item -LiteralPath $srcDir -Destination $newDir -Recurse -Force
        $stagedDirs += @{
            DirName  = $dirName
            DstDir   = $dstDir
            NewDir   = $newDir
            OldDir   = $oldDir
            MovedOld = $false
            MovedNew = $false
        }
    }
    try {
        foreach ($entry in $stagedDirs) {
            if (Test-Path -LiteralPath $entry.DstDir) {
                Rename-Item -LiteralPath $entry.DstDir -NewName (Split-Path -Leaf $entry.OldDir)
                $entry.MovedOld = $true
            }
            Rename-Item -LiteralPath $entry.NewDir -NewName $entry.DirName
            $entry.MovedNew = $true
        }
    } catch {
        for ($idx = $stagedDirs.Count - 1; $idx -ge 0; $idx--) {
            $entry = $stagedDirs[$idx]
            if ($entry.MovedNew -and (Test-Path -LiteralPath $entry.DstDir)) {
                try {
                    Rename-Item -LiteralPath $entry.DstDir -NewName (Split-Path -Leaf $entry.NewDir)
                } catch {
                    Write-Warning "[hushkey] Failed to move back $($entry.DstDir) -> $($entry.NewDir) : $_"
                }
            }
            if ($entry.MovedOld -and (Test-Path -LiteralPath $entry.OldDir) -and (-not (Test-Path -LiteralPath $entry.DstDir))) {
                try {
                    Rename-Item -LiteralPath $entry.OldDir -NewName $entry.DirName
                } catch {
                    Write-Warning "[hushkey] Failed to roll back $($entry.OldDir) -> $($entry.DstDir) : $_"
                }
            }
            Remove-DirectoryBestEffort -Path $entry.NewDir -Retries 1
        }
        throw
    }
    foreach ($entry in $stagedDirs) {
        if ($entry.MovedOld) {
            Remove-DirectoryBestEffort -Path $entry.OldDir -Retries 2
        }
    }

    # The commit hook lives in the repository; git only runs the copy under .git/hooks.
    $hookSrc = Join-Path $RepoRoot 'scripts\hooks\pre-commit'
    $hookDir = Join-Path $RepoRoot '.git\hooks'
    if ((Test-Path -LiteralPath $hookSrc) -and (Test-Path -LiteralPath $hookDir)) {
        Copy-Item -LiteralPath $hookSrc -Destination (Join-Path $hookDir 'pre-commit') -Force
    }

    $pkgJsonSrc = Join-Path $RepoRoot 'package.json'
    $pkgJsonDst = Join-Path $InstallDir 'package.json'
    $pkgLockSrc = Join-Path $RepoRoot 'package-lock.json'
    $pkgLockDst = Join-Path $InstallDir 'package-lock.json'
    $newLockHash = Get-ProdDepsHash $pkgLockSrc
    $oldLockHash = if (Test-Path -LiteralPath $pkgLockDst) {
        Get-ProdDepsHash $pkgLockDst
    } else { '' }

    $installedNodeModules = Join-Path $InstallDir 'node_modules'
    $needNpmInstall = ($newLockHash -ne $oldLockHash) -or (-not (Test-Path -LiteralPath $installedNodeModules))
    if ($needNpmInstall) {
        $pkgJsonBak = "$pkgJsonDst.bak"
        $pkgLockBak = "$pkgLockDst.bak"
        $hadPkgJson = Test-Path -LiteralPath $pkgJsonDst
        $hadPkgLock = Test-Path -LiteralPath $pkgLockDst
        if ($hadPkgJson) { Copy-Item -LiteralPath $pkgJsonDst -Destination $pkgJsonBak -Force }
        if ($hadPkgLock) { Copy-Item -LiteralPath $pkgLockDst -Destination $pkgLockBak -Force }

        Copy-Item -LiteralPath $pkgJsonSrc -Destination $pkgJsonDst -Force
        Copy-Item -LiteralPath $pkgLockSrc -Destination $pkgLockDst -Force

        Write-Host "[hushkey] Installing production dependencies into $InstallDir ..."
        Push-Location -LiteralPath $InstallDir
        try {
            & npm install --omit=dev --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) {
                throw "npm install --omit=dev failed ($LASTEXITCODE). Check if a running 'hushkey serve-http' or 'hushkey mcp' process is locking @napi-rs/keyring."
            }
        } catch {
            if ($hadPkgJson -and (Test-Path -LiteralPath $pkgJsonBak)) {
                Copy-Item -LiteralPath $pkgJsonBak -Destination $pkgJsonDst -Force
            } elseif (-not $hadPkgJson) {
                Remove-Item -LiteralPath $pkgJsonDst -Force -ErrorAction SilentlyContinue
            }
            if ($hadPkgLock -and (Test-Path -LiteralPath $pkgLockBak)) {
                Copy-Item -LiteralPath $pkgLockBak -Destination $pkgLockDst -Force
            } elseif (-not $hadPkgLock) {
                Remove-Item -LiteralPath $pkgLockDst -Force -ErrorAction SilentlyContinue
            }
            throw
        } finally {
            Pop-Location
            Remove-Item -LiteralPath $pkgJsonBak -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $pkgLockBak -Force -ErrorAction SilentlyContinue
        }
    } else {
        Copy-Item -LiteralPath $pkgJsonSrc -Destination $pkgJsonDst -Force
        Copy-Item -LiteralPath $pkgLockSrc -Destination $pkgLockDst -Force
    }

    # Re-point global npm CLI link to installed runtime, renaming any existing entry aside so failure can roll back cleanly.
    $npmGlobalPrefix = (& npm prefix -g).Trim()
    $globalLink = Join-Path $npmGlobalPrefix 'node_modules\hushkey'
    $needRelink = $true
    $globalLinkBackup = $null
    if (Test-Path -LiteralPath $globalLink) {
        $item = Get-Item -LiteralPath $globalLink -Force
        $target = ($item.Target | Select-Object -First 1)
        if ($target -and ($target.TrimEnd('\') -ieq $InstallDir.TrimEnd('\'))) {
            $needRelink = $false
        }
    }
    if ($needRelink) {
        if (Test-Path -LiteralPath $globalLink) {
            $globalLinkBackup = "$globalLink.bak.$([DateTime]::UtcNow.Ticks)"
            Rename-Item -LiteralPath $globalLink -NewName (Split-Path -Leaf $globalLinkBackup) -Force
        }
        $shimBackups = @{}
        foreach ($shim in @('hushkey', 'hushkey.cmd', 'hushkey.ps1')) {
            $shimPath = Join-Path $npmGlobalPrefix $shim
            if (Test-Path -LiteralPath $shimPath) {
                $shimBackups[$shimPath] = [System.IO.File]::ReadAllBytes($shimPath)
                Remove-Item -LiteralPath $shimPath -Force
            }
        }
        Write-Host "[hushkey] Linking global hushkey CLI -> $InstallDir ..."
        Push-Location -LiteralPath $InstallDir
        try {
            & npm link --omit=dev
            if ($LASTEXITCODE -ne 0) {
                throw "npm link failed ($LASTEXITCODE). To repair manually, run: cd `"$InstallDir`"; npm link --omit=dev"
            }
        } catch {
            foreach ($entry in $shimBackups.GetEnumerator()) {
                try {
                    [System.IO.File]::WriteAllBytes($entry.Key, $entry.Value)
                } catch {}
            }
            if ($globalLinkBackup -and (Test-Path -LiteralPath $globalLinkBackup)) {
                try {
                    if (Test-Path -LiteralPath $globalLink) {
                        Remove-PathSafe -Path $globalLink
                    }
                    Rename-Item -LiteralPath $globalLinkBackup -NewName 'hushkey' -Force
                } catch {
                    Write-Warning "[hushkey] Failed to restore global link backup $globalLinkBackup : $_"
                }
            }
            throw
        } finally {
            Pop-Location
        }
        if ($globalLinkBackup -and (Test-Path -LiteralPath $globalLinkBackup)) {
            try {
                Remove-PathSafe -Path $globalLinkBackup
            } catch {
                Write-Warning "[hushkey] Could not remove global link backup $globalLinkBackup : $_"
            }
        }
    }

    $startMenuLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Hushkey.lnk'
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    $desktopLink = if ($desktopDir) { Join-Path $desktopDir 'Hushkey.lnk' } else { $null }

    # Use a content-hashed .ico copy for shortcut IconLocation so Windows 11 Explorer's
    # path-keyed iconcache_*.db immediately displays updated artwork without restarting explorer.exe.
    $installedAssetsDir = Join-Path $InstallDir 'assets'
    $installedIco = Join-Path $installedAssetsDir 'hushkey.ico'
    $shortcutIconLocation = "$InstalledBinExe,0"
    if (Test-Path -LiteralPath $installedIco) {
        $icoHash = (Get-Sha256Hex $installedIco).Substring(0, 8)
        $hashedIcoName = "hushkey-$icoHash.ico"
        $hashedIcoPath = Join-Path $installedAssetsDir $hashedIcoName
        Get-ChildItem -LiteralPath $installedAssetsDir -Filter 'hushkey-*.ico' -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne $hashedIcoName } | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
        }
        Copy-Item -LiteralPath $installedIco -Destination $hashedIcoPath -Force
        $shortcutIconLocation = "$hashedIcoPath,0"
    }

    if (-not $NoShortcut) {
        New-HushkeyShortcut -ShortcutPath $startMenuLink -TargetPath $InstalledBinExe -WorkingDir $InstallDir -IconLocation $shortcutIconLocation
        Write-Host "[hushkey] Updated Start Menu shortcut: $startMenuLink (icon: $shortcutIconLocation)"
        if ($desktopLink -and ($DesktopShortcut -or (Test-Path -LiteralPath $desktopLink))) {
            New-HushkeyShortcut -ShortcutPath $desktopLink -TargetPath $InstalledBinExe -WorkingDir $InstallDir -IconLocation $shortcutIconLocation
            Write-Host "[hushkey] Updated Desktop shortcut: $desktopLink (icon: $shortcutIconLocation)"
        }
    }

    $shellRefreshTargets = @($InstalledBinExe)
    $shellRefreshDirs = @()
    if (Test-Path -LiteralPath $startMenuLink) {
        $shellRefreshTargets += $startMenuLink
        $shellRefreshDirs += (Split-Path -Parent $startMenuLink)
    }
    if ($desktopLink -and (Test-Path -LiteralPath $desktopLink)) {
        $shellRefreshTargets += $desktopLink
        $shellRefreshDirs += $desktopDir
    }
    Invoke-ShellIconCacheRefresh -UpdatedPaths $shellRefreshTargets -UpdatedDirs $shellRefreshDirs

    # Configure silent tray autostart at Windows sign-in if requested or already registered for Hushkey.
    # Never cold-launch the tray or GUI from install-local.ps1.
    $runRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $existingRunVal = $null
    if (Test-Path -LiteralPath $runRegPath) {
        try {
            $existingRunVal = (Get-ItemProperty -LiteralPath $runRegPath -Name 'Hushkey' -ErrorAction Stop).Hushkey
        } catch {
            $existingRunVal = $null
        }
    }
    $hasExistingHushkeyAutostart = [bool](
        $existingRunVal -and ($existingRunVal -is [string]) -and ($existingRunVal -match '(?i)hushkey(?:-window)?\.exe')
    )
    if ($EnableAutostart -or $hasExistingHushkeyAutostart) {
        if (-not (Test-Path -LiteralPath $runRegPath)) {
            New-Item -Path $runRegPath -Force | Out-Null
        }
        $autostartCmd = "`"$InstalledBinExe`" --tray"
        Set-ItemProperty -LiteralPath $runRegPath -Name 'Hushkey' -Value $autostartCmd -Type String
        Write-Host "[hushkey] Configured sign-in tray autostart: $autostartCmd"
    }

    $pkg = Get-Content -LiteralPath (Join-Path $InstallDir 'package.json') -Raw | ConvertFrom-Json
    $gitCommit = (& git -C $RepoRoot rev-parse HEAD).Trim()
    $gitStatus = (& git -C $RepoRoot status --porcelain)
    $gitDirty = [bool]($gitStatus -and ($gitStatus | Out-String).Trim().Length -gt 0)

    # Smoke checks
    Write-Host "[hushkey] Verifying standalone native helper..."
    $nativeVersion = (& $InstalledBinExe --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "hushkey-window.exe --version failed ($LASTEXITCODE)" }
    if ($nativeVersion -ne $pkg.version) {
        throw "Native helper version ($nativeVersion) does not match package.json version ($($pkg.version)). Run with -RebuildNative."
    }
    Write-Host "  native version: $nativeVersion"

    $helloOut = (& $InstalledBinExe hello status hushkey-install-probe | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "hushkey-window.exe hello status failed ($LASTEXITCODE)" }
    $helloParsed = $helloOut | ConvertFrom-Json
    if ($helloParsed.status -notin @('ok', 'missing', 'unavailable')) {
        throw "Unexpected hello status response: $helloOut"
    }
    Write-Host "  hello status: $helloOut"

    Write-Host "[hushkey] Verifying installed CLI..."
    $cliEntry = Join-Path $InstallDir 'dist\src\cli.js'
    $cliVersion = (& node $cliEntry --version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "installed cli --version failed ($LASTEXITCODE)" }
    if ($cliVersion -ne $pkg.version) {
        throw "Installed CLI version ($cliVersion) does not match package.json version ($($pkg.version))."
    }
    Write-Host "  cli version: $cliVersion"

    $exeSha256 = Get-Sha256Hex $InstalledBinExe
    $receipt = [ordered]@{
        installed_at = (Get-Date).ToString('o')
        version = $pkg.version
        source_repo = $RepoRoot
        commit = $gitCommit
        git_dirty = $gitDirty
        install_dir = $InstallDir
        cli_entry = $cliEntry
        native_window = $InstalledBinExe
        native_window_version = $nativeVersion
        native_window_sha256 = $exeSha256
        package_lock_sha256 = $newLockHash
    }
    $receiptPath = Join-Path $InstallDir 'installation.json'
    [System.IO.File]::WriteAllText($receiptPath, ($receipt | ConvertTo-Json -Depth 5), [System.Text.UTF8Encoding]::new($false))

    if ($CleanRustTarget) {
        $rustTarget = Join-Path $RepoRoot 'native\target'
        if (Test-Path -LiteralPath $rustTarget) {
            Write-Host "[hushkey] Removing Rust build cache $rustTarget ..."
            Remove-Item -LiteralPath $rustTarget -Recurse -Force
        }
    }

    Write-Host "[hushkey] Running hushkey doctor..."
    & node $cliEntry doctor
    if ($LASTEXITCODE -ne 0) { throw "hushkey doctor reported an unhealthy vault ($LASTEXITCODE)" }

    # Read-only probe for a live shared HTTP MCP instance to warn if it is still running an older version.
    try {
        $req = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:18488/healthz')
        $req.Method = 'GET'
        $req.Timeout = 400
        $req.ReadWriteTimeout = 400
        $req.Proxy = $null
        $resp = $req.GetResponse()
        try {
            $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try {
                $body = $reader.ReadToEnd()
            } finally {
                $reader.Dispose()
            }
            $health = $body | ConvertFrom-Json
            if ($health -and $health.service -eq 'hushkey' -and $health.version -and ($health.version -ne $pkg.version)) {
                Write-Host "[hushkey] Note: local HTTP MCP service on http://127.0.0.1:18488 is still running v$($health.version) (installed v$($pkg.version)). Wait for idle shutdown or restart your local 'hushkey serve-http' service to activate the new version."
            }
        } finally {
            $resp.Close()
        }
    } catch {
        # Offline or unreachable: nothing to notify.
    }

    Write-Host "[hushkey] Installed successfully to $InstallDir (v$($pkg.version), commit $($gitCommit.Substring(0, 7)), dirty=$gitDirty)"
} finally {
    Pop-Location
}
