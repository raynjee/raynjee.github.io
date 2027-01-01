@echo off
setlocal
set "RAYNETS_SELF=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$code = [System.IO.File]::ReadAllText($env:RAYNETS_SELF); $marker = '#__RAYNETS_PS__'; $index = $code.IndexOf($marker); if ($index -lt 0) { Write-Host 'Setup file is damaged. Download it again.'; exit 1 }; & ([scriptblock]::Create($code.Substring($index)))"
set "RAYNETS_EXIT=%ERRORLEVEL%"
echo.
pause
exit /b %RAYNETS_EXIT%
#__RAYNETS_PS__
$ErrorActionPreference = "Stop"
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

$RepoZip = "https://github.com/sums001/Deepseek-API/archive/refs/heads/main.zip"
$RepoApi = "https://api.github.com/repos/sums001/Deepseek-API/commits/main"
$DataDir = Join-Path $env:LOCALAPPDATA "RaynETS"
$AppDir = Join-Path $DataDir "Deepseek-API"
$VenvDir = Join-Path $AppDir ".venv"
$Launcher = Join-Path $AppDir "raynets_launcher.py"

function Say([string]$Message) {
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Test-Python([string]$Exe) {
    if (-not $Exe) { return $false }
    if (-not (Test-Path -LiteralPath $Exe)) { return $false }
    try {
        & $Exe -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" *> $null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Find-Python {
    $candidates = New-Object System.Collections.Generic.List[string]
    $py = Get-Command py -ErrorAction SilentlyContinue
    if ($py) {
        try {
            $exe = (& py -3 -c "import sys; print(sys.executable)" 2>$null | Select-Object -First 1)
            if ($exe) { $candidates.Add($exe.Trim()) }
        } catch { }
    }
    foreach ($name in @("python", "python3")) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) { $candidates.Add($cmd.Source) }
    }
    $local = Join-Path $env:LOCALAPPDATA "Programs\Python"
    if (Test-Path -LiteralPath $local) {
        Get-ChildItem -LiteralPath $local -Directory -Filter "Python3*" -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            ForEach-Object {
                $exe = Join-Path $_.FullName "python.exe"
                if (Test-Path -LiteralPath $exe) { $candidates.Add($exe) }
            }
    }
    foreach ($exe in $candidates) {
        if (Test-Python $exe) { return $exe }
    }
    return $null
}

try {
    Say "Stopping any running RaynETS helper"
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*raynets_launcher.py*" -and ($_.Name -ieq "python.exe" -or $_.Name -ieq "pythonw.exe") } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 400

    Say "Checking Python 3.9 or newer"
    $Python = Find-Python
    if (-not $Python) {
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            Say "Python is missing. Installing Python 3.12 with winget (this can take a minute)"
            & winget install --id Python.Python.3.12 -e --accept-package-agreements --accept-source-agreements --silent
            $Python = Find-Python
        }
    }
    if (-not $Python) {
        throw "Python 3.9 or newer is required. Install it from https://www.python.org/downloads/ (tick 'Add python.exe to PATH') and run this file again."
    }

    Say "Downloading the latest DeepSeek helper"
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("raynets-deepseek-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    $zip = Join-Path $tmp "src.zip"
    try {
        Invoke-WebRequest -Uri $RepoZip -OutFile $zip -UseBasicParsing
        Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
    } catch {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        throw "Could not download or unpack Deepseek-API from GitHub. Check your internet connection and run this file again."
    }
    $extracted = Get-ChildItem -LiteralPath $tmp -Directory -Filter "Deepseek-API-*" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $extracted) {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        throw "The Deepseek-API download was not in the expected format."
    }
    New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
    # Keep the saved sign-in, Python environment, and local settings; replace code.
    $keep = @(".venv", "session", ".env")
    Get-ChildItem -LiteralPath $AppDir -Force -ErrorAction SilentlyContinue |
        Where-Object { $keep -notcontains $_.Name } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
    Get-ChildItem -LiteralPath $extracted.FullName -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $AppDir $_.Name) -Recurse -Force
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath (Join-Path $AppDir "app.py"))) {
        throw "The Deepseek-API download did not contain app.py."
    }
    try {
        $Version = (Invoke-RestMethod -Uri $RepoApi -Headers @{ "User-Agent" = "RaynETS-Setup" } -TimeoutSec 20).sha
        if ($Version) {
            [System.IO.File]::WriteAllText((Join-Path $AppDir ".raynets-version"), "$Version`n", (New-Object System.Text.UTF8Encoding($false)))
        }
    } catch { }

    Say "Creating a private Python environment"
    $VenvPython = Join-Path $VenvDir "Scripts\python.exe"
    if (-not (Test-Path -LiteralPath $VenvPython)) {
        & $Python -m venv $VenvDir
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $VenvPython)) {
            throw "Could not create the Python virtual environment. Run this file again as your normal user (not as administrator)."
        }
    }

    Say "Installing DeepSeek helper packages (first run takes a minute)"
    Push-Location -LiteralPath $AppDir
    try {
        & $VenvPython -m pip install --disable-pip-version-check --quiet -r (Join-Path $AppDir "requirements.txt")
        if ($LASTEXITCODE -ne 0) {
            throw "Could not install the Python packages. Check your internet connection and run this file again."
        }
        Say "Installing Chromium for DeepSeek sign-in (first run is a larger download)"
        & $VenvPython -m playwright install chromium
        if ($LASTEXITCODE -ne 0) {
            throw "Could not install Chromium. Run this file again when you are online."
        }
    } finally {
        Pop-Location
    }

    Say "Writing the RaynETS launcher"
    $LauncherCode = @'
"""RaynETS launcher for the local DeepSeek helper.

Starts the Deepseek-API server on http://127.0.0.1:8000, adds CORS headers
for the RaynETS web app, and reports status at /raynets/status.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)
HOST = "127.0.0.1"
PORT = 8000

ALLOWED_ORIGINS = [
    "https://wnepubtranslator-ykjdxn.freebuff.site",
    "https://wnepubtranslator-ykjdxn-preview.freebuff.site",
    "https://raynjee.github.io",
]
ALLOWED_ORIGIN_RE = (
    r"^(http://(localhost|127\.0\.0\.1)(:\d+)?"
    r"|https://pv-[a-z0-9-]+\.freebuff\.site"
    r"|https://[a-z0-9-]+\.agent37\.app)$"
)


class StatusMiddleware:
    """Serve GET /raynets/status for the RaynETS Settings page."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http" and scope.get("method") == "GET":
            if scope.get("path") == "/raynets/status":
                version_file = ROOT / ".raynets-version"
                version = (
                    version_file.read_text(encoding="utf-8").strip()
                    if version_file.is_file()
                    else ""
                )
                session_file = ROOT / "session" / "session.json"
                signed_in = session_file.is_file()
                session_fresh = False
                if signed_in:
                    try:
                        session_data = json.loads(
                            session_file.read_text(encoding="utf-8")
                        )
                        captured_at = float(session_data.get("captured_at", 0))
                        session_fresh = (time.time() - captured_at) < 6 * 60 * 60
                    except Exception:
                        session_fresh = False
                body = json.dumps(
                    {
                        "app": "raynets-deepseek-helper",
                        "version": version,
                        "signed_in": signed_in,
                        "session_fresh": session_fresh,
                    }
                ).encode("utf-8")
                await send(
                    {
                        "type": "http.response.start",
                        "status": 200,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"cache-control", b"no-store"),
                        ],
                    }
                )
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


def port_in_use(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.6):
            return True
    except OSError:
        return False


def ensure_log_streams() -> None:
    """Give pythonw (no console window) a log file for prints and server logs."""
    if sys.stdout is not None and sys.stderr is not None:
        return
    log_path = ROOT / "raynets-helper.log"
    try:
        if log_path.is_file() and log_path.stat().st_size > 1_000_000:
            log_path.unlink()
        stream = open(log_path, "a", encoding="utf-8", buffering=1)
    except OSError:
        return
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream


def main() -> int:
    ensure_log_streams()
    if port_in_use(HOST, PORT):
        print(
            f"Port {PORT} is already in use. If the RaynETS DeepSeek helper is already "
            "running, stop it first. Otherwise close the other program and start the "
            "helper again."
        )
        return 1
    try:
        import uvicorn
        from starlette.middleware.cors import CORSMiddleware
        from server.api import app
    except Exception as error:
        print(f"Could not load the DeepSeek helper: {error}")
        print("Run the RaynETS DeepSeek setup file again to repair the installation.")
        return 1

    wrapped = CORSMiddleware(
        StatusMiddleware(app),
        allow_origins=ALLOWED_ORIGINS,
        allow_origin_regex=ALLOWED_ORIGIN_RE,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
        expose_headers=["Retry-After"],
        allow_private_network=True,
        max_age=600,
    )

    print()
    print("RaynETS DeepSeek helper")
    print(f"Local API: http://{HOST}:{PORT}/v1")
    print("Keep the helper running while you translate in RaynETS.")
    print("If a browser window opens, sign in to chat.deepseek.com to refresh the session.")
    print("It starts again when you sign in to your computer.")
    print()
    try:
        uvicorn.run(wrapped, host=HOST, port=PORT, log_level="info")
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
'@
    [System.IO.File]::WriteAllText($Launcher, $LauncherCode, (New-Object System.Text.UTF8Encoding($false)))

    Say "Creating a helper starter and turning on start at sign-in"
    $VenvPythonw = Join-Path $VenvDir "Scripts\pythonw.exe"
    if (-not (Test-Path -LiteralPath $VenvPythonw)) { $VenvPythonw = $VenvPython }
    $HelperBat = Join-Path $DataDir "DeepSeek Helper.bat"
    $HelperLines = @(
        "@echo off",
        "setlocal",
        ('cd /d "' + $AppDir + '"'),
        'set "PYTHONUTF8=1"',
        ('start "" "' + $VenvPythonw + '" "' + $Launcher + '"')
    )
    [System.IO.File]::WriteAllText($HelperBat, ($HelperLines -join "`r`n") + "`r`n", [System.Text.Encoding]::ASCII)
    $Programs = [Environment]::GetFolderPath("Programs")
    if ($Programs) {
        Copy-Item -LiteralPath $HelperBat -Destination (Join-Path $Programs "RaynETS DeepSeek Helper.bat") -Force -ErrorAction SilentlyContinue
    }
    $Startup = [Environment]::GetFolderPath("Startup")
    if ($Startup) {
        $StartupLines = @(
            "@echo off",
            'set "PYTHONUTF8=1"',
            ('start "" "' + $VenvPythonw + '" "' + $Launcher + '"')
        )
        [System.IO.File]::WriteAllText((Join-Path $Startup "RaynETS DeepSeek Helper.bat"), ($StartupLines -join "`r`n") + "`r`n", [System.Text.Encoding]::ASCII)
    }

    $env:PYTHONUTF8 = "1"
    $SessionFile = Join-Path $AppDir "session\session.json"
    Push-Location -LiteralPath $AppDir
    try {
        if (-not (Test-Path -LiteralPath $SessionFile)) {
            Say "Opening DeepSeek sign-in. Sign in at chat.deepseek.com and pass the human check in the browser window."
            & $VenvPython -m deepseek.auth
            if ($LASTEXITCODE -ne 0) {
                Write-Host "Sign-in was not finished. The helper opens the sign-in window again on the first request." -ForegroundColor Yellow
            }
        } else {
            Say "Found a saved DeepSeek sign-in."
        }
    } finally {
        Pop-Location
    }
    Say "Starting the DeepSeek helper in the background"
    Start-Process -FilePath $VenvPythonw -ArgumentList ('"' + $Launcher + '"') -WorkingDirectory $AppDir -WindowStyle Hidden
    Write-Host "The helper runs in the background. It starts again when you sign in to your computer."
    Write-Host "You can close this window."
} catch {
    Write-Host ""
    Write-Host ("[ERROR] " + $_.Exception.Message) -ForegroundColor Red
    exit 1
}
