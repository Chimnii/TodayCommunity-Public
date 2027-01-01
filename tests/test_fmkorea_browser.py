from __future__ import annotations

import os
import socket
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import Mock, patch

from crawler.fmkorea_browser import (
    CHROME_EXECUTABLE_CANDIDATES,
    DEFAULT_CDP_PORT,
    PROFILE_MARKER_CONTENT,
    PROFILE_MARKER_NAME,
    FmkoreaBrowserConfig,
    FmkoreaBrowserStartupError,
    FmkoreaChromeSession,
    HostSessionLock,
    assert_cdp_port_available,
    describe_tcp_port,
    prepare_dedicated_profile,
    validate_fmkorea_url,
)
from crawler.jobs.scan_new_posts import (
    CrawlBlockedError,
    CrawlSourceError,
    CrawlTimeoutError,
    CrawlTransientError,
)


class FakeClock:
    def __init__(self) -> None:
        self.value = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.value

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.value += seconds


def attached_session(*, status=200, content_type="text/html", body="FM", clock=None):
    from email.message import Message
    config = FmkoreaBrowserConfig(Path("unused-profile"), Path("unused-chrome.exe"))
    session = FmkoreaChromeSession(
        config,
        monotonic=clock.monotonic if clock else time.monotonic,
        sleep=clock.sleep if clock else time.sleep,
    )
    headers = Message()
    headers["Content-Type"] = content_type
    session._documents = Mock(port=12345)
    session._documents.read.return_value = status, headers, body.encode(), False
    return session


class FmkoreaBrowserConfigTests(unittest.TestCase):
    def test_defaults_support_hosted_linux_chrome_and_ten_second_spacing(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            chrome = Path(temp_dir) / "chrome"
            chrome.touch()
            with patch.dict(
                os.environ,
                {
                    "TC_FMKOREA_CHROME_PATH": str(chrome),
                    "TC_FMKOREA_PROFILE_DIR": str(Path(temp_dir) / "profile"),
                },
                clear=True,
            ):
                config = FmkoreaBrowserConfig.from_env()

        self.assertEqual(config.min_navigation_interval_seconds, 10.0)
        self.assertEqual(config.cdp_port, 0)
        self.assertIn(Path("/usr/bin/google-chrome"), CHROME_EXECUTABLE_CANDIDATES)

    def test_env_config_uses_explicit_dedicated_paths_and_bounds(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            chrome = root / "chrome.exe"
            chrome.touch()
            profile = root / "fm-profile"
            with patch.dict(
                os.environ,
                {
                    "TC_FMKOREA_CHROME_PATH": str(chrome),
                    "TC_FMKOREA_PROFILE_DIR": str(profile),
                    "TC_FMKOREA_CDP_PORT": "40123",
                    "TC_FMKOREA_STARTUP_TIMEOUT_SECONDS": "12.5",
                    "TC_FMKOREA_REQUEST_INTERVAL_SECONDS": "21",
                },
                clear=False,
            ):
                config = FmkoreaBrowserConfig.from_env()

        self.assertEqual(config.profile_dir, profile.resolve())
        self.assertEqual(config.chrome_executable_path, chrome.resolve())
        self.assertEqual(config.cdp_port, 40123)
        self.assertEqual(config.startup_timeout_seconds, 12.5)
        self.assertEqual(config.min_navigation_interval_seconds, 21.0)
        self.assertEqual(config.cdp_endpoint, "http://127.0.0.1:40123")

    def test_invalid_port_fails_before_browser_start(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            chrome = Path(temp_dir) / "chrome.exe"
            chrome.touch()
            with patch.dict(
                os.environ,
                {
                    "TC_FMKOREA_CHROME_PATH": str(chrome),
                    "TC_FMKOREA_CDP_PORT": "80",
                },
                clear=False,
            ):
                with self.assertRaisesRegex(ValueError, "between 1024 and 65535"):
                    FmkoreaBrowserConfig.from_env()


class DedicatedProfileTests(unittest.TestCase):
    def test_new_profile_gets_ownership_marker(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            profile = Path(temp_dir) / "profile"
            prepared = prepare_dedicated_profile(profile)
            marker = prepared / PROFILE_MARKER_NAME
            self.assertEqual(marker.read_text(encoding="utf-8"), PROFILE_MARKER_CONTENT)

    def test_nonempty_unmarked_directory_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            profile = Path(temp_dir) / "profile"
            profile.mkdir()
            (profile / "Preferences").write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(
                FmkoreaBrowserStartupError,
                "non-empty unmarked Chrome profile",
            ):
                prepare_dedicated_profile(profile)

    def test_normal_personal_chrome_profile_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            local_app_data = Path(temp_dir)
            personal = local_app_data / "Google" / "Chrome" / "User Data" / "Default"
            with patch.dict(
                os.environ,
                {"LOCALAPPDATA": str(local_app_data)},
                clear=False,
            ):
                with self.assertRaisesRegex(
                    FmkoreaBrowserStartupError,
                    "normal Chrome User Data",
                ):
                    prepare_dedicated_profile(personal)

    def test_occupied_cdp_port_is_rejected(self) -> None:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        try:
            with self.assertRaisesRegex(FmkoreaBrowserStartupError, "cannot bind.*errno="):
                assert_cdp_port_available(port)
        finally:
            listener.close()

    def test_tcp_snapshot_handles_localized_non_utf8_headers(self) -> None:
        heading = "활성 연결".encode("cp949")
        output = heading + b"\r\n  TCP  127.0.0.1:39225  0.0.0.0:0  LISTENING  1234\r\n"
        output += b"  TCP  127.0.0.1:39226  0.0.0.0:0  LISTENING  9999\r\n"
        with patch("crawler.fmkorea_browser.os.name", "nt"), patch(
            "crawler.fmkorea_browser.subprocess.run",
            return_value=Mock(returncode=0, stdout=output),
        ) as process:
            self.assertEqual(describe_tcp_port(39225), "local=127.0.0.1:39225 state=LISTENING pid=1234")
            self.assertNotIn("text", process.call_args.kwargs)

    def test_tcp_diagnostic_failure_never_replaces_original_bind_error(self) -> None:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        try:
            with patch("crawler.fmkorea_browser.os.name", "nt"), patch(
                "crawler.fmkorea_browser.subprocess.run", return_value=Mock(returncode=1, stdout=None)
            ), self.assertRaisesRegex(FmkoreaBrowserStartupError, "cannot bind.*unavailable") as raised:
                assert_cdp_port_available(port)
            self.assertIsInstance(raised.exception.__cause__, OSError)
        finally:
            listener.close()

    def test_host_lock_rejects_a_second_session_until_release(self) -> None:
        # Exercise a real OS mutex without contending with the production runner.
        isolated_mutex = patch("crawler.fmkorea_browser.HOST_SESSION_MUTEX_NAME",
                               "Local\\TodayCommunity-test-" + uuid.uuid4().hex)
        isolated_mutex.start()
        self.addCleanup(isolated_mutex.stop)
        first = HostSessionLock()
        second = HostSessionLock()
        first.acquire()
        try:
            with self.assertRaisesRegex(
                FmkoreaBrowserStartupError,
                "already running",
            ):
                second.acquire()
        finally:
            first.release()

        third = HostSessionLock()
        third.acquire()
        third.release()


class FmkoreaChromeFetchTests(unittest.TestCase):
    URL = "https://www.fmkorea.com/index.php?mid=best"

    def test_origin_rejected_before_navigation(self):
        session = attached_session()
        with self.assertRaises(CrawlSourceError):
            session("https://example.com/", 5)
        session._documents.read.assert_not_called()

    def test_block_statuses_and_challenge_html_stop_immediately(self):
        for status in (401, 403, 429, 430):
            with self.subTest(status=status), self.assertRaisesRegex(CrawlBlockedError, f"HTTP {status}"):
                attached_session(status=status)(self.URL, 5)
        with self.assertRaisesRegex(CrawlBlockedError, "browser challenge"):
            attached_session(body='<script src="/cdn-cgi/challenge-platform/x"></script>')(self.URL, 5)

    def test_430_records_only_bounded_diagnostics(self):
        for value, expected in [("27000", 27000), ("-1", None), ("private", None), ("9" * 80, None)]:
            session = attached_session(status=430)
            session._documents.last_action = {"action": "search", "secret": 1}
            headers = session._documents.read.return_value[1]
            headers["Retry-After"] = value
            headers["Set-Cookie"] = "secret=private"
            with self.assertRaises(CrawlBlockedError) as blocked:
                session(self.URL, 5)
            evidence = {"http_status": 430, "challenge": False, "action": "search"}
            if expected is not None:
                evidence["retry_after_seconds"] = expected
            self.assertEqual(blocked.exception.block_response, evidence)

    def test_dedicated_wait_page_needs_both_status_and_worker_evidence(self):
        for status, challenge, expected in [(430, True, True), (430, False, False), (403, True, False)]:
            session = attached_session(status=status)
            session._documents.last_action = {"action": "navigate", "fm_wait_page": True}
            headers = session._documents.read.return_value[1]
            headers["Retry-After"] = "300"
            session._documents.read.return_value = status, headers, b"", challenge
            with self.assertRaises(CrawlBlockedError) as blocked:
                session(self.URL, 5)
            evidence = blocked.exception.block_response
            self.assertEqual(bool(evidence.get("fm_wait_page")), expected)
            self.assertEqual(evidence["retry_after_seconds"], 300)
            session._documents.read.assert_called_once()

    def test_unusable_documents(self):
        for status in (302, 404):
            with self.assertRaises(CrawlSourceError):
                attached_session(status=status)(self.URL, 5)
        with self.assertRaises(CrawlTransientError):
            attached_session(status=503)(self.URL, 5)
        with self.assertRaisesRegex(CrawlSourceError, "not HTML"):
            attached_session(content_type="application/json")(self.URL, 5)
        session = attached_session()
        session._documents.read.side_effect = TimeoutError()
        with self.assertRaises(CrawlTimeoutError):
            session(self.URL, 5)

    def test_shared_feed_spacing_and_cleanup(self):
        clock = FakeClock()
        with attached_session(clock=clock) as session:
            docs = session._documents
            self.assertEqual(session(self.URL, 30), "FM")
            session("https://www.fmkorea.com/index.php?mid=football_world", 30)
            self.assertEqual(clock.sleeps, [10.0])
            self.assertEqual(session.cdp_ports_used, [12345])
        docs.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
