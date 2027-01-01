from __future__ import annotations

import math
import os
import socket
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import urlparse

from crawler import chrome_documents
from crawler.jobs.scan_new_posts import (
    CrawlBlockedError,
    CrawlSourceError,
    CrawlTimeoutError,
    CrawlTransientError,
    detect_blocked_html,
)


FMKOREA_ALLOWED_HOSTS = frozenset({"fmkorea.com", "www.fmkorea.com"})
DEFAULT_CDP_PORT = 0
PROFILE_MARKER_NAME = ".todaycommunity-fmkorea-profile"
PROFILE_MARKER_CONTENT = "TodayCommunity FMKorea dedicated Chrome profile\n"
HOST_SESSION_MUTEX_NAME = r"Global\TodayCommunity.FMKorea.Chrome"
CHROME_EXECUTABLE_CANDIDATES = (
    Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
    Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
    Path("/usr/bin/google-chrome"),
    Path("/usr/bin/google-chrome-stable"),
    Path("/opt/google/chrome/google-chrome"),
)
LOCAL_SESSION_LOCK = threading.Lock()


class FmkoreaBrowserStartupError(RuntimeError):
    """Raised before a source request when dedicated Chrome cannot start safely."""


class HostSessionLock:
    """Hold one FMKorea Chrome session across processes on the current host."""

    def __init__(self) -> None:
        self._local_acquired = False
        self._windows_handle = None
        self._posix_file = None

    def acquire(self) -> None:
        if self._local_acquired:
            return
        if not LOCAL_SESSION_LOCK.acquire(blocking=False):
            raise FmkoreaBrowserStartupError(
                "Another FMKorea Chrome session is already running in this process."
            )
        self._local_acquired = True
        try:
            if os.name == "nt":
                self._acquire_windows_mutex()
            else:
                self._acquire_posix_lock()
        except Exception:
            LOCAL_SESSION_LOCK.release()
            self._local_acquired = False
            raise

    def release(self) -> None:
        release_error: Optional[Exception] = None
        if self._windows_handle is not None:
            try:
                self._release_windows_mutex()
            except Exception as exc:
                release_error = exc
        if self._posix_file is not None:
            try:
                self._release_posix_lock()
            except Exception as exc:
                release_error = release_error or exc
        if self._local_acquired:
            LOCAL_SESSION_LOCK.release()
            self._local_acquired = False
        if release_error is not None:
            raise release_error

    def _acquire_windows_mutex(self) -> None:
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        create_mutex = kernel32.CreateMutexW
        create_mutex.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        create_mutex.restype = ctypes.c_void_p
        wait_for_single_object = kernel32.WaitForSingleObject
        wait_for_single_object.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        wait_for_single_object.restype = ctypes.c_uint32
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = [ctypes.c_void_p]
        close_handle.restype = ctypes.c_bool

        handle = create_mutex(None, False, HOST_SESSION_MUTEX_NAME)
        if not handle:
            raise FmkoreaBrowserStartupError(
                "Could not create the host-wide FMKorea Chrome mutex."
            )
        wait_result = wait_for_single_object(handle, 0)
        if wait_result not in {0x00000000, 0x00000080}:
            close_handle(handle)
            if wait_result == 0x00000102:
                raise FmkoreaBrowserStartupError(
                    "Another FMKorea Chrome session is already running on this host."
                )
            raise FmkoreaBrowserStartupError(
                f"Could not acquire the FMKorea Chrome mutex (wait={wait_result})."
            )
        self._windows_handle = handle

    def _release_windows_mutex(self) -> None:
        import ctypes

        handle = self._windows_handle
        self._windows_handle = None
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        release_mutex = kernel32.ReleaseMutex
        release_mutex.argtypes = [ctypes.c_void_p]
        release_mutex.restype = ctypes.c_bool
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = [ctypes.c_void_p]
        close_handle.restype = ctypes.c_bool
        released = bool(release_mutex(handle))
        closed = bool(close_handle(handle))
        if not released or not closed:
            raise RuntimeError("Could not release the host-wide FMKorea Chrome mutex.")

    def _acquire_posix_lock(self) -> None:
        import fcntl

        lock_dir = Path(tempfile.gettempdir()) / "todaycommunity"
        lock_dir.mkdir(parents=True, exist_ok=True)
        lock_file = (lock_dir / "fmkorea-chrome.lock").open("a+b")
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            lock_file.close()
            raise FmkoreaBrowserStartupError(
                "Another FMKorea Chrome session is already running on this host."
            ) from exc
        self._posix_file = lock_file

    def _release_posix_lock(self) -> None:
        import fcntl

        lock_file = self._posix_file
        self._posix_file = None
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
        finally:
            lock_file.close()


@dataclass(frozen=True)
class FmkoreaBrowserConfig:
    profile_dir: Path
    chrome_executable_path: Path
    cdp_port: int = DEFAULT_CDP_PORT
    startup_timeout_seconds: float = 15.0
    min_navigation_interval_seconds: float = 10.0

    @property
    def cdp_endpoint(self) -> str:
        return f"http://127.0.0.1:{self.cdp_port}"

    @classmethod
    def from_env(
        cls,
    ) -> "FmkoreaBrowserConfig":
        configured_profile = os.getenv("TC_FMKOREA_PROFILE_DIR", "").strip()
        configured_chrome = os.getenv("TC_FMKOREA_CHROME_PATH", "").strip()
        configured_port = os.getenv("TC_FMKOREA_CDP_PORT", "").strip()
        configured_timeout = os.getenv(
            "TC_FMKOREA_STARTUP_TIMEOUT_SECONDS", ""
        ).strip()
        configured_interval = os.getenv(
            "TC_FMKOREA_REQUEST_INTERVAL_SECONDS", ""
        ).strip()
        try:
            cdp_port = int(configured_port or DEFAULT_CDP_PORT)
        except ValueError as exc:
            raise ValueError("TC_FMKOREA_CDP_PORT must be an integer") from exc
        if cdp_port != 0 and not 1024 <= cdp_port <= 65535:
            raise ValueError("TC_FMKOREA_CDP_PORT must be 0 (automatic) or between 1024 and 65535")

        try:
            startup_timeout = float(configured_timeout or 15.0)
        except ValueError as exc:
            raise ValueError(
                "TC_FMKOREA_STARTUP_TIMEOUT_SECONDS must be numeric"
            ) from exc
        if not 1.0 <= startup_timeout <= 60.0:
            raise ValueError(
                "TC_FMKOREA_STARTUP_TIMEOUT_SECONDS must be between 1 and 60"
            )

        try:
            request_interval = float(configured_interval or 10.0)
        except ValueError as exc:
            raise ValueError(
                "TC_FMKOREA_REQUEST_INTERVAL_SECONDS must be numeric"
            ) from exc
        if not 1.0 <= request_interval <= 300.0:
            raise ValueError(
                "TC_FMKOREA_REQUEST_INTERVAL_SECONDS must be between 1 and 300"
            )

        return cls(
            profile_dir=resolve_profile_dir(configured_profile),
            chrome_executable_path=resolve_chrome_executable(configured_chrome),
            cdp_port=cdp_port,
            startup_timeout_seconds=startup_timeout,
            min_navigation_interval_seconds=request_interval,
        )


def resolve_profile_dir(configured_path: str = "") -> Path:
    if configured_path:
        return Path(configured_path).expanduser().resolve()
    local_app_data = os.getenv("LOCALAPPDATA", "").strip()
    if local_app_data:
        root = Path(local_app_data)
    else:
        root = Path.home() / ".local" / "share"
    return (root / "TodayCommunity" / "fmkorea-chrome-profile").resolve()


def resolve_chrome_executable(configured_path: str = "") -> Path:
    if configured_path:
        candidate = Path(configured_path).expanduser().resolve()
        if not candidate.is_file():
            raise FmkoreaBrowserStartupError(
                f"Configured Chrome executable does not exist: {candidate}"
            )
        return candidate

    candidates = list(CHROME_EXECUTABLE_CANDIDATES)
    local_app_data = os.getenv("LOCALAPPDATA", "").strip()
    if local_app_data:
        candidates.append(
            Path(local_app_data) / "Google" / "Chrome" / "Application" / "chrome.exe"
        )
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise FmkoreaBrowserStartupError(
        "Google Chrome was not found. Set TC_FMKOREA_CHROME_PATH to its executable."
    )


def prepare_dedicated_profile(profile_dir: Path) -> Path:
    resolved = profile_dir.expanduser().resolve()
    local_app_data = os.getenv("LOCALAPPDATA", "").strip()
    if local_app_data:
        personal_root = (
            Path(local_app_data) / "Google" / "Chrome" / "User Data"
        ).resolve()
        if resolved == personal_root or personal_root in resolved.parents:
            raise FmkoreaBrowserStartupError(
                "TC_FMKOREA_PROFILE_DIR must not use the normal Chrome User Data "
                "directory or one of its profiles."
            )

    if resolved == Path(resolved.anchor) or resolved == Path.home().resolve():
        raise FmkoreaBrowserStartupError(
            "TC_FMKOREA_PROFILE_DIR must be a dedicated subdirectory."
        )
    if resolved.exists() and not resolved.is_dir():
        raise FmkoreaBrowserStartupError(
            f"Chrome profile path is not a directory: {resolved}"
        )

    marker = resolved / PROFILE_MARKER_NAME
    if resolved.exists():
        entries = list(resolved.iterdir())
        if entries and not marker.is_file():
            raise FmkoreaBrowserStartupError(
                "Refusing to automate a non-empty unmarked Chrome profile directory: "
                f"{resolved}"
            )
    else:
        resolved.mkdir(parents=True, exist_ok=False)
    if not marker.exists():
        marker.write_text(PROFILE_MARKER_CONTENT, encoding="utf-8")
    elif marker.read_text(encoding="utf-8") != PROFILE_MARKER_CONTENT:
        raise FmkoreaBrowserStartupError(
            f"Unexpected FMKorea Chrome profile marker: {marker}"
        )
    return resolved


def assert_cdp_port_available(port: int) -> None:
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind(("127.0.0.1", port))
    except OSError as exc:
        raise FmkoreaBrowserStartupError(
            f"FMKorea Chrome cannot bind CDP port {port} "
            f"(errno={exc.errno}, winerror={getattr(exc, 'winerror', None)}). "
            f"TCP snapshot: {describe_tcp_port(port)}"
        ) from exc
    finally:
        probe.close()


def describe_tcp_port(port: int) -> str:
    """Capture only matching endpoints, state and PID; never kill by port."""
    if os.name != "nt":
        return "unavailable on this platform"
    try:
        result = subprocess.run(
            ["netstat.exe", "-ano", "-p", "tcp"], capture_output=True,
            timeout=3.0, check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if result.returncode != 0 or not isinstance(result.stdout, bytes):
            return "unavailable"
        # Windows console output need not use Python's UTF-8 mode/code page.
        # Endpoint/state/PID tokens are ASCII; localized headings are ignored.
        # Decode here so a reader-thread Unicode error cannot mask bind failure.
        output = result.stdout.decode("ascii", errors="replace")
        matches = []
        for line in output.splitlines():
            fields = line.split()
            if len(fields) == 5 and fields[0] == "TCP" and fields[1].endswith(f":{port}"):
                matches.append(f"local={fields[1]} state={fields[3]} pid={fields[4]}")
        return "; ".join(matches[:12]) or "no matching TCP entry (bind failure is not proof of a live listener)"
    except (OSError, subprocess.SubprocessError):
        return "unavailable"


def validate_fmkorea_url(url: str, *, label: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in FMKOREA_ALLOWED_HOSTS:
        raise CrawlSourceError(
            f"FMKorea browser {label} left the allowed HTTPS origin: {url}"
        )
    if parsed.username or parsed.password or parsed.port not in {None, 443}:
        raise CrawlSourceError(f"FMKorea browser {label} is not a normal HTTPS URL: {url}")


def _block_evidence(status, headers, challenge, action):
    """Only include diagnostic flags in job output, never raw headers or form fields."""
    result = {"http_status": status, "challenge": bool(challenge)}
    if action in ("navigate", "click", "search"):
        result["action"] = action
    value = (headers.get("Retry-After") or "").strip()
    if value and len(value) <= 64:
        try:
            if value.isascii() and value.isdecimal():
                delay = int(value)
            else:
                when = parsedate_to_datetime(value)
                delay = math.ceil((when - datetime.now(timezone.utc)).total_seconds())
            if 0 <= delay <= 999_999_999:
                result["retry_after_seconds"] = delay
        except (ValueError, TypeError, OverflowError):
            pass
    return result


class FmkoreaChromeSession:
    """Three feeds share a locked Chrome session, origin pacing and cleanup."""

    def __init__(
        self,
        config: FmkoreaBrowserConfig,
        *,
        monotonic: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        host_lock_factory: Callable[[], HostSessionLock] = HostSessionLock,
    ) -> None:
        self.config = config
        self._monotonic = monotonic
        self._sleep = sleep
        self._host_lock_factory = host_lock_factory
        self._last_navigation_completed_at: Optional[float] = None
        self.cleanup_warnings: list[str] = []
        self.cdp_ports_used: list[int] = []
        self._host_lock = None
        self._documents = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def open(self):
        if self._documents is not None:
            return
        lock = self._host_lock_factory()
        lock.acquire()
        self._host_lock = lock
        try:
            root = prepare_dedicated_profile(self.config.profile_dir)
            if self.config.cdp_port:
                assert_cdp_port_available(self.config.cdp_port)
            self._documents = chrome_documents.DocumentPage(
                chrome=self.config.chrome_executable_path, port=self.config.cdp_port, root=root, fm_session=True,
            )
        except Exception:
            self.close()
            raise

    def close(self):
        try:
            if self._documents is not None:
                self._documents.close()
        except OSError as exc:
            self.cleanup_warnings.append(str(exc))
        finally:
            self._documents = None
            if self._host_lock is not None:
                self._host_lock.release()
                self._host_lock = None

    def __call__(self, url: str, timeout_seconds: float) -> str:
        validate_fmkorea_url(url, label="request")
        call_started_at = self._monotonic()
        self.open()
        if self._last_navigation_completed_at is not None:
            elapsed = call_started_at - self._last_navigation_completed_at
            delay = max(
                0.0,
                self.config.min_navigation_interval_seconds - elapsed,
            )
            if delay >= timeout_seconds - 1.0:
                raise CrawlTimeoutError(
                    "FMKorea origin-wide request interval exhausted the current "
                    "navigation timeout budget."
                )
            if delay > 0:
                self._sleep(delay)
        remaining_seconds = timeout_seconds - (self._monotonic() - call_started_at)
        if remaining_seconds <= 1.0:
            raise CrawlTimeoutError(
                "FMKorea browser has no navigation timeout budget remaining."
            )
        limit = 4 * 1024 * 1024
        try:
            if self._documents.process is None:
                remaining_seconds = min(remaining_seconds, self.config.startup_timeout_seconds)
            status, headers, data, challenge = self._documents.read(
                url, deadline=time.monotonic() + remaining_seconds, limit=limit,
            )
            if self._documents.port not in self.cdp_ports_used:
                self.cdp_ports_used.append(self._documents.port)
        except TimeoutError as exc:
            raise CrawlTimeoutError("FMKorea document timed out.") from exc
        except chrome_documents.ChromeError as exc:
            raise CrawlSourceError(str(exc)) from exc
        finally:
            self._last_navigation_completed_at = self._monotonic()

        if challenge or status in {401, 403, 429, 430}:
            action = self._documents.last_action
            evidence = _block_evidence(status, headers, challenge, action.get("action"))
            if status == 430 and challenge and action.get("fm_wait_page") is True:
                evidence["fm_wait_page"] = True
            raise CrawlBlockedError(f"Blocked by FMKorea with HTTP {status}.", block_response=evidence)
        if status == 408 or 500 <= status <= 599:
            raise CrawlTransientError(f"FMKorea returned transient HTTP {status}.")
        if status != 200 or len(data) > limit:
            raise CrawlSourceError(f"Invalid FMKorea document (HTTP {status}).")
        if headers.get_content_type() not in {"text/html", "application/xhtml+xml"}:
            raise CrawlSourceError("FMKorea response was not HTML.")
        html = data.decode("utf-8", errors="replace")
        blocked_reason = detect_blocked_html(html)
        if blocked_reason:
            raise CrawlBlockedError(
                f"Blocked by FMKorea: detected {blocked_reason}.",
                block_response=_block_evidence(status, headers, True, self._documents.last_action.get("action")),
            )
        return html
