import http.client
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

from gmat_review.__main__ import parser, run
from gmat_review.db import AppError, Database
from gmat_review.server import (
    LAN_COOKIE,
    LanAuth,
    LocalServer,
    is_allowed_lan_host,
    make_server,
    normalize_pin,
    parse_host_header,
)


class LanAccess(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.temp.name) / "lan.sqlite3"
        self.server = None
        self.thread = None

    def tearDown(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
        if self.thread is not None:
            self.thread.join(timeout=3)
        self.temp.cleanup()

    def start_server(self, *, lan=True, pin="246810"):
        # Simulate the phone via its Host header. Never listen on an external interface.
        def bind_loopback(address, handler):
            self.assertEqual(address[0], "0.0.0.0" if lan else "127.0.0.1")
            return LocalServer(("127.0.0.1", address[1]), handler)

        with patch("gmat_review.server.LocalServer", bind_loopback):
            self.server = make_server(Database(self.db_path), 0, lan=lan, pin=pin)
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self.server.server_port

    def raw_request(self, method, path, *, host=None, headers=None, body=None):
        port = self.server.server_port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        req_headers = {"Host": host or f"localhost:{port}"}
        if headers:
            req_headers.update(headers)
        try:
            conn.request(method, path, body=body, headers=req_headers)
            resp = conn.getresponse()
            data = resp.read()
            return resp.status, dict(resp.getheaders()), data
        finally:
            conn.close()

    def test_host_and_pin_validation(self):
        self.assertEqual(parse_host_header("192.168.10.101:8765"), ("192.168.10.101", 8765))
        self.assertEqual(parse_host_header("[::1]:8765"), ("::1", 8765))
        self.assertEqual(parse_host_header("MacBook.local:8765"), ("macbook.local", 8765))
        self.assertEqual(parse_host_header("evil.com/foo:8765"), (None, None))

        self.assertTrue(is_allowed_lan_host("localhost"))
        self.assertTrue(is_allowed_lan_host("127.0.0.1"))
        self.assertTrue(is_allowed_lan_host("192.168.10.101"))
        self.assertTrue(is_allowed_lan_host("10.0.0.8"))
        self.assertTrue(is_allowed_lan_host("172.16.4.2"))
        self.assertTrue(is_allowed_lan_host("100.64.1.2"))
        self.assertTrue(is_allowed_lan_host("macbook-neo.local"))

        self.assertFalse(is_allowed_lan_host("example.com"))
        self.assertFalse(is_allowed_lan_host("8.8.8.8"))
        self.assertFalse(is_allowed_lan_host("sub.domain.local"))

        self.assertEqual(normalize_pin(" 123456 "), "123456")
        with self.assertRaises(AppError):
            normalize_pin("123")
        with self.assertRaises(AppError):
            normalize_pin("12 34")

    def test_local_mode_still_blocks_lan_host(self):
        port = self.start_server(lan=False, pin=None)
        status, _, _ = self.raw_request("GET", "/api/home", host=f"192.168.10.101:{port}")
        self.assertEqual(status, 403)
        status, _, _ = self.raw_request("GET", "/api/home", host=f"localhost:{port}")
        self.assertEqual(status, 200)

    def test_cli_uses_environment_pin_only_in_lan_mode(self):
        db = Database(self.db_path)
        cli = parser()
        with patch.dict(os.environ, {"GMAT_LAN_PIN": "135790"}), \
                patch("gmat_review.__main__.make_server") as start, patch("builtins.print"):
            start.return_value.__enter__.return_value.lan_auth = None
            run(cli.parse_args(["serve"]), db)
            start.assert_called_once_with(db, 8765, lan=False, pin=None)
            with self.assertRaises(AppError):
                run(cli.parse_args(["serve", "--pin", "246810"]), db)
            run(cli.parse_args(["serve", "--lan"]), db)
            start.assert_called_with(db, 8765, lan=True, pin="135790")
            run(cli.parse_args(["serve", "--lan", "--pin", "246810"]), db)
            start.assert_called_with(db, 8765, lan=True, pin="246810")

    def test_failed_bind_preserves_pin_and_session(self):
        db = Database(self.db_path)
        token = LanAuth(db, pin="135790").issue_token()
        with patch("gmat_review.server.LocalServer", side_effect=OSError("port in use")):
            with self.assertRaises(OSError):
                make_server(db, 0, lan=True, pin="246810")
        auth = LanAuth(db)
        self.assertEqual(auth.pin, "135790")
        self.assertTrue(auth.verify_token(token))

    def test_invalid_pin_closes_socket(self):
        with patch("gmat_review.server.LocalServer") as start:
            with self.assertRaises(AppError):
                make_server(Database(self.db_path), 0, lan=True, pin="123")
            start.return_value.server_close.assert_called_once_with()

    def test_lan_mode_loopback_bypass_and_lan_auth_flow(self):
        port = self.start_server(lan=True, pin="246810")
        lan_host = f"192.168.10.101:{port}"

        # Localhost stays password-free.
        status, _, body = self.raw_request("GET", "/api/home", host=f"localhost:{port}")
        self.assertEqual(status, 200)
        self.assertIn("questionCount", json.loads(body))

        # External public host is rejected (DNS rebinding guard).
        status, _, _ = self.raw_request("GET", "/", host=f"evil.example:{port}")
        self.assertEqual(status, 403)

        # Unauthenticated LAN request gets the unlock gate on / and 401 on /api/* and /app.js.
        status, headers, gate_html = self.raw_request("GET", "/", host=lan_host)
        self.assertEqual(status, 200)
        self.assertIn("输入访问口令", gate_html.decode("utf-8"))
        self.assertIn("default-src 'none'", headers.get("Content-Security-Policy", ""))
        self.assertEqual(headers.get("Referrer-Policy"), "same-origin")

        status, _, _ = self.raw_request("GET", "/favicon.ico", host=lan_host)
        self.assertEqual(status, 204)

        # Origin: null must remain rejected on unlock POST.
        status, _, _ = self.raw_request(
            "POST", "/lan/unlock", host=lan_host,
            headers={"Content-Type": "application/x-www-form-urlencoded", "Origin": "null"},
            body=urlencode({"pin": "246810"}).encode("utf-8"),
        )
        self.assertEqual(status, 403)

        status, _, api_err = self.raw_request("GET", "/api/home", host=lan_host)
        self.assertEqual(status, 401)
        self.assertTrue(json.loads(api_err).get("authRequired"))

        status, _, _ = self.raw_request("GET", "/app.js", host=lan_host)
        self.assertEqual(status, 401)

        # Unlock gate assets remain accessible.
        for asset in ("/styles.css", "/paper-grain.svg", "/icon.svg", "/apple-touch-icon.png"):
            status, _, _ = self.raw_request("GET", asset, host=lan_host)
            self.assertEqual(status, 200, asset)

        # A phone keyboard may send full-width digits. Show a normal PIN error.
        for bad_pin in ("000000", "２４６８１０"):
            status, _, bad_html = self.raw_request(
                "POST", "/lan/unlock", host=lan_host,
                headers={"Content-Type": "application/x-www-form-urlencoded", "Origin": f"http://{lan_host}"},
                body=urlencode({"pin": bad_pin}).encode("utf-8"),
            )
            self.assertEqual(status, 401)
            self.assertIn("口令不正确", bad_html.decode("utf-8"))

        # Correct PIN sets HttpOnly SameSite=Lax cookie and redirects to /.
        good_form = urlencode({"pin": "246810"}).encode("utf-8")
        status, headers, _ = self.raw_request(
            "POST", "/lan/unlock", host=lan_host,
            headers={"Content-Type": "application/x-www-form-urlencoded", "Origin": f"http://{lan_host}"},
            body=good_form,
        )
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/")
        set_cookie = headers.get("Set-Cookie", "")
        self.assertIn(f"{LAN_COOKIE}=", set_cookie)
        self.assertIn("HttpOnly", set_cookie)
        self.assertIn("SameSite=Lax", set_cookie)
        cookie_pair = set_cookie.split(";", 1)[0]

        # Authenticated LAN client can load full app and APIs.
        status, _, index_html = self.raw_request("GET", "/", host=lan_host, headers={"Cookie": cookie_pair})
        self.assertEqual(status, 200)
        self.assertIn('<script type="module" src="/app.js"></script>', index_html.decode("utf-8"))

        status, _, home_body = self.raw_request("GET", "/api/home", host=lan_host, headers={"Cookie": cookie_pair})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(home_body)["questionCount"], 0)

        # Logout clears session.
        status, headers, _ = self.raw_request(
            "POST", "/lan/logout", host=lan_host,
            headers={"Cookie": cookie_pair, "Origin": f"http://{lan_host}"},
        )
        self.assertEqual(status, 303)
        self.assertIn("Max-Age=0", headers.get("Set-Cookie", ""))

    def test_pin_persistence_rotation_and_rate_limit(self):
        db = Database(self.db_path)
        auth1 = LanAuth(db)
        self.assertRegex(auth1.pin, r"^\d{6}$")
        token1 = auth1.issue_token()
        self.assertTrue(auth1.verify_token(token1))
        self.assertFalse(auth1.verify_token(token1[:-1] + "０"))
        self.assertFalse(auth1.verify_token("²" + token1[1:]))

        # Re-initializing without explicit pin preserves both pin and session validity.
        auth2 = LanAuth(db)
        self.assertEqual(auth2.pin, auth1.pin)
        self.assertTrue(auth2.verify_token(token1))

        # Rotating PIN immediately invalidates previous tokens.
        auth3 = LanAuth(db, pin="654321")
        self.assertEqual(auth3.pin, "654321")
        self.assertFalse(auth3.verify_token(token1))

        # 5 wrong attempts trigger rate lock on the 6th.
        for bad_pin in ("１１１１１１", "111111", "111111", "111111", "111111"):
            ok, locked = auth3.check_pin("192.168.10.55", bad_pin)
            self.assertFalse(ok)
            self.assertFalse(locked)
        ok, locked = auth3.check_pin("192.168.10.55", "654321")
        self.assertFalse(ok)
        self.assertTrue(locked)
        # Another IP is unaffected.
        ok, locked = auth3.check_pin("192.168.10.66", "654321")
        self.assertTrue(ok)
        self.assertFalse(locked)


if __name__ == "__main__":
    unittest.main()
