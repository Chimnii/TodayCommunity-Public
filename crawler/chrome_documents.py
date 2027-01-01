"""One owned TrainerKTX raw-CDP process per collection job, with bounded reads."""
from __future__ import annotations

import base64
import io
import json
import os
import queue
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack, contextmanager, suppress
from contextvars import ContextVar
from email.message import Message
from pathlib import Path
from typing import NamedTuple
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.response import addinfourl

from crawler.process_containment import KillOnCloseProcessJob


BRIDGE = Path(__file__).resolve().parents[1] / "scripts" / "raw_cdp.cjs"


def configure_cli():
    # The hosted public DC checkout does not distribute the private browser worker.
    if BRIDGE.is_file() or (BRIDGE.parents[1] / 'dc_curation' / 'runner.py').is_file():
        os.environ.setdefault("TC_DOCUMENT_TRANSPORT", "cdp")


def enabled() -> bool:
    mode = os.getenv("TC_DOCUMENT_TRANSPORT", "legacy").strip().lower()
    if mode not in {"legacy", "cdp"}:
        raise ValueError("TC_DOCUMENT_TRANSPORT must be legacy or cdp")
    return mode == "cdp"


def is_challenge(headers):
    return any(k.lower() == "cf-mitigated" and v.strip().lower() == "challenge"
               for k, v in (headers or {}).items())


class ChromeError(OSError):
    """A closed or invalid browser session. Never fall back to a second GET."""


class DocumentResponse(NamedTuple):
    status: int
    headers: Message
    data: bytes
    challenge: bool


def engine_dir():
    configured = os.environ.get("TC_RAW_CDP_DIR")
    if not configured:
        return ""  # Private worker supplies the local default.
    root = Path(configured)
    if not root.is_absolute() or not (root / "index.js").is_file():
        raise ChromeError("Set TC_RAW_CDP_DIR to the absolute TrainerKTX src/raw-cdp directory")
    return str(root.resolve())


def _child_environment():
    # The browser and Node process never need the parent's D1 or model credentials.
    allowed = {"APPDATA", "LOCALAPPDATA", "HOME", "USERPROFILE", "PATH", "PATHEXT",
               "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "WINDIR", "SYSTEMROOT",
               "SYSTEMDRIVE", "TEMP", "TMP", "COMSPEC", "DISPLAY", "XAUTHORITY", "LANG"}
    return {k: v for k, v in os.environ.items() if k.upper() in allowed}


class DocumentPage:
    """Python owns the worker. TrainerKTX owns Chrome, its target and its input."""

    def __init__(self, *, chrome=None, port=0, root=None, fm_session=False, containment_factory=KillOnCloseProcessJob):
        self.chrome = str(chrome or "")
        self._requested_port = self.port = port
        self.root = root
        self._fm_session = fm_session
        self.containment_factory = containment_factory
        self.process = None
        self.snapshot = None
        self.last_action = {}
        self._stack = ExitStack()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _start(self):
        node = shutil.which("node")
        if not node or not BRIDGE.is_file():
            raise ChromeError("The private collector and Node.js 22.19+ are required")
        engine = engine_dir()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", self._requested_port))
            self.port = sock.getsockname()[1]
        profile = self._stack.enter_context(tempfile.TemporaryDirectory(
            dir=self.root, prefix="tc-raw-cdp-", ignore_cleanup_errors=True))
        self._profile = str(Path(profile).resolve())
        self._job = self._stack.enter_context(self.containment_factory())
        command = [node, str(BRIDGE), engine]
        if os.name == "nt":
            # Keep TrainerKTX headed, including normal layout and CDP input.
            # The private launcher sets STARTUPINFO.lpDesktop for the entire tree.
            command = [sys.executable, "-I", "-S", str(BRIDGE.with_name("desktop_worker.py")), node, engine]
        child = subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, env=_child_environment(),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self.process = child
        self._stack.callback(child.stdout.close)
        self._stack.callback(child.stdin.close)
        self._stack.callback(self._shutdown, child)
        self._job.assign(child)  # No Chrome descendants before containment.
        if os.name == "nt":
            child.stdin.write(b"1")
            child.stdin.flush()
        self._replies = queue.Queue()
        self._reader = threading.Thread(target=self._pump, args=(child.stdout, self._replies), daemon=True)
        self._reader.start()

    @staticmethod
    def _pump(stream, replies):
        try:
            for line in stream:
                replies.put(line)
        finally:
            replies.put(None)

    def _shutdown(self, child):
        with suppress(OSError):
            child.stdin.close()
        try:
            code = child.wait(timeout=12)
        except subprocess.TimeoutExpired:
            self._job.close()
            if child.poll() is None:
                child.kill()
                child.wait(timeout=3)
            raise ChromeError("Raw CDP worker required forced shutdown") from None
        if code:
            raise ChromeError("Raw CDP worker did not close cleanly")

    def close(self):
        try:
            self._stack.close()
        finally:
            self.process = None

    def read(self, url, *, deadline, limit, render=False, headers=None) -> DocumentResponse:
        parts = urlsplit(url)
        loopback = parts.scheme == "http" and parts.hostname == "127.0.0.1"
        if (not loopback and (parts.scheme != "https" or parts.port not in (None, 443))
                or not parts.hostname or parts.username is not None or parts.fragment
                or "\\" in url or any(ord(c) < 33 for c in url)):
            raise ChromeError("Expected a validated document URL")
        if not 0 < limit <= 8 * 1024 * 1024:
            raise ChromeError("Invalid document budget")
        self.snapshot = None
        self.last_action = {}
        if deadline <= time.monotonic():
            raise TimeoutError("Chrome document budget exhausted")
        try:
            if self.process is None:
                self._start()
            safe = {k: v for k, v in (headers or {}).items()
                    if k.lower() in {"accept", "accept-language", "user-agent"}}
            request = dict(root=self._profile, chrome=self.chrome, port=self.port, url=url, limit=limit,
                           render=render, fmSession=self._fm_session, headers=safe,
                           deadline=int((time.time() + deadline - time.monotonic()) * 1000))
            self.process.stdin.write((json.dumps(request) + "\n").encode())
            self.process.stdin.flush()
            line = self._replies.get(timeout=max(0, deadline - time.monotonic()) + 0.3)
            if not line:
                raise ChromeError("Chrome worker exited without a response")
            result = json.loads(line)
            if result.get("error") == "timeout":
                raise TimeoutError("Chrome document timed out")
            if "error" in result:
                raise ChromeError("Chrome document navigation failed")
            response_headers = Message()
            for pair in result["headers"]:
                response_headers[pair["name"]] = pair["value"]
            data = base64.b64decode(result["data"], validate=True)
            self.snapshot = result.get("snapshot")
            self.last_action = {key: result.get(key) for key in ("action", "mouse", "moves", "text")}
            if self._fm_session and result["status"] == 430 and result.get("fmWait") is True:
                self.last_action["fm_wait_page"] = True
            return DocumentResponse(result["status"], response_headers, data, result["challenge"])
        except Exception as exc:
            self.close()
            if isinstance(exc, (queue.Empty, TimeoutError)):
                raise TimeoutError("Chrome document timed out") from None
            if isinstance(exc, ChromeError):
                raise
            raise ChromeError("Raw CDP worker unavailable") from exc

    def open(self, req, *, timeout, limit):
        if req.get_method() != "GET" or urlsplit(req.full_url).scheme != "https":
            raise ChromeError("Expected a validated HTTPS document GET")
        status, headers, body, challenge = self.read(
            req.full_url, deadline=time.monotonic() + timeout, limit=limit, headers=dict(req.header_items()))
        if status != 200 or challenge:
            raise HTTPError(req.full_url, status, "Chrome document rejected", headers, io.BytesIO())
        headers["Content-Length"] = str(len(body))
        return addinfourl(io.BytesIO(body), headers, req.full_url, status)


_active = ContextVar("chrome_documents", default=None)


@contextmanager
def document_session():
    if not enabled() or _active.get() is not None:
        yield
        return
    with DocumentPage() as page:
        token = _active.set(page)
        try:
            yield
        finally:
            _active.reset(token)


def open_document(req, *, timeout, limit):
    with document_session():
        session = _active.get()
        if session is None:
            raise ChromeError("Chrome document transport is disabled")
        return session.open(req, timeout=timeout, limit=limit)


if __name__ == "__main__":
    node = shutil.which("node")
    if not node or not BRIDGE.is_file():
        raise SystemExit("The private collector and Node.js 22.19+ are required")
    subprocess.run([node, str(BRIDGE), str(engine_dir())], stdin=subprocess.DEVNULL,
                   env=_child_environment(), check=True, timeout=10)
    print("TrainerKTX raw CDP module loaded")
