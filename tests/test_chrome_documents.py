"""Offline contracts. Set TC_TEST_LOCAL_CHROME=1 to exercise installed Chrome."""
import gzip
import os
import threading
import time
import unittest
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from crawler import chrome_documents as chrome
from crawler.fmkorea_browser import FmkoreaBrowserConfig, FmkoreaChromeSession
from crawler.jobs.scan_new_posts import CrawlBlockedError, CrawlSourceError, fetch_html
from crawler.targets import get_target


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, TC_DOCUMENT_TRANSPORT="cdp"))

    def test_cli_defaults_to_shared_engine_only_in_private_checkout(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(chrome, "BRIDGE") as worker:
            worker.is_file.return_value = True
            chrome.configure_cli()
            self.assertTrue(chrome.enabled())
            os.environ["TC_DOCUMENT_TRANSPORT"] = "legacy"
            chrome.configure_cli()
            self.assertFalse(chrome.enabled())
        with patch.dict(os.environ, {}, clear=True), patch.object(chrome, "BRIDGE", Path("absent/scripts/raw_cdp.cjs")):
            chrome.configure_cli()
            self.assertFalse(chrome.enabled())

    def test_invalid_engine_and_url_are_rejected_before_launch(self):
        with patch.dict(os.environ, TC_RAW_CDP_DIR="relative"), patch("subprocess.Popen") as start:
            with self.assertRaises(chrome.ChromeError):
                chrome.engine_dir()
            with chrome.DocumentPage() as doc:
                for url in ("http://example.com", "https://person@example.com/", "https://example.com:8888/"):
                    with self.assertRaises(chrome.ChromeError):
                        doc.read(url, deadline=time.monotonic() + 3, limit=10)
            start.assert_not_called()

    def test_lazy_scope_reused_then_closed_on_error(self):
        closed = []
        with self.assertRaises(RuntimeError), chrome.document_session():
            session = chrome._active.get()
            session._stack.callback(closed.append, True)
            with chrome.document_session():
                self.assertIs(chrome._active.get(), session)
                self.assertIsNone(session.process)
                raise RuntimeError()
        self.assertIsNone(chrome._active.get())
        self.assertEqual(closed, [True])

    def test_no_implicit_fallback_or_unapproved_list(self):
        with patch("urllib.request.urlopen") as legacy, patch.object(chrome, "open_document") as read:
            read.side_effect = chrome.ChromeError("closed")
            for url in ("https://example.com/", "https://gall.dcinside.com/mgallery/board/lists/?id=other",
                        get_target("dcinside-ai-utilize").page_url(1)):
                with self.assertRaises(CrawlSourceError):
                    fetch_html(url)
            read.assert_called_once()
            legacy.assert_not_called()

    def test_fm_preserves_shared_pacing_and_handles_challenge(self):
        session = FmkoreaChromeSession(FmkoreaBrowserConfig(Path("unused"), Path("unused")),
                                       sleep=Mock(), monotonic=lambda: 100)
        url = get_target("fmkorea-bayern-board").page_url(1)
        headers = Message()
        headers["Content-Type"] = "text/html"
        session._documents = Mock(port=41315)
        session._documents.read.side_effect = [(200, headers, b"ok", False), (200, headers, b"", True)]
        self.assertEqual(session(url, 30), "ok")
        with self.assertRaises(CrawlBlockedError):
            session(url, 30)
        session._sleep.assert_called_once_with(10)
        self.assertEqual(session._documents.read.call_count, 2)


@unittest.skipUnless(os.getenv("TC_TEST_LOCAL_CHROME") == "1", "requires installed Google Chrome")
class LocalChromeTests(unittest.TestCase):
    def test_only_authorized_document_reaches_loopback(self):

        seen = []
        html = ('<a href="/article">article</a><form action="/search.php">'
                '<input type="hidden" name="mid" value="best">'
                '<input type="hidden" name="ds" value="00000000000000000000000000000000">'
                '<input type="hidden" name="category"><input type="hidden" name="listStyle" value="webzine">'
                '<button type="submit">submit</button><input name="search_keyword">'
                '<select name="search_target"><option selected value="title_content">본문</option></select></form>'
                '<form action="./"><input type="hidden" name="search_keyword"><button>다음</button></form>'
                '<title>제목</title><p>테스트</p><p hidden>숨김</p><script src="/script"></script>'
                '<iframe src="/frame"></iframe><img src="/img"><link rel="stylesheet" href="/style">').encode()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append((self.path, self.headers.get("Cookie")))
                self.send_response({"/redirect": 302, "/block": 429}.get(self.path, 200))
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Set-Cookie", "secret=private")
                self.send_header("Content-Encoding", "gzip")
                if self.path == "/redirect":
                    self.send_header("Location", "/other")
                if self.path == "/challenge":
                    self.send_header("CF-Mitigated", "challenge")
                self.end_headers()
                if self.path == "/slow":
                    time.sleep(1.5)
                    return
                self.wfile.write(gzip.compress(html))

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"
        with chrome.DocumentPage() as doc:
            def read(path, limit=2048, render=False):
                return doc.read(base + path, deadline=time.monotonic() + 5, limit=limit, render=render)

            self.assertEqual(read("/html", render=True)[2], html)
            self.assertEqual(doc.snapshot["title"], "제목")
            visible = [r[2] for r in doc.snapshot["rows"] if r[1] == "#text"]
            self.assertIn("테스트", visible)
            self.assertNotIn("숨김", visible)
            self.assertEqual(doc.last_action["action"], "navigate")
            worker = doc.process
            read("/article")
            self.assertEqual(doc.last_action["action"], "click")
            self.assertGreater(doc.last_action["moves"], 0)
            self.assertGreater(doc.last_action["mouse"], 2)
            read("/search.php?mid=best&search_keyword=%EB%AE%8C%ED%97%A8&search_target=title_content")
            self.assertEqual(doc.last_action["action"], "search")
            self.assertEqual(doc.last_action["text"], 1)
            self.assertGreater(doc.last_action["moves"], 1)
            self.assertGreater(doc.last_action["mouse"], 4)
            self.assertIs(worker, doc.process)
            # The selected search scope differs. Never submit a wider query.
            read("/search.php?mid=best&search_keyword=test&search_target=title")
            self.assertEqual(doc.last_action["action"], "navigate")
            self.assertEqual(doc.last_action["text"], 0)
            self.assertEqual(read("/large", 12)[2], html[:13])
            self.assertEqual(read("/redirect")[0], 302)
            self.assertEqual(read("/block")[0], 429)
            status, headers, data, challenge = read("/challenge")
            self.assertEqual((status, data, challenge), (200, b"", True))
            self.assertNotIn("set-cookie", headers)
            with self.assertRaises(TimeoutError):
                doc.read(base + "/slow", deadline=time.monotonic() + 0.5, limit=1)
            self.assertIsNotNone(worker.poll())
            self.assertEqual(read("/next").data, html)
            fresh = doc.process
            profile = Path(doc._profile)
        self.assertIsNotNone(fresh.poll())
        self.assertFalse(profile.exists())
        self.assertEqual(seen, [(p, None) for p in (
            "/html", "/article", "/search.php?mid=best&ds=00000000000000000000000000000000&category=&listStyle=webzine"
            "&search_keyword=%EB%AE%8C%ED%97%A8&search_target=title_content",
            "/search.php?mid=best&search_keyword=test&search_target=title", "/large",
            "/redirect", "/block", "/challenge", "/slow", "/next",
        )])

    def test_fm_session_only_survives_successful_pages_in_one_sweep(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append(self.headers.get("Cookie"))
                self.send_response(430 if self.path == "/block" else 200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Set-Cookie", "session=fixture; Path=/; HttpOnly")
                self.end_headers()
                self.wfile.write(b'<a href="/next">next</a>')

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"
        for paths in (("/", "/next", "/block", "/reset"), ("/",)):
            with chrome.DocumentPage(fm_session=True) as doc:
                for path in paths:
                    response = doc.read(base + path, deadline=time.monotonic() + 8, limit=2048)
                    self.assertNotIn("set-cookie", response.headers)
                    self.assertEqual(response.status, 430 if path == "/block" else 200)
        self.assertEqual(seen, [None, "session=fixture", "session=fixture", None, None])

    def test_fm_wait_notice_is_scoped_and_never_exported(self):
        seen = []
        body = ("<title>에펨코리아 보안 시스템</title>잠시 기다리면 사이트에 자동으로 접속됩니다."
                "<p>PRIVATE</p>").encode()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append(self.path)
                self.send_response(430)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Retry-After", "300")
                if self.path == "/cf":
                    self.send_header("CF-Mitigated", "challenge")
                self.end_headers()
                self.wfile.write({
                    "/other": b"<title>Maintenance</title>",
                    "/captcha": body + b'<div id="captcha"></div>',
                    "/limit": body + b"a" * 65536,
                }.get(self.path, body))

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"
        paths = ["/wait", "/other", "/captcha", "/cf", "/limit"]
        with chrome.DocumentPage(fm_session=True) as doc:
            for path in paths:
                response = doc.read(base + path, deadline=time.monotonic() + 8, limit=100000)
                self.assertEqual((response.status, response.data), (430, b""))
                self.assertEqual(response.headers["Retry-After"], "300")
                self.assertEqual(response.challenge, path in ("/wait", "/cf", "/captcha"))
                self.assertEqual(bool(doc.last_action.get("fm_wait_page")), path == "/wait")
        with chrome.DocumentPage() as doc:
            response = doc.read(base + "/wait", deadline=time.monotonic() + 8, limit=100000)
            self.assertFalse(response.challenge)
            self.assertNotIn("fm_wait_page", doc.last_action)
        self.assertEqual(seen, paths + ["/wait"])

    def test_no_browser_credentials_or_node_injection(self):
        with patch.dict(os.environ, TC_CF_API_TOKEN="secret", NODE_OPTIONS="test", OPENAI_API_KEY="key"):
            env = chrome._child_environment()
            self.assertFalse({"TC_CF_API_TOKEN", "OPENAI_API_KEY", "NODE_OPTIONS"} & env.keys())
