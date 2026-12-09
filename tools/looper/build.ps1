# Build tools/looper/dist/Projection5000-Looper-Setup.exe: the app packaged with Electron 45.6.1
# (@electron/packager), smoke-tested, then the per-user installer (installer.iss, Inno Setup 6).
# Usage (from any directory):  powershell -ExecutionPolicy Bypass -File tools\looper\build.ps1
# The Electron zip (electron-v45.6.1-win32-x64.zip) is taken from C:\looper-electron\zips, or from the folder
# $env:LOOPER_ELECTRON_ZIPS names; when that folder is not there the packager downloads the zip itself.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$electron = '45.6.1'
$name = 'Projection5000 Looper'

# First of all: without Inno Setup there is nothing to release (winget install JRSoftware.InnoSetup).
$iscc = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw "Inno Setup 6 not found (winget install JRSoftware.InnoSetup)" }

# npm.cmd by name: PowerShell would run npm.ps1, and that swallows the "--" before the packager's options.
if (-not (Test-Path node_modules)) {
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
}
& npm.cmd test
if ($LASTEXITCODE -ne 0) { throw "the unit tests failed" }

# The panel's fonts are the console's: copied in for the build, never committed twice. Their licence (SIL OFL
# 1.1) lets them ship only with its text and their copyright notice, which the two OFL files hold.
New-Item -ItemType Directory -Force fonts | Out-Null
foreach ($file in 'Silkscreen-Regular.woff2', 'Silkscreen-Bold.woff2', 'SpaceGrotesk-Variable.woff2', 'OFL-Silkscreen.txt', 'OFL-SpaceGrotesk.txt') {
    Copy-Item "..\..\cloud\public\fonts\$file" fonts
}

$options = @('--platform=win32', '--arch=x64', "--electron-version=$electron", '--icon=icon.ico')
$zips = if ($env:LOOPER_ELECTRON_ZIPS) { $env:LOOPER_ELECTRON_ZIPS } else { 'C:\looper-electron\zips' }
if (Test-Path $zips) { $options += "--electron-zip-dir=$zips" }
& npm.cmd run pack -- @options
if ($LASTEXITCODE -ne 0) { throw "packaging failed" }
$exe = Join-Path $PSScriptRoot "dist\$name-win32-x64\$name.exe"
if (-not (Test-Path $exe)) { throw "packaging produced no exe" }

# Smoke test before anything is released: the packaged app plays its bundled clip twice and exits 0.
$p = Start-Process -FilePath $exe -ArgumentList '--smoke' -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "exe --smoke exited $($p.ExitCode)" }
Write-Host "OK: $exe --smoke exited 0"

$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
& $iscc /Q "/DAppVersion=$version" installer.iss
if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed" }
$setup = Join-Path $PSScriptRoot 'dist\Projection5000-Looper-Setup.exe'
Write-Host "OK: $setup ($([math]::Round((Get-Item $setup).Length / 1MB, 1)) MB), sha256 $((Get-FileHash $setup -Algorithm SHA256).Hash.ToLower())"
