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
for the RaynETS web app, reports status at /raynets/status, keeps the saved
DeepSeek sign-in fresh in the background, and deletes DeepSeek chats that
RaynETS opened when they are no longer needed.
"""
from __future__ import annotations

import contextvars
import json
import os
import re
import socket
import sys
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)
HOST = "127.0.0.1"
PORT = 8000
# Bumped when the launcher changes so Settings can ask for a setup rerun.
LAUNCHER_REVISION = 8

SESSION_FILE = ROOT / "session" / "session.json"
PROFILE_DIR = Path(os.getenv("DEEPSEEK_PROFILE_DIR", ROOT / "session" / "profile"))
CHAT_URL = "https://chat.deepseek.com/"
USERS_CURRENT_URL = "https://chat.deepseek.com/api/v0/users/current"
LAUNCH_ARGS = ["--disable-blink-features=AutomationControlled"]
# DeepSeek's firewall blocks Playwright's default "HeadlessChrome" user agent,
# so headless sign-in refresh presents a normal desktop Chrome user agent.
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/159.0.0.0 Safari/537.36"
)
# A sign-in with more cookies than this makes the Cookie header too large for
# DeepSeek's edge. Old sessions are captured again with only DeepSeek cookies.
COOKIE_COUNT_LIMIT = 20
COOKIE_HEADER_LIMIT = 3000
# Deepseek-API trusts a saved sign-in for 6 hours. Refresh it from the saved
# browser profile after 5 hours, while the helper runs, so translations rarely
# need a new sign-in.
SESSION_MAX_AGE = 6 * 60 * 60
SESSION_REFRESH_AGE = 5 * 60 * 60
SESSION_CHECK_SECONDS = 10 * 60
SESSION_RETRY_SECONDS = 30 * 60
SESSION_RETRY_MAX_SECONDS = 2 * 60 * 60
SESSION_REFRESH_TIMEOUT = 20.0
# RaynETS reuses one DeepSeek chat for up to 10 chapters and asks the helper
# to delete it when a new chat starts or the translation finishes. Only chats
# created by RaynETS requests are recorded, so the helper never deletes chats
# made in the DeepSeek website by the user.
OWNED_CHATS_FILE = ROOT / "session" / "raynets_chats.json"
OWNED_CHATS_LIMIT = 300

STALE_CHAT_RE = re.compile(
    r"invalid chat session|illegal_chat_session|"
    r"chat session[^\n]{0,40}(not found|invalid|expired|does not exist|deleted)|"
    r"invalid (parent[ _]?)?message[ _]?id|"
    r"parent[ _]?message[ _]?id[^\n]{0,20}(invalid|not found|does not exist)|"
    r"message[^\n]{0,20}(not found|does not exist)|"
    r"invalid conversation|"
    r"conversation[^\n]{0,40}(not found|invalid|expired|does not exist)|"
    r"会话[^\n]{0,20}(不存在|已删除|无效|过期)|无效[^\n]{0,10}会话",
    re.IGNORECASE,
)

READ_TOKEN_JS = """
() => {
  try {
    const raw = window.localStorage.getItem('userToken');
    if (!raw) return null;
    const o = JSON.parse(raw);
    return (o && o.value) ? o.value : null;
  } catch (e) { return null; }
}
"""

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


def read_session():
    """Return the saved sign-in JSON, or None when it is missing or unreadable."""
    try:
        data = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def session_age():
    """Age of the saved sign-in in seconds, or None when there is no saved sign-in."""
    data = read_session()
    if data is None:
        return None
    try:
        return time.time() - float(data.get("captured_at", 0))
    except Exception:
        return None


def save_session(data) -> None:
    """Write the sign-in file in one step so readers never see half a file."""
    SESSION_FILE.parent.mkdir(parents=True, exist_ok=True)
    temp = SESSION_FILE.with_name(f"session.json.{os.getpid()}.tmp")
    temp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(temp, SESSION_FILE)


_owned_lock = threading.Lock()
_raynets_request_id = contextvars.ContextVar("raynets_request_id", default=None)
_raynets_created = {}
_raynets_created_lock = threading.Lock()
_helper_client = None
_helper_client_lock = threading.Lock()
_ds_client_module = None


def read_owned_chats():
    """Return the chat session ids that RaynETS requests created."""
    try:
        data = json.loads(OWNED_CHATS_FILE.read_text(encoding="utf-8"))
    except Exception:
        return []
    if isinstance(data, dict):
        data = data.get("sessions")
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, str) and item][:OWNED_CHATS_LIMIT]


def write_owned_chats(sessions):
    try:
        OWNED_CHATS_FILE.parent.mkdir(parents=True, exist_ok=True)
        temp = OWNED_CHATS_FILE.with_name(f"raynets_chats.json.{os.getpid()}.tmp")
        temp.write_text(
            json.dumps({"sessions": sessions[:OWNED_CHATS_LIMIT]}, indent=2),
            encoding="utf-8",
        )
        os.replace(temp, OWNED_CHATS_FILE)
    except Exception:
        pass


def remember_owned_chat(session_id):
    if not session_id:
        return
    with _owned_lock:
        sessions = read_owned_chats()
        if session_id in sessions:
            return
        sessions.insert(0, session_id)
        write_owned_chats(sessions)


def forget_owned_chat(session_id):
    with _owned_lock:
        sessions = read_owned_chats()
        if session_id in sessions:
            write_owned_chats([item for item in sessions if item != session_id])


def owned_chat(session_id):
    if not session_id:
        return False
    with _owned_lock:
        return session_id in read_owned_chats()


def session_id_from_conversation(conversation_id):
    if not isinstance(conversation_id, str):
        return ""
    return conversation_id.split(":", 1)[0].strip()


def _delete_client():
    """Return a signed-in client for a chat delete."""
    global _helper_client
    if _helper_client is not None:
        return _helper_client
    module = _ds_client_module
    if module is None:
        return None
    with _helper_client_lock:
        if _helper_client is None:
            # Never open a sign-in window for a background chat delete.
            _helper_client = module.DeepSeekClient(allow_interactive=False)
    return _helper_client


def delete_chat_session(client, session_id, timeout=8.0):
    """Ask DeepSeek to delete one chat. Best effort: True when it worked."""
    if client is None or not session_id:
        return False
    try:
        response = client._http.post(
            "/api/v0/chat_session/delete",
            json={"chat_session_id": session_id},
            timeout=timeout,
        )
        if response.status_code >= 400:
            return False
        data = response.json()
        if not isinstance(data, dict) or data.get("code") not in (0, "0", None):
            return False
        inner = data.get("data")
        if isinstance(inner, dict) and inner.get("biz_code") not in (0, "0", None):
            return False
        return True
    except Exception:
        return False


def delete_owned_chat(session_id):
    """Delete one RaynETS-made chat. Never deletes any other chat."""
    if not owned_chat(session_id):
        return False
    try:
        client = _delete_client()
    except Exception:
        client = None
    deleted = delete_chat_session(client, session_id)
    if deleted:
        forget_owned_chat(session_id)
    return deleted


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
                signed_in = SESSION_FILE.is_file()
                age = session_age()
                session_fresh = age is not None and age < SESSION_MAX_AGE
                body = json.dumps(
                    {
                        "app": "raynets-deepseek-helper",
                        "version": version,
                        "launcher": LAUNCHER_REVISION,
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


class RaynETSMiddleware:
    """Delete DeepSeek chats that RaynETS requests created.

    POST /raynets/chat/delete deletes one recorded chat when RaynETS is done
    with it. Requests to /v1/chat/completions with X-RaynETS-Chat: temporary
    are deleted after the answer; X-RaynETS-Chat: keep chats stay open until
    RaynETS deletes them, or until the answer does not return their chat id.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        method = scope.get("method", "")
        if method == "POST" and path == "/raynets/chat/delete":
            await self.handle_delete(receive, send)
            return
        mode = ""
        if method == "POST" and path == "/v1/chat/completions":
            for name, value in scope.get("headers") or []:
                if name.lower() == b"x-raynets-chat":
                    try:
                        mode = value.decode("latin-1").strip().lower()
                    except Exception:
                        mode = ""
                    break
        if mode not in ("keep", "temporary"):
            await self.app(scope, receive, send)
            return

        token = uuid.uuid4().hex
        context_token = _raynets_request_id.set(token)
        response = {"status": 0, "body": bytearray(), "truncated": False}

        async def send_wrapper(message):
            kind = message.get("type")
            if kind == "http.response.start":
                response["status"] = int(message.get("status") or 0)
            elif kind == "http.response.body":
                chunk = message.get("body") or b""
                if chunk and not response["truncated"]:
                    if len(response["body"]) + len(chunk) <= 244 * 1024:
                        response["body"].extend(chunk)
                    else:
                        response["truncated"] = True
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            _raynets_request_id.reset(context_token)
            with _raynets_created_lock:
                created = _raynets_created.pop(token, [])
            if created:
                to_delete = self.sessions_to_delete(mode, response, created)
                if to_delete:
                    await self.delete_sessions(to_delete)

    def sessions_to_delete(self, mode, response, created):
        if mode == "temporary":
            return list(created)
        if response["status"] != 200:
            return list(created)
        if response["truncated"]:
            return []
        text = bytes(response["body"]).decode("utf-8", "replace")
        try:
            payload = json.loads(text)
        except Exception:
            if '"conversation_id"' in text:
                return [sid for sid in created if sid not in text]
            return list(created)
        conversation_id = ""
        if isinstance(payload, dict) and isinstance(payload.get("conversation_id"), str):
            conversation_id = payload["conversation_id"]
        if not conversation_id:
            return list(created)
        session_id = session_id_from_conversation(conversation_id)
        return [sid for sid in created if sid != session_id]

    async def delete_sessions(self, session_ids):
        try:
            from starlette.concurrency import run_in_threadpool
        except Exception:
            run_in_threadpool = None
        for session_id in session_ids:
            try:
                if run_in_threadpool is not None:
                    await run_in_threadpool(delete_owned_chat, session_id)
                else:
                    threading.Thread(
                        target=delete_owned_chat, args=(session_id,), daemon=True
                    ).start()
            except Exception:
                pass

    async def handle_delete(self, receive, send):
        body = bytearray()
        try:
            while True:
                message = await receive()
                if message.get("type") != "http.request":
                    break
                body.extend(message.get("body") or b"")
                if not message.get("more_body") or len(body) > 65536:
                    break
            payload = json.loads(bytes(body).decode("utf-8", "replace") or "{}")
        except Exception:
            payload = {}
        conversation_id = (
            payload.get("conversation_id") if isinstance(payload, dict) else ""
        )
        session_id = session_id_from_conversation(conversation_id)
        deleted = False
        if owned_chat(session_id):
            try:
                from starlette.concurrency import run_in_threadpool
                deleted = bool(await run_in_threadpool(delete_owned_chat, session_id))
            except Exception:
                deleted = False
        response_body = json.dumps({"deleted": bool(deleted)}).encode("utf-8")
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
        await send({"type": "http.response.body", "body": response_body})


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


_refresh_lock = threading.Lock()


def _read_page_token(page):
    """Read localStorage.userToken, ignoring transient navigation errors."""
    try:
        return page.evaluate(READ_TOKEN_JS)
    except Exception as error:
        message = str(error).lower()
        if "execution context was destroyed" in message or "navigation" in message:
            return None
        raise


def clear_page_token(page):
    """Remove a rejected token so the browser shows the DeepSeek sign-in page."""
    try:
        page.evaluate(
            "() => { try { window.localStorage.removeItem('userToken'); } catch (e) {} }"
        )
    except Exception:
        pass


def token_status(token, user_agent="", cookies=None):
    """Ask DeepSeek whether a saved sign-in token still works.

    DeepSeek answers HTTP 200 with code 40003 and msg INVALID_TOKEN when the
    web sign-in ended. That token can stay in the browser profile and be
    captured again and again, so every request fails. Returns "valid" when
    DeepSeek accepts the token, "invalid" when DeepSeek says the sign-in ended,
    and "unknown" when DeepSeek cannot be reached or answers something else.
    """
    if not token:
        return "invalid"
    headers = {
        "authorization": f"Bearer {token}",
        "accept": "*/*",
        "user-agent": user_agent or DEFAULT_USER_AGENT,
        "origin": "https://chat.deepseek.com",
        "referer": CHAT_URL,
        "x-app-version": "2.0.0",
        "x-client-version": "2.0.0",
        "x-client-platform": "web",
        "x-client-locale": "en_US",
        "x-client-bundle-id": "com.deepseek.chat",
    }
    try:
        import httpx

        response = httpx.get(
            USERS_CURRENT_URL,
            headers=headers,
            cookies=cookies or {},
            timeout=6.0,
        )
        if response.status_code in (401, 403):
            return "invalid"
        data = response.json()
    except Exception:
        return "unknown"
    if not isinstance(data, dict):
        return "unknown"
    code = data.get("code")
    message = str(data.get("msg") or "").lower()
    if code in (0, "0"):
        return "valid"
    if (
        code in (40002, 40003)
        or "invalid_token" in message
        or "invalid token" in message
        or "authorization failed" in message
        or "missing token" in message
    ):
        return "invalid"
    return "unknown"


def deepseek_cookies(context):
    """Keep only cookies for deepseek.com from the browser profile.

    The profile collects cookies for every sign-in site (Google, the human
    check, ...). Sending all of them in the Cookie header makes DeepSeek's
    edge reject each request with 400 "Request Header Or Cookie Too Large",
    which the helper reports as a plain 500.
    """
    cookies = {}
    for cookie in context.cookies():
        domain = (cookie.get("domain") or "").lower()
        name = cookie.get("name")
        if name and "deepseek.com" in domain:
            cookies[name] = cookie.get("value", "")
    return cookies


def browser_user_agent():
    """A real desktop Chrome user agent for the headless sign-in refresh."""
    saved = read_session() or {}
    saved_ua = saved.get("user_agent")
    if (
        isinstance(saved_ua, str)
        and "Chrome/" in saved_ua
        and "Headless" not in saved_ua
    ):
        return saved_ua
    return DEFAULT_USER_AGENT


def install_cookie_filter(ds_auth):
    """Use DeepSeek-only cookies when an interactive sign-in saves a session."""
    original = getattr(ds_auth, "_capture_from_context", None)
    if original is None or getattr(original, "_raynets_filtered", False):
        return

    def capture_filtered(context, page):
        session = original(context, page)
        if session is None:
            return None
        cookies = deepseek_cookies(context)
        if not cookies:
            cookies = session.cookies
        return ds_auth.Session(
            token=session.token,
            cookies=cookies,
            user_agent=session.user_agent,
            captured_at=session.captured_at,
        )

    capture_filtered._raynets_filtered = True
    ds_auth._capture_from_context = capture_filtered


def install_deepseek_fixes(ds_client, ds_auth):
    """Make the helper read the current DeepSeek web stream and its errors,
    and make its requests look like the DeepSeek web client's own calls.

    DeepSeek reports a blocked or limited reply inside an HTTP 200 stream: an
    SSE error, toast or hint frame, or a plain JSON body for a muted account.
    The upstream parser ignored those frames, so the helper returned an empty
    answer and hid the real reason. The current stream also switches text
    fragments without an "o" field and sends bare {"v": "..."} text deltas.
    Chats created by marked RaynETS requests are recorded, so only those chats
    are deleted later.
    """
    global _ds_client_module
    _ds_client_module = ds_client
    cls = getattr(ds_client, "DeepSeekClient", None)
    if cls is None or getattr(cls, "_raynets_stream_fixed", False):
        return
    THINK = getattr(ds_client, "THINK", "THINK")
    RESPONSE = getattr(ds_client, "RESPONSE", "RESPONSE")

    def error_text(message):
        text = " ".join(str(message or "").split())[:300] or "DeepSeek stopped the reply"
        lower = text.lower()
        if STALE_CHAT_RE.search(lower):
            return f"DeepSeek rejected the old chat: {text}"
        for word in (
            "suspend",
            "muted",
            "mute",
            "banned",
            "violation",
            "under review",
            "verify",
            "verification",
            "禁言",
            "暂停",
            "封禁",
            "违规",
        ):
            if word in lower:
                return f"DeepSeek limited this account: {text}"
        for word in (
            "too many",
            "too frequent",
            "rate limit",
            "rate_limit",
            "busy",
            "try again later",
            "稍后",
            "频繁",
            "繁忙",
            "拥挤",
        ):
            if word in lower:
                return f"DeepSeek is busy or rate limited: {text}"
        return f"DeepSeek stopped the reply: {text}"

    def frame_error(data):
        """Return a clear message when this stream frame reports a failure."""
        if not isinstance(data, dict):
            return ""
        inner = data.get("data")
        if isinstance(inner, dict):
            biz_msg = str(inner.get("biz_msg") or "")
            biz_code = inner.get("biz_code")
            try:
                biz_number = int(biz_code) if biz_code not in (None, "") else 0
            except (TypeError, ValueError):
                biz_number = -1
            if biz_number == 5 or "mute" in biz_msg.lower():
                return error_text(biz_msg or "user is muted")
            if biz_number not in (0,) or biz_msg:
                return error_text(biz_msg or f"business error {biz_code}")
        toast = data.get("toast")
        if isinstance(toast, dict) and str(toast.get("type", "")).lower() == "error":
            return error_text(toast.get("content") or toast.get("msg"))
        if isinstance(data.get("error"), str):
            return error_text(data.get("error"))
        candidates = [data]
        if isinstance(data.get("v"), dict):
            candidates.append(data["v"])
        if isinstance(data.get("error"), dict):
            candidates.append(data["error"])
        for item in candidates:
            if str(item.get("type", "")).lower() == "error":
                return error_text(
                    item.get("content") or item.get("msg") or item.get("message")
                )
        if data.get("code") not in (None, 0, "0") and data.get("msg"):
            return error_text(data.get("msg"))
        return ""

    def parse_sse(lines, meta=None):
        frag_kind = ""
        fragment_id = None
        emitted = {}
        event = ""

        def unseen(full):
            if fragment_id is None:
                return full
            already = emitted.get(fragment_id, "")
            if full.startswith(already):
                emitted[fragment_id] = full
                return full[len(already):]
            if already.startswith(full) or already.endswith(full):
                return ""
            emitted[fragment_id] = already + full
            return full

        def apply_fragments(fragments):
            nonlocal frag_kind, fragment_id
            frag = None
            if isinstance(fragments, list):
                for item in reversed(fragments):
                    if isinstance(item, dict):
                        frag = item
                        break
            if frag is None:
                return None
            raw_id = frag.get("id")
            fragment_id = raw_id if isinstance(raw_id, (int, str)) else None
            kind = str(frag.get("type") or "")
            if kind == THINK:
                frag_kind = THINK
            elif kind == RESPONSE:
                frag_kind = RESPONSE
            else:
                frag_kind = ""
                return None
            seed = frag.get("content")
            if not isinstance(seed, str) or not seed:
                return None
            text = unseen(seed)
            return (frag_kind, text) if text else None

        def append_text(text):
            if not isinstance(text, str) or not text:
                return None
            if frag_kind not in (THINK, RESPONSE):
                return None
            if fragment_id is not None:
                emitted[fragment_id] = emitted.get(fragment_id, "") + text
            return frag_kind, text

        def handle(data):
            if not isinstance(data, dict):
                return []
            trouble = frame_error(data)
            if trouble:
                raise RuntimeError(trouble)
            out = []
            p = data.get("p")
            o = data.get("o") or ""
            v = data.get("v")
            if isinstance(v, dict) and "response" in v:
                if meta is not None:
                    try:
                        ds_client._capture_message_id(meta, v)
                    except Exception:
                        pass
                response = v.get("response")
                if isinstance(response, dict):
                    piece = apply_fragments(response.get("fragments") or [])
                    if piece:
                        out.append(piece)
                return out
            if isinstance(p, str) and p:
                if (
                    p == "response/fragments"
                    and o in ("", "SET", "APPEND")
                    and isinstance(v, list)
                ):
                    piece = apply_fragments(v)
                    if piece:
                        out.append(piece)
                elif p == "response/fragments/-1/content" and isinstance(v, str):
                    if o in ("", "APPEND", "SET"):
                        piece = append_text(v)
                        if piece:
                            out.append(piece)
                elif p == "response/content" and isinstance(v, str) and o in ("", "APPEND"):
                    out.append((RESPONSE, v))
                return out
            if "v" in data and not p and not data.get("o"):
                if isinstance(v, str):
                    piece = append_text(v)
                    if piece:
                        out.append(piece)
                elif isinstance(v, list):
                    for sub in v:
                        if not isinstance(sub, dict):
                            continue
                        sub_p = sub.get("p")
                        sub_v = sub.get("v")
                        if sub_p == "content" and isinstance(sub_v, str):
                            piece = append_text(sub_v)
                            if piece:
                                out.append(piece)
                        elif sub_p == "fragments" and isinstance(sub_v, list):
                            piece = apply_fragments(sub_v)
                            if piece:
                                out.append(piece)
            return out

        for raw_line in lines:
            if isinstance(raw_line, bytes):
                raw_line = raw_line.decode("utf-8", "replace")
            line = raw_line.rstrip("\r\n")
            if not line:
                event = ""
                continue
            if line.startswith(":"):
                continue
            if line.startswith("event:"):
                event = line[6:].strip()
                continue
            if line.startswith("data:"):
                payload = line[5:].strip()
            else:
                payload = line.strip()
            if not payload:
                event = ""
                continue
            try:
                data = json.loads(payload)
            except (TypeError, ValueError):
                event = ""
                continue
            event = ""
            for piece in handle(data):
                yield piece

    def parse_sse_checked(lines, meta=None):
        produced = False
        for kind, text in parse_sse(lines, meta):
            if text:
                produced = True
                yield kind, text
        if not produced:
            raise RuntimeError("DeepSeek returned an empty answer.")

    original_base_headers = cls._base_headers

    def base_headers(self):
        headers = original_base_headers(self)
        try:
            headers.pop("x-app-version", None)
            headers["x-client-version"] = "2.10.2"
            # Look like the real web client's own fetch calls.
            ua = str(headers.get("user-agent") or "")
            platform = "Windows" if "Windows" in ua else "Linux" if "Linux" in ua else "macOS"
            headers["accept-language"] = "en-US,en;q=0.9"
            headers["priority"] = "u=1, i"
            headers["sec-ch-ua"] = (
                '"Google Chrome";v="159", "Chromium";v="159", "Not-A.Brand";v="24"'
            )
            headers["sec-ch-ua-mobile"] = "?0"
            headers["sec-ch-ua-platform"] = '"%s"' % platform
            headers["sec-fetch-dest"] = "empty"
            headers["sec-fetch-mode"] = "cors"
            headers["sec-fetch-site"] = "same-origin"
        except Exception:
            pass
        return headers

    original_create_chat_session = cls.create_chat_session

    def create_chat_session(self):
        session_id = original_create_chat_session(self)
        global _helper_client
        _helper_client = self
        token = _raynets_request_id.get()
        if token:
            with _raynets_created_lock:
                _raynets_created.setdefault(token, []).append(session_id)
            remember_owned_chat(session_id)
        return session_id

    cls._base_headers = base_headers
    cls.create_chat_session = create_chat_session
    ds_client._parse_sse = parse_sse_checked
    cls._raynets_stream_fixed = True


def session_cookies_too_big() -> bool:
    """True when the saved sign-in sends too many cookies to DeepSeek."""
    data = read_session()
    if data is None:
        return False
    cookies = data.get("cookies")
    if not isinstance(cookies, dict):
        return False
    total = sum(len(str(key)) + len(str(value)) + 2 for key, value in cookies.items())
    return len(cookies) > COOKIE_COUNT_LIMIT or total > COOKIE_HEADER_LIMIT


def refresh_saved_session(profile_dir=None, timeout=SESSION_REFRESH_TIMEOUT):
    """Capture a DeepSeek token from the saved browser profile with no window.

    Deepseek-API reads the token only once, right after opening chat.deepseek.com.
    This waits until the page restores the saved token, asks DeepSeek whether
    the token still works, and writes a fresh captured_at so the server trusts
    the sign-in for another 6 hours. When DeepSeek says the sign-in ended, the
    rejected token is removed from the profile so the next sign-in shows the
    login page. Returns the new deepseek.auth.Session, or None when the profile
    is not signed in.
    """
    with _refresh_lock:
        try:
            from playwright.sync_api import sync_playwright
            from deepseek import auth as ds_auth
        except Exception as error:
            print(f"[raynets] Could not load the browser sign-in refresh: {error}")
            return None
        target = PROFILE_DIR if profile_dir is None else Path(profile_dir)
        user_agent = browser_user_agent()
        try:
            target.mkdir(parents=True, exist_ok=True)
            with sync_playwright() as playwright:
                try:
                    context = playwright.chromium.launch_persistent_context(
                        str(target),
                        headless=True,
                        channel="chrome",
                        args=LAUNCH_ARGS,
                        user_agent=user_agent,
                    )
                except Exception:
                    context = playwright.chromium.launch_persistent_context(
                        str(target),
                        headless=True,
                        args=LAUNCH_ARGS,
                        user_agent=user_agent,
                    )
                try:
                    page = context.pages[0] if context.pages else context.new_page()
                    deadline = time.time() + timeout
                    try:
                        page.goto(
                            CHAT_URL,
                            wait_until="domcontentloaded",
                            timeout=int(min(60.0, timeout) * 1000),
                        )
                    except Exception as error:
                        print(
                            "[raynets] Sign-in refresh navigation was interrupted "
                            f"({type(error).__name__})."
                        )
                    token = None
                    cookies = {}
                    rejected = False
                    reloaded = False
                    last_checked = None
                    while time.time() < deadline:
                        try:
                            candidate = _read_page_token(page)
                        except Exception:
                            candidate = None
                        if candidate and candidate != last_checked:
                            last_checked = candidate
                            cookies = deepseek_cookies(context)
                            if token_status(candidate, user_agent, cookies) != "invalid":
                                token = candidate
                                break
                            rejected = True
                        if (
                            rejected
                            and not reloaded
                            and time.time() > deadline - timeout * 0.5
                        ):
                            # The DeepSeek page may replace an expired token from
                            # its cookies after it finishes loading. Reload once.
                            reloaded = True
                            last_checked = None
                            try:
                                page.reload(wait_until="domcontentloaded", timeout=30000)
                            except Exception:
                                pass
                        page.wait_for_timeout(1000)
                    if not token:
                        if rejected:
                            clear_page_token(page)
                            print(
                                "[raynets] The saved DeepSeek sign-in ended. "
                                "Sign in again to continue."
                            )
                        else:
                            print("[raynets] Sign-in refresh found no saved DeepSeek token.")
                        return None
                    if not cookies:
                        cookies = deepseek_cookies(context)
                    if not cookies:
                        print("[raynets] Sign-in refresh found no saved DeepSeek cookies.")
                        return None
                    try:
                        user_agent = page.evaluate("() => navigator.userAgent") or ""
                    except Exception:
                        user_agent = ""
                    captured_at = time.time()
                    session = ds_auth.Session(
                        token=token,
                        cookies=cookies,
                        user_agent=user_agent,
                        captured_at=captured_at,
                    )
                    save_session(
                        {
                            "token": token,
                            "cookies": cookies,
                            "user_agent": user_agent,
                            "captured_at": captured_at,
                        }
                    )
                    print("[raynets] Refreshed the saved DeepSeek sign-in in the background.")
                    return session
                finally:
                    try:
                        context.close()
                    except Exception:
                        pass
        except Exception as error:
            print(f"[raynets] Sign-in refresh failed: {error}")
            return None


def session_keeper_step() -> bool:
    """Refresh the saved sign-in once when it is close to the 6-hour limit.

    Returns True when there is nothing to do or the refresh worked, so the
    keeper can wait longer before it tries again after a failure.
    """
    age = session_age()
    if age is None or age < SESSION_REFRESH_AGE:
        return True
    print(
        f"[raynets] Saved sign-in is {int(age // 60)} minutes old. "
        "Refreshing it in the background."
    )
    return refresh_saved_session() is not None


def start_session_keeper() -> threading.Thread:
    """Keep the saved sign-in fresh while the helper runs."""
    def loop() -> None:
        retry = SESSION_RETRY_SECONDS
        while True:
            try:
                refreshed = session_keeper_step()
            except Exception as error:
                print(f"[raynets] Sign-in keeper error: {error}")
                refreshed = False
            if refreshed:
                retry = SESSION_RETRY_SECONDS
                delay = SESSION_CHECK_SECONDS
            else:
                delay = retry
                retry = min(retry * 2, SESSION_RETRY_MAX_SECONDS)
            time.sleep(delay)

    thread = threading.Thread(target=loop, name="raynets-session-keeper", daemon=True)
    thread.start()
    return thread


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
        from deepseek import auth as ds_auth
        # Use the patient refresh for every sign-in refresh, including the
        # server's own refresh when DeepSeek rejects a token.
        install_cookie_filter(ds_auth)
        ds_auth._headless_refresh = refresh_saved_session
        from deepseek import client as ds_client
        from server.api import app
        install_deepseek_fixes(ds_client, ds_auth)
    except Exception as error:
        print(f"Could not load the DeepSeek helper: {error}")
        print("Run the RaynETS DeepSeek setup file again to repair the installation.")
        return 1

    saved = read_session()
    saved_cookies = saved.get("cookies") if saved else None
    if (
        saved
        and token_status(
            saved.get("token", ""),
            saved.get("user_agent", ""),
            saved_cookies if isinstance(saved_cookies, dict) else None,
        )
        == "invalid"
    ):
        print(
            "[raynets] The saved DeepSeek sign-in ended. "
            "A browser window will open to sign in on the next translation."
        )
        try:
            SESSION_FILE.unlink()
        except OSError:
            pass

    if session_cookies_too_big():
        print(
            "[raynets] Saved sign-in has too many browser cookies. "
            "Trimming them to DeepSeek cookies."
        )
        refresh_saved_session()

    wrapped = CORSMiddleware(
        RaynETSMiddleware(StatusMiddleware(app)),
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
    print("The helper refreshes the saved DeepSeek sign-in in the background.")
    print("If a browser window opens, sign in to chat.deepseek.com to refresh the session.")
    print("It starts again when you sign in to your computer.")
    print()
    start_session_keeper()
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
    function Invoke-DeepSeekSignIn {
        Say "Opening DeepSeek sign-in. Sign in at chat.deepseek.com and pass the human check in the browser window."
        & $VenvPython -m deepseek.auth
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Sign-in was not finished. The helper opens the sign-in window again on the first request." -ForegroundColor Yellow
        }
    }
    Push-Location -LiteralPath $AppDir
    try {
        if (-not (Test-Path -LiteralPath $SessionFile)) {
            Invoke-DeepSeekSignIn
        } else {
            Say "Found a saved DeepSeek sign-in."
            Write-Host "Press Enter in the next 20 seconds to sign in again with a different DeepSeek account."
            Write-Host "If you press nothing, the saved sign-in is kept and the helper starts."
            $SignInAgain = $false
            try {
                if (-not [Console]::IsInputRedirected) {
                    $Deadline = (Get-Date).AddSeconds(20)
                    while ((Get-Date) -lt $Deadline) {
                        if ([Console]::KeyAvailable) {
                            $Key = [Console]::ReadKey($true)
                            if ($Key.Key -eq [ConsoleKey]::Enter) { $SignInAgain = $true; break }
                        }
                        Start-Sleep -Milliseconds 100
                    }
                }
            } catch { $SignInAgain = $false }
            if ($SignInAgain) {
                Say "Clearing the saved DeepSeek sign-in to use a different account"
                $ProfileDir = Join-Path $AppDir "session\profile"
                Remove-Item -LiteralPath $ProfileDir -Recurse -Force -ErrorAction SilentlyContinue
                if (Test-Path -LiteralPath $ProfileDir) {
                    Start-Sleep -Milliseconds 600
                    Remove-Item -LiteralPath $ProfileDir -Recurse -Force -ErrorAction SilentlyContinue
                }
                if (Test-Path -LiteralPath $ProfileDir) {
                    Write-Host "Could not remove the old DeepSeek browser sign-in. Close any open DeepSeek sign-in window and run this file again." -ForegroundColor Yellow
                } else {
                    Remove-Item -LiteralPath $SessionFile -Force -ErrorAction SilentlyContinue
                    Invoke-DeepSeekSignIn
                }
            } else {
                Write-Host "Keeping the saved DeepSeek sign-in."
            }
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
