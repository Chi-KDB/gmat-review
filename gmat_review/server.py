import base64
import binascii
import hashlib
import hmac
import html
import ipaddress
import json
import logging
import re
import secrets
import socket
import threading
import time
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from .ai_reviews import AIReviews
from .cards import Cards
from .db import AppError, ROOT, dumps
from .draft_data import boolean, object_value
from .drafts import Drafts
from .imports import Imports
from .ocr import MAX_BYTES


WEB = ROOT / "web"
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".png": "image/png",
}
RESOURCE = r"([A-Za-z0-9_-]{1,100})"
MAX_BODY = MAX_BYTES * 4 // 3 + 16_384
MAX_FORM_BODY = 512
LAN_COOKIE = "gmat_lan_session"
LAN_SESSION_TTL = 30 * 86400
LAN_RATE_WINDOW = 60
LAN_RATE_LIMIT = 5
LAN_PUBLIC_PATHS = {"/styles.css", "/paper-grain.svg", "/icon.svg", "/apple-touch-icon.png"}
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
LOOPBACK_IPS = {"127.0.0.1", "::1", "::ffff:127.0.0.1"}
CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
MDNS_HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$")
PIN_RE = re.compile(r"^[\x21-\x7e]{4,32}$")


def decode_image(raw):
    if raw is None:
        return None
    raw = object_value(raw, "截图")
    encoded = raw.get("contentBase64")
    if not isinstance(encoded, str) or len(encoded) > MAX_BYTES * 4 // 3 + 4:
        raise AppError("请选择不超过 24 MiB 的截图。")
    try:
        content = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as error:
        raise AppError("截图编码无效。") from error
    return raw.get("name"), content


def normalize_pin(raw):
    if not isinstance(raw, str):
        raise AppError("局域网访问口令须为 4 至 32 位可见字符（不含空格）。")
    value = raw.strip()
    if not PIN_RE.fullmatch(value):
        raise AppError("局域网访问口令须为 4 至 32 位可见字符（不含空格）。")
    return value


def parse_host_header(raw, default_port=80):
    text = (raw or "").strip()
    if not text or any(ch.isspace() or ch in "/\\@?" for ch in text):
        return None, None
    if text.startswith("["):
        end = text.find("]")
        if end < 2:
            return None, None
        host = text[1:end].lower()
        rest = text[end + 1:]
        if not rest:
            return host, default_port
        if not rest.startswith(":") or not rest[1:].isdigit():
            return None, None
        return host, int(rest[1:])
    if ":" in text:
        host, port_text = text.rsplit(":", 1)
        if not host or ":" in host or not port_text.isdigit():
            return None, None
        return host.lower(), int(port_text)
    return text.lower(), default_port


def is_allowed_lan_host(host):
    if not host:
        return False
    if host in LOOPBACK_HOSTS:
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return bool(MDNS_HOST_RE.fullmatch(host))
    return (
        addr.is_loopback
        or addr.is_private
        or addr.is_link_local
        or (addr.version == 4 and addr in CGNAT_NET)
    )


def lan_addresses():
    ips = []
    seen = set()
    for target in (("10.255.255.255", 1), ("192.0.2.1", 80)):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(target)
            ip = sock.getsockname()[0]
            if ip and not ip.startswith("127.") and ip not in seen:
                seen.add(ip)
                ips.append(ip)
        except OSError:
            pass
        finally:
            sock.close()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and ip not in seen:
                addr = ipaddress.ip_address(ip)
                if addr.is_private:
                    seen.add(ip)
                    ips.append(ip)
    except OSError:
        pass
    hostname = socket.gethostname().strip()
    mdns = hostname if hostname.lower().endswith(".local") and MDNS_HOST_RE.fullmatch(hostname.lower()) else ""
    return ips, mdns


class LanAuth:
    def __init__(self, db, pin=None):
        with db.connect(write=True) as conn:
            secret_row = conn.execute("SELECT value FROM settings WHERE key = 'lan_secret'").fetchone()
            if secret_row and secret_row["value"]:
                secret_hex = secret_row["value"]
            else:
                secret_hex = secrets.token_hex(32)
                conn.execute(
                    "INSERT INTO settings VALUES ('lan_secret', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (secret_hex,),
                )
            if pin is not None and str(pin).strip():
                chosen = normalize_pin(str(pin))
                conn.execute(
                    "INSERT INTO settings VALUES ('lan_pin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (chosen,),
                )
            else:
                pin_row = conn.execute("SELECT value FROM settings WHERE key = 'lan_pin'").fetchone()
                if pin_row and PIN_RE.fullmatch(pin_row["value"]):
                    chosen = pin_row["value"]
                else:
                    chosen = f"{secrets.randbelow(1_000_000):06d}"
                    conn.execute(
                        "INSERT INTO settings VALUES ('lan_pin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (chosen,),
                    )
        self.pin = chosen
        self._key = bytes.fromhex(secret_hex)
        self._pin_digest = hashlib.sha256(self.pin.encode("utf-8")).hexdigest()
        self._lock = threading.Lock()
        self._failures = {}

    def _sign(self, issued, nonce):
        message = f"{issued}:{nonce}:{self._pin_digest}".encode("utf-8")
        return hmac.new(self._key, message, "sha256").hexdigest()

    def issue_token(self):
        issued = int(time.time())
        nonce = secrets.token_hex(12)
        return f"{issued}.{nonce}.{self._sign(issued, nonce)}"

    def verify_token(self, token):
        if not isinstance(token, str):
            return False
        match = re.fullmatch(r"([0-9]{1,12})\.([0-9a-f]{24})\.([0-9a-f]{64})", token)
        if not match:
            return False
        issued_text, nonce, signature = match.groups()
        issued = int(issued_text)
        now = int(time.time())
        if issued > now + 300 or now - issued > LAN_SESSION_TTL:
            return False
        expected = self._sign(issued, nonce)
        return hmac.compare_digest(signature, expected)

    def check_pin(self, client_ip, candidate):
        now = time.monotonic()
        with self._lock:
            recent = [t for t in self._failures.get(client_ip, []) if now - t < LAN_RATE_WINDOW]
            if len(recent) >= LAN_RATE_LIMIT:
                self._failures[client_ip] = recent
                return False, True
            supplied = candidate.strip() if isinstance(candidate, str) else ""
            if PIN_RE.fullmatch(supplied) and hmac.compare_digest(supplied, self.pin):
                self._failures.pop(client_ip, None)
                return True, False
            recent.append(now)
            self._failures[client_ip] = recent
            return False, False


def render_lan_gate(numeric=True, error=""):
    mode_attr = ' inputmode="numeric"' if numeric else ""
    feedback_html = f'<p class="feedback danger" role="alert">{html.escape(error)}</p>' if error else ""
    body = f"""<!doctype html>
<html lang="zh-Hans">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="theme-color" content="#EDEBE6">
    <meta name="apple-mobile-web-app-capable" content="yes">
    <meta name="mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-status-bar-style" content="default">
    <meta name="apple-mobile-web-app-title" content="GMAT 错题本">
    <title>局域网访问 · GMAT 错题本</title>
    <link rel="icon" href="/icon.svg" type="image/svg+xml">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
    <link rel="stylesheet" href="/styles.css">
  </head>
  <body>
    <div class="paper-grain" aria-hidden="true"></div>
    <main class="lan-gate">
      <section class="lan-card" aria-labelledby="lan-title">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true"></span>
          <span class="brand-copy">
            <strong>GMAT 错题本</strong>
            <span class="brand-sub" aria-hidden="true">REVIEW ARCHIVE</span>
          </span>
        </div>
        <div class="lan-card-head">
          <span class="lan-badge">LAN ACCESS</span>
          <h1 id="lan-title">输入访问口令</h1>
          <p>验证一次后，本设备 30 天内可直接打开错题本与同步个人复盘。</p>
        </div>
        {feedback_html}
        <form class="form-stack" method="POST" action="/lan/unlock">
          <div class="field">
            <label class="field-label" for="lan-pin">局域网口令</label>
            <input id="lan-pin" name="pin" type="password" class="lan-pin-input" autocomplete="one-time-code" required autofocus{mode_attr}>
          </div>
          <button type="submit" class="button primary">进入错题本</button>
        </form>
        <p class="lan-hint">口令显示在 Mac 服务启动日志中。本机浏览器访问 localhost 无需口令。</p>
      </section>
    </main>
  </body>
</html>
"""
    return "text/html; charset=utf-8", body.encode("utf-8")


class App:
    def __init__(self, db):
        self.imports = Imports(db)
        self.drafts = Drafts(db)
        self.cards = Cards(db)
        self.ai = AIReviews(db)
        self.routes = [
            ("GET", r"/api/ai", lambda _q, _b: self.ai.settings()),
            ("PUT", r"/api/ai", lambda _q, b: self.ai.settings(b)),
            ("GET", rf"/api/cards/{RESOURCE}/ai", lambda _q, _b, key: self.ai.card(key)),
            ("POST", rf"/api/cards/{RESOURCE}/ai", lambda _q, _b, key: self.ai.card(key, generate=True)),
            ("GET", r"/api/settings", lambda _q, _b: {"inbox": str(self.imports.inbox())}),
            ("PUT", r"/api/settings", lambda _q, b: self.imports.set_inbox(b.get("inbox"))),
            ("GET", r"/api/imports", lambda _q, _b: {"items": self.imports.all()}),
            ("POST", r"/api/imports/sync", self._sync),
            ("POST", r"/api/imports/upload", self._upload),
            ("GET", rf"/api/imports/{RESOURCE}", lambda _q, _b, key: self.imports.info(key)),
            ("GET", rf"/api/imports/{RESOURCE}/files/([a-f0-9]{{64}})", lambda _q, _b, key, sha: self.imports.raw_file(key, sha)),
            ("POST", rf"/api/imports/{RESOURCE}/retry", lambda _q, b, key: self.imports.retry(key, decode_image(b.get("replacement")))),
            ("POST", rf"/api/imports/{RESOURCE}/drafts", lambda _q, b, key: self.drafts.manual(key, b)),
            ("POST", r"/api/drafts", lambda _q, b: self.drafts.from_agent(b)),
            ("GET", rf"/api/drafts/{RESOURCE}", lambda _q, _b, key: self.drafts.get(key)),
            ("PUT", rf"/api/drafts/{RESOURCE}", lambda _q, b, key: self.drafts.save(key, b)),
            ("POST", rf"/api/drafts/{RESOURCE}/publish", lambda _q, b, key: self.drafts.publish(key, b)),
            ("POST", rf"/api/drafts/{RESOURCE}/crop", lambda _q, b, key: self.drafts.crop(key, b)),
            ("GET", rf"/api/drafts/{RESOURCE}/figures/{RESOURCE}", lambda _q, _b, key, fig: (
                "image/png", self.drafts.preview_figure(key, fig)
            )),
            ("GET", r"/api/home", lambda q, _b: self.cards.dashboard(q.get("scope", "personal"))),
            ("GET", r"/api/library", self._library),
            ("GET", r"/api/queue", lambda q, _b: self.cards.queue(
                q.get("scope", "personal"), q.get("subject", ""), include_rc=q.get("includeRc") == "1",
                include_subjects=q.get("includeSubjects") == "1",
            )),
            ("GET", rf"/api/cards/{RESOURCE}/front", lambda _q, _b, key: self.cards.front(key)),
            ("POST", rf"/api/cards/{RESOURCE}/submit", lambda _q, b, key: self.cards.submit(key, b)),
            ("GET", rf"/api/cards/{RESOURCE}/explanation", lambda _q, _b, key: self.cards.explanation(key)),
            ("GET", rf"/api/cards/{RESOURCE}/notes", lambda _q, _b, key: self.cards.notes(key)),
            ("PUT", rf"/api/cards/{RESOURCE}/notes", lambda _q, b, key: self.cards.save_notes(key, b)),
            ("PATCH", rf"/api/attempts/{RESOURCE}", lambda _q, b, key: self.cards.rate(key, b)),
            ("GET", rf"/api/figures/{RESOURCE}", lambda _q, _b, fig: ("image/png", self.cards.figure(fig))),
        ]

    def _sync(self, _query, body):
        return self.imports.scan(sample=boolean(body.get("sample", False), "导入示例"))

    def _upload(self, _query, body):
        name, content = decode_image(body)
        import_id, duplicate = self.imports.upload(
            name, content, body.get("subject", ""), sample=boolean(body.get("sample", False), "导入示例"),
        )
        item = self.imports.info(import_id)
        item.pop("rawText", None)
        issues = [item["error"]] if item["error"] else [issue for draft in item["drafts"] for issue in draft["issues"]]
        return {"item": item, "duplicate": duplicate or item["status"] == "duplicate", "issues": issues[:1]}

    def _library(self, query, _body):
        return {"items": self.cards.library(
            query.get("scope", "personal"), query.get("subject", ""), query.get("topic", ""), query.get("error", ""),
            searchable=query.get("searchable") == "1", include_activity=query.get("activity") == "1",
        )}

    def request(self, method, target, body):
        parsed = urlsplit(target)
        path = parsed.path
        query = {key: values[-1] for key, values in parse_qs(parsed.query, keep_blank_values=True, max_num_fields=20).items()}
        if path.startswith("/api/"):
            for verb, pattern, handler in self.routes:
                match = re.fullmatch(pattern, path)
                if verb == method and match:
                    result = handler(query, body, *match.groups())
                    if method == "POST":
                        self.ai.wake.set()
                    return result
            raise AppError("找不到该接口。", 404)
        relative = "index.html" if path == "/" else path.removeprefix("/")
        filename = WEB / relative
        if method == "GET" and re.fullmatch(r"(?:vendor/)?[A-Za-z0-9_.-]+", relative) and filename.is_file():
            mime = STATIC_TYPES.get(filename.suffix)
            if mime:
                return mime, filename.read_bytes()
        raise AppError("找不到该页面。", 404)


class Handler(BaseHTTPRequestHandler):
    server_version = "GMATReview/1.0"

    def log_message(self, *_args):
        pass

    def _check_access(self):
        port = self.server.server_port
        raw_host = (self.headers.get("Host") or "").strip()
        host, req_port = parse_host_header(raw_host, default_port=80)
        if not host or req_port != port:
            raise AppError("请从本机应用地址访问。", 403)
        lan_enabled = self.server.lan_auth is not None
        if lan_enabled:
            if not is_allowed_lan_host(host):
                raise AppError("仅允许本机或局域网地址访问。", 403)
        elif host not in {"localhost", "127.0.0.1"}:
            raise AppError("请从本机应用地址访问。", 403)
        origin = self.headers.get("Origin")
        if origin and origin != f"http://{raw_host}":
            raise AppError("请从本机应用地址访问。", 403)
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            # Top-level links may open the workspace. Subrequests require a local origin.
            if not (self.command == "GET" and self.path in {"/", "/index.html"} and self.headers.get("Sec-Fetch-Mode") == "navigate"):
                raise AppError("此请求需由本机页面发起。", 403)
        client_ip = self.client_address[0] if self.client_address else ""
        return host in LOOPBACK_HOSTS and client_ip in LOOPBACK_IPS

    def _cookie_token(self):
        raw = self.headers.get("Cookie")
        if not raw:
            return ""
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except CookieError:
            return ""
        morsel = jar.get(LAN_COOKIE)
        return morsel.value if morsel else ""

    def _read_form(self):
        if self.headers.get_content_type() != "application/x-www-form-urlencoded":
            raise AppError("表单请求格式无效。", 415)
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError as error:
            raise AppError("请求大小无效。", 400) from error
        if not 0 < size <= MAX_FORM_BODY:
            raise AppError("请求为空或过大。", 413)
        raw = self.rfile.read(size).decode("utf-8", errors="strict")
        return {k: v[-1] for k, v in parse_qs(raw, keep_blank_values=True, max_num_fields=8).items()}

    def _read_body(self):
        if self.command == "GET":
            return {}
        if self.headers.get_content_type() != "application/json":
            raise AppError("请求须使用 application/json。", 415)
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError as error:
            raise AppError("请求大小无效。", 400) from error
        if not 0 < size <= MAX_BODY:
            raise AppError("请求为空或过大。", 413)
        return object_value(json.loads(self.rfile.read(size)), "请求")

    def _send(self, status, result, extra_headers=None, referrer_policy="no-referrer"):
        if isinstance(result, tuple):
            mime, content = result
        else:
            mime, content = "application/json; charset=utf-8", dumps(result).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(content)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", referrer_policy)
            self.send_header("Content-Security-Policy",
                             "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
                             "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            for name, value in (extra_headers or ()):
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(content)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle_lan_routes(self, path):
        auth = self.server.lan_auth
        if self.command == "POST" and path == "/lan/unlock":
            form = self._read_form()
            client_ip = self.client_address[0] if self.client_address else ""
            ok, locked = auth.check_pin(client_ip, form.get("pin", ""))
            if locked:
                self._send(429, render_lan_gate(auth.pin.isdigit(), "尝试次数过多，请 1 分钟后再试。"),
                           referrer_policy="same-origin")
                return True
            if not ok:
                self._send(401, render_lan_gate(auth.pin.isdigit(), "口令不正确，请重新输入。"),
                           referrer_policy="same-origin")
                return True
            cookie = f"{LAN_COOKIE}={auth.issue_token()}; HttpOnly; SameSite=Lax; Path=/; Max-Age={LAN_SESSION_TTL}"
            self._send(303, ("text/plain; charset=utf-8", b""), [("Set-Cookie", cookie), ("Location", "/")])
            return True
        if self.command == "POST" and path == "/lan/logout":
            cookie = f"{LAN_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
            self._send(303, ("text/plain; charset=utf-8", b""), [("Set-Cookie", cookie), ("Location", "/")])
            return True
        return False

    def handle_request(self):
        try:
            is_loopback = self._check_access()
            path = urlsplit(self.path).path
            if self.command == "GET" and path == "/favicon.ico":
                self._send(204, ("image/x-icon", b""))
                return
            auth = self.server.lan_auth
            if auth is not None:
                if self._handle_lan_routes(path):
                    return
                if not is_loopback and not (self.command == "GET" and path in LAN_PUBLIC_PATHS):
                    if not auth.verify_token(self._cookie_token()):
                        if path.startswith("/api/"):
                            self._send(401, {"error": "请先在页面输入局域网访问口令。", "authRequired": True})
                        elif self.command == "GET" and path in {"/", "/index.html"}:
                            self._send(200, render_lan_gate(auth.pin.isdigit()), referrer_policy="same-origin")
                        else:
                            self._send(401, {"error": "请先输入局域网访问口令。", "authRequired": True})
                        return
            result = self.server.app.request(self.command, self.path, self._read_body())
        except AppError as error:
            self._send(error.status, {"error": str(error), **error.details})
        except (ValueError, UnicodeError):
            self._send(400, {"error": "请求格式无效。"})
        except Exception:
            logging.exception("Local request failed")
            self._send(500, {"error": "本地服务出错。请查看启动终端后重试。"})
        else:
            self._send(200, result)

    do_GET = do_POST = do_PUT = do_PATCH = handle_request


class LocalServer(ThreadingHTTPServer):
    def server_close(self):
        if hasattr(self, "app"):
            self.app.ai.close()
        super().server_close()


def make_server(db, port=8765, lan=False, pin=None):
    bind_host = "0.0.0.0" if lan else "127.0.0.1"
    # Acquire the port before persisting a new PIN or changing existing sessions.
    server = LocalServer((bind_host, port), Handler)
    try:
        server.app = App(db)
        server.lan_auth = LanAuth(db, pin=pin) if lan else None
        threading.Thread(target=server.app.ai.run, name="ai-reviews", daemon=True).start()
    except BaseException:
        server.server_close()
        raise
    return server
