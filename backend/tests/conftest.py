import base64
import hashlib
import hmac
import os
import sys
import threading
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import pytest
from alembic.config import Config
from testcontainers.community.postgres import PostgresContainer

from alembic import command

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# Никогда не читаем developer DATABASE_URL из окружения/dotenv — только TEST_DATABASE_URL
_TEST_DB_PLACEHOLDER = "postgresql+asyncpg://postgres:postgres@127.0.0.1:5432/pettyconf_test_uninit"
os.environ["DATABASE_URL"] = os.environ.get("TEST_DATABASE_URL") or _TEST_DB_PLACEHOLDER

# Дефолтные тестовые S3-настройки на случай раннего импорта app.main (например test_app_version)
os.environ.setdefault("S3_ENDPOINT_URL", "http://127.0.0.1:19999")
os.environ.setdefault("S3_REGION", "garage")
os.environ.setdefault("S3_BUCKET", "pettyconf-chat")
os.environ.setdefault("S3_ACCESS_KEY_ID", "GK000000000000000000000001")
os.environ.setdefault(
    "S3_SECRET_ACCESS_KEY",
    "0000000000000000000000000000000000000000000000000000000000000001",
)
os.environ.setdefault("MEDIA_SERVER_URL", "")

TEST_S3_REGION = "garage"
TEST_S3_BUCKET = "pettyconf-chat"
TEST_S3_ACCESS_KEY = "GK000000000000000000000001"
TEST_S3_SECRET_KEY = "0000000000000000000000000000000000000000000000000000000000000001"


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "garage_integration: интеграционные тесты против реального Garage S3",
    )


@dataclass
class S3StoredObject:
    data: bytes
    content_type: str = "application/octet-stream"
    etag: str = ""


@dataclass
class S3RecordedRequest:
    method: str
    path: str
    query: str
    headers: dict[str, str]
    body: bytes


@dataclass
class InProcessS3State:
    region: str = TEST_S3_REGION
    access_key: str = TEST_S3_ACCESS_KEY
    secret_key: str = TEST_S3_SECRET_KEY
    buckets: set[str] = field(default_factory=lambda: {TEST_S3_BUCKET})
    objects: dict[tuple[str, str], S3StoredObject] = field(default_factory=dict)
    requests: list[S3RecordedRequest] = field(default_factory=list)
    fail_queue: list[tuple[str, int, bytes]] = field(default_factory=list)
    delete_error_keys: set[str] = field(default_factory=set)
    on_put: object = None
    lock: threading.Lock = field(default_factory=threading.Lock)

    def reset(self):
        with self.lock:
            self.buckets = {TEST_S3_BUCKET}
            self.objects.clear()
            self.requests.clear()
            self.fail_queue.clear()
            self.delete_error_keys.clear()
            self.on_put = None

    def fail_next(self, method: str, status: int = 500, body: bytes | None = None):
        with self.lock:
            payload = body or b"<Error><Code>InternalError</Code><Message>Injected</Message></Error>"
            self.fail_queue.append((method.upper(), status, payload))

    def keys_for_prefix(self, prefix: str, bucket: str = TEST_S3_BUCKET) -> list[str]:
        with self.lock:
            return sorted(k for (b, k) in self.objects if b == bucket and k.startswith(prefix))


def _sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _verify_sigv4(
    *,
    method: str,
    raw_path: str,
    raw_query: str,
    headers: dict[str, str],
    body: bytes,
    access_key: str,
    secret_key: str,
    region: str,
) -> tuple[bool, str]:
    auth = headers.get("authorization", "")
    if not auth.startswith("AWS4-HMAC-SHA256 "):
        return False, "Missing or invalid Authorization scheme"

    parts: dict[str, str] = {}
    for item in auth[len("AWS4-HMAC-SHA256 ") :].split(","):
        item = item.strip()
        if "=" in item:
            k, v = item.split("=", 1)
            parts[k.strip()] = v.strip()

    credential = parts.get("Credential", "")
    signed_headers_raw = parts.get("SignedHeaders", "")
    signature = parts.get("Signature", "")
    cred_parts = credential.split("/")
    if len(cred_parts) != 5:
        return False, "Malformed Credential"

    req_ak, date_stamp, req_region, service, terminator = cred_parts
    if req_ak != access_key or req_region != region or service != "s3" or terminator != "aws4_request":
        return False, "Invalid Credential scope or AccessKeyId"

    amz_date = headers.get("x-amz-date", "")
    if not amz_date.startswith(date_stamp) or len(amz_date) != 16:
        return False, "Invalid x-amz-date"

    payload_hash = headers.get("x-amz-content-sha256", "")
    expected_hash = hashlib.sha256(body).hexdigest()
    if payload_hash != expected_hash:
        return False, "Payload SHA256 mismatch"

    canonical_uri = quote(unquote(raw_path), safe="/-_.~") or "/"
    query_pairs: list[tuple[str, str]] = []
    if raw_query:
        for seg in raw_query.split("&"):
            if "=" in seg:
                k, v = seg.split("=", 1)
                query_pairs.append((unquote(k), unquote(v)))
            elif seg:
                query_pairs.append((unquote(seg), ""))
    query_pairs.sort(key=lambda kv: (kv[0], kv[1]))
    canonical_query = "&".join(
        f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in query_pairs
    )

    signed_headers = [h.strip().lower() for h in signed_headers_raw.split(";") if h.strip()]
    if "host" not in signed_headers or "x-amz-date" not in signed_headers:
        return False, "host and x-amz-date must be signed"

    canonical_headers = "".join(
        f"{h}:{' '.join(headers.get(h, '').strip().split())}\n" for h in signed_headers
    )
    signed_headers_str = ";".join(signed_headers)
    canonical_request = (
        f"{method}\n{canonical_uri}\n{canonical_query}\n"
        f"{canonical_headers}\n{signed_headers_str}\n{payload_hash}"
    )
    canonical_hash = hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
    scope = f"{date_stamp}/{region}/s3/aws4_request"
    string_to_sign = f"AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{canonical_hash}"

    k_date = _sign(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    k_region = _sign(k_date, region)
    k_service = _sign(k_region, "s3")
    k_signing = _sign(k_service, "aws4_request")
    expected_sig = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    if not hmac.compare_digest(expected_sig, signature):
        return False, "SignatureDoesNotMatch"
    return True, ""


def _xml_escape(val: str) -> str:
    return (
        val.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


class InProcessS3Server:
    def __init__(self):
        self.state = InProcessS3State()
        state = self.state

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format, *args):
                return

            def _send(self, status: int, body: bytes = b"", headers: dict[str, str] | None = None):
                self.send_response(status)
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                if body and self.command != "HEAD":
                    self.wfile.write(body)

            def _handle(self):
                length = int(self.headers.get("Content-Length") or "0")
                body = self.rfile.read(length) if length > 0 else b""
                norm_headers = {k.lower(): v for k, v in self.headers.items()}
                parsed = urlparse(self.path)

                with state.lock:
                    state.requests.append(
                        S3RecordedRequest(
                            method=self.command,
                            path=parsed.path,
                            query=parsed.query,
                            headers=norm_headers,
                            body=body,
                        )
                    )

                ok, reason = _verify_sigv4(
                    method=self.command,
                    raw_path=parsed.path,
                    raw_query=parsed.query,
                    headers=norm_headers,
                    body=body,
                    access_key=state.access_key,
                    secret_key=state.secret_key,
                    region=state.region,
                )
                if not ok:
                    err = (
                        f"<Error><Code>SignatureDoesNotMatch</Code>"
                        f"<Message>{_xml_escape(reason)}</Message></Error>"
                    ).encode()
                    self._send(403, err, {"Content-Type": "application/xml"})
                    return

                injected = None
                with state.lock:
                    for idx, (m, st, payload) in enumerate(state.fail_queue):
                        if m in (self.command, "*"):
                            injected = (st, payload)
                            state.fail_queue.pop(idx)
                            break
                if injected is not None:
                    self._send(injected[0], injected[1], {"Content-Type": "application/xml"})
                    return

                path_parts = [unquote(p) for p in parsed.path.lstrip("/").split("/", 1)]
                bucket = path_parts[0] if path_parts and path_parts[0] else ""
                key = path_parts[1] if len(path_parts) > 1 else ""
                qs = parse_qs(parsed.query, keep_blank_values=True)

                if not bucket or bucket not in state.buckets:
                    self._send(
                        404,
                        b"<Error><Code>NoSuchBucket</Code></Error>",
                        {"Content-Type": "application/xml"},
                    )
                    return

                if self.command == "GET" and not key and qs.get("list-type") == ["2"]:
                    prefix = qs.get("prefix", [""])[0]
                    token = qs.get("continuation-token", [""])[0]
                    max_keys = int(qs.get("max-keys", ["1000"])[0])
                    with state.lock:
                        keys = sorted(
                            (k, obj)
                            for (b, k), obj in state.objects.items()
                            if b == bucket and k.startswith(prefix)
                        )
                    start = int(token) if token else 0
                    page = keys[start : start + max_keys]
                    is_truncated = start + max_keys < len(keys)
                    next_token = str(start + max_keys) if is_truncated else ""
                    contents = "".join(
                        f"<Contents><Key>{_xml_escape(k)}</Key><Size>{len(obj.data)}</Size></Contents>"
                        for k, obj in page
                    )
                    next_el = (
                        f"<NextContinuationToken>{_xml_escape(next_token)}</NextContinuationToken>"
                        if is_truncated
                        else ""
                    )
                    xml = (
                        '<?xml version="1.0" encoding="UTF-8"?>'
                        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                        f"<Name>{_xml_escape(bucket)}</Name>"
                        f"<Prefix>{_xml_escape(prefix)}</Prefix>"
                        f"<KeyCount>{len(page)}</KeyCount>"
                        f"<MaxKeys>{max_keys}</MaxKeys>"
                        f"<IsTruncated>{'true' if is_truncated else 'false'}</IsTruncated>"
                        f"{next_el}"
                        f"{contents}"
                        "</ListBucketResult>"
                    ).encode()
                    self._send(200, xml, {"Content-Type": "application/xml"})
                    return

                if self.command == "POST" and not key and "delete" in qs:
                    expected_md5 = base64.b64encode(hashlib.md5(body).digest()).decode("ascii")
                    if norm_headers.get("content-md5") != expected_md5:
                        self._send(
                            400,
                            b"<Error><Code>InvalidDigest</Code><Message>Content-MD5 mismatch</Message></Error>",
                            {"Content-Type": "application/xml"},
                        )
                        return
                    try:
                        root = ET.fromstring(body)
                    except ET.ParseError:
                        self._send(
                            400,
                            b"<Error><Code>MalformedXML</Code></Error>",
                            {"Content-Type": "application/xml"},
                        )
                        return

                    req_keys = [el.text or "" for el in root.findall(".//Object/Key")]
                    if len(req_keys) > 1000:
                        self._send(
                            400,
                            b"<Error><Code>MalformedXML</Code><Message>Too many keys</Message></Error>",
                            {"Content-Type": "application/xml"},
                        )
                        return

                    deleted_xml = []
                    error_xml = []
                    with state.lock:
                        for k in req_keys:
                            if k in state.delete_error_keys:
                                error_xml.append(
                                    f"<Error><Key>{_xml_escape(k)}</Key>"
                                    "<Code>AccessDenied</Code><Message>Injected delete error</Message></Error>"
                                )
                            else:
                                state.objects.pop((bucket, k), None)
                                deleted_xml.append(f"<Deleted><Key>{_xml_escape(k)}</Key></Deleted>")
                    xml = (
                        '<?xml version="1.0" encoding="UTF-8"?>'
                        '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                        f"{''.join(deleted_xml)}{''.join(error_xml)}"
                        "</DeleteResult>"
                    ).encode()
                    self._send(200, xml, {"Content-Type": "application/xml"})
                    return

                if not key:
                    self._send(400, b"<Error><Code>InvalidRequest</Code></Error>")
                    return

                if self.command == "PUT":
                    etag = f'"{hashlib.md5(body).hexdigest()}"'
                    ctype = norm_headers.get("content-type", "application/octet-stream")
                    with state.lock:
                        state.objects[(bucket, key)] = S3StoredObject(
                            data=body,
                            content_type=ctype,
                            etag=etag,
                        )
                        hook = state.on_put
                    if hook is not None:
                        hook(bucket, key, body)
                    self._send(200, b"", {"ETag": etag})
                    return

                if self.command == "GET":
                    with state.lock:
                        obj = state.objects.get((bucket, key))
                    if obj is None:
                        self._send(
                            404,
                            b"<Error><Code>NoSuchKey</Code></Error>",
                            {"Content-Type": "application/xml"},
                        )
                        return
                    self._send(
                        200,
                        obj.data,
                        {"Content-Type": obj.content_type, "ETag": obj.etag},
                    )
                    return

                if self.command == "DELETE":
                    with state.lock:
                        state.objects.pop((bucket, key), None)
                    self._send(204, b"")
                    return

                self._send(405, b"<Error><Code>MethodNotAllowed</Code></Error>")

            def do_GET(self):
                self._handle()

            def do_PUT(self):
                self._handle()

            def do_POST(self):
                self._handle()

            def do_DELETE(self):
                self._handle()

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    @property
    def endpoint_url(self) -> str:
        host, port = self._httpd.server_address
        return f"http://{host}:{port}"

    def start(self):
        self._thread.start()

    def stop(self):
        self._httpd.shutdown()
        self._httpd.server_close()

    def reset(self):
        self.state.reset()

    def fail_next(self, method: str, status: int = 500, body: bytes | None = None):
        self.state.fail_next(method, status, body)

    def keys_for_prefix(self, prefix: str, bucket: str = TEST_S3_BUCKET) -> list[str]:
        return self.state.keys_for_prefix(prefix, bucket=bucket)


def _sync_settings(**updates):
    cfg_mod = sys.modules.get("app.core.config")
    if cfg_mod is not None and hasattr(cfg_mod, "settings"):
        for key, value in updates.items():
            if hasattr(cfg_mod.settings, key):
                setattr(cfg_mod.settings, key, value)
    s3_mod = sys.modules.get("app.services.s3")
    if s3_mod is not None:
        getter = getattr(s3_mod, "get_s3_client", None)
        if hasattr(getter, "cache_clear"):
            getter.cache_clear()


@pytest.fixture(scope="session")
def mock_s3_server():
    server = InProcessS3Server()
    server.start()
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture(autouse=True)
def s3_env(request, mock_s3_server, monkeypatch):
    if "garage_integration" in request.keywords:
        yield
        return

    mock_s3_server.reset()
    env_updates = {
        "S3_ENDPOINT_URL": mock_s3_server.endpoint_url,
        "S3_REGION": TEST_S3_REGION,
        "S3_BUCKET": TEST_S3_BUCKET,
        "S3_ACCESS_KEY_ID": TEST_S3_ACCESS_KEY,
        "S3_SECRET_ACCESS_KEY": TEST_S3_SECRET_KEY,
        "MEDIA_SERVER_URL": "",
    }
    for key, value in env_updates.items():
        monkeypatch.setenv(key, value)

    _sync_settings(
        s3_endpoint_url=mock_s3_server.endpoint_url,
        s3_region=TEST_S3_REGION,
        s3_bucket=TEST_S3_BUCKET,
        s3_access_key_id=TEST_S3_ACCESS_KEY,
        s3_secret_access_key=TEST_S3_SECRET_KEY,
        media_server_url="",
    )
    yield


@pytest.fixture(scope="session")
def db_url():
    # Используем ТОЛЬКО TEST_DATABASE_URL, никогда DATABASE_URL из .env
    explicit_url = os.environ.get("TEST_DATABASE_URL")
    if explicit_url:
        yield explicit_url
        return

    pg = PostgresContainer("postgres:16-alpine", driver="asyncpg")
    pg.start()
    try:
        yield pg.get_connection_url()
    finally:
        pg.stop()


@pytest.fixture(scope="session")
def db_migrate(db_url):
    os.environ["DATABASE_URL"] = db_url

    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    import app.core.database as db_mod
    from app.core.config import settings

    settings.database_url = db_url
    db_mod.engine = create_async_engine(db_url, echo=settings.debug)
    db_mod.async_session = async_sessionmaker(db_mod.engine, expire_on_commit=False)

    alembic_cfg = Config(BACKEND_DIR / "alembic.ini")
    alembic_cfg.set_main_option("script_location", str(BACKEND_DIR / "alembic"))
    command.upgrade(alembic_cfg, "head")
    yield db_url


@pytest.fixture
async def clean_rooms(db_migrate):
    from sqlalchemy import text

    import app.core.database as db_mod

    async with db_mod.async_session() as session:
        await session.execute(text("DELETE FROM rooms"))
        await session.commit()

    yield

    await db_mod.engine.dispose()


@pytest.fixture
async def client(clean_rooms):
    from httpx import ASGITransport, AsyncClient

    from app.main import app

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
