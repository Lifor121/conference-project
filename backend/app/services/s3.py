import base64
import hashlib
import hmac
from collections.abc import AsyncIterable, AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime
from urllib.parse import quote, urlsplit
from xml.etree import ElementTree

import httpx

from app.core.config import settings

_DELETE_BATCH_SIZE = 1000
_DEFAULT_TIMEOUT = httpx.Timeout(connect=10.0, read=60.0, write=60.0, pool=10.0)


class S3Error(Exception):
    """Ошибка взаимодействия с S3-совместимым хранилищем."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _find_child_text(element: ElementTree.Element, name: str) -> str | None:
    for child in element:
        if _local_name(child.tag) == name:
            return child.text
    return None


@dataclass
class S3ObjectStream:
    response: httpx.Response
    _owned_client: httpx.AsyncClient | None = None
    _closed: bool = False

    @property
    def status_code(self) -> int:
        return self.response.status_code

    @property
    def content_type(self) -> str:
        return self.response.headers.get("content-type", "application/octet-stream")

    @property
    def content_length(self) -> int | None:
        raw = self.response.headers.get("content-length")
        if raw is None:
            return None
        try:
            return int(raw)
        except ValueError:
            return None

    async def iter_bytes(self, chunk_size: int = 65536) -> AsyncIterator[bytes]:
        async for chunk in self.response.aiter_bytes(chunk_size=chunk_size):
            if chunk:
                yield chunk

    async def aiter_bytes(self, chunk_size: int = 65536) -> AsyncIterator[bytes]:
        async for chunk in self.iter_bytes(chunk_size=chunk_size):
            yield chunk

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self.response.aclose()
        finally:
            if self._owned_client is not None:
                await self._owned_client.aclose()

    async def __aenter__(self) -> S3ObjectStream:
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self.aclose()


class GarageS3Client:
    def __init__(
        self,
        *,
        endpoint_url: str,
        region: str,
        bucket: str,
        access_key_id: str,
        secret_access_key: str,
        client: httpx.AsyncClient | None = None,
        timeout: httpx.Timeout = _DEFAULT_TIMEOUT,
    ) -> None:
        parsed = urlsplit(endpoint_url.rstrip("/"))
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"Invalid S3 endpoint URL: {endpoint_url!r}")

        hostname = parsed.hostname or ""
        host_part = f"[{hostname}]" if ":" in hostname else hostname
        port = parsed.port
        if (
            port is None
            or (parsed.scheme == "http" and port == 80)
            or (parsed.scheme == "https" and port == 443)
        ):
            self._host_header = host_part
        else:
            self._host_header = f"{host_part}:{port}"

        self._base_origin = f"{parsed.scheme}://{parsed.netloc}"
        self._base_path = parsed.path.rstrip("/")
        self.region = region
        self.bucket = bucket
        self.access_key_id = access_key_id
        self.secret_access_key = secret_access_key
        self._external_client = client
        self._timeout = timeout

    def _build_canonical_uri(self, key: str | None = None) -> str:
        encoded_bucket = quote(self.bucket, safe="~")
        if key is None:
            return f"{self._base_path}/{encoded_bucket}"
        clean_key = key.lstrip("/")
        if not clean_key:
            raise ValueError("S3 object key must not be empty")
        encoded_key = quote(clean_key, safe="/~")
        return f"{self._base_path}/{encoded_bucket}/{encoded_key}"

    @staticmethod
    def _build_canonical_query(query_params: list[tuple[str, str]] | None) -> str:
        if not query_params:
            return ""
        encoded = sorted((quote(k, safe="~"), quote(v, safe="~")) for k, v in query_params)
        return "&".join(f"{k}={v}" for k, v in encoded)

    def _sign_headers(
        self,
        *,
        method: str,
        canonical_uri: str,
        canonical_query: str,
        payload_hash: str,
        extra_headers: dict[str, str] | None = None,
        now: datetime | None = None,
    ) -> dict[str, str]:
        timestamp = (now or datetime.now(UTC)).astimezone(UTC)
        amz_date = timestamp.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = timestamp.strftime("%Y%m%d")

        headers_to_sign: dict[str, str] = {
            "host": self._host_header,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amz_date,
        }
        if extra_headers:
            for k, v in extra_headers.items():
                headers_to_sign[k.lower()] = v.strip()

        sorted_items = sorted(headers_to_sign.items(), key=lambda item: item[0])
        canonical_headers = "".join(f"{k}:{v}\n" for k, v in sorted_items)
        signed_headers = ";".join(k for k, _ in sorted_items)

        canonical_request = "\n".join(
            [
                method.upper(),
                canonical_uri,
                canonical_query,
                canonical_headers,
                signed_headers,
                payload_hash,
            ]
        )

        credential_scope = f"{date_stamp}/{self.region}/s3/aws4_request"
        string_to_sign = "\n".join(
            [
                "AWS4-HMAC-SHA256",
                amz_date,
                credential_scope,
                hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
            ]
        )

        k_date = hmac.new(
            f"AWS4{self.secret_access_key}".encode(),
            date_stamp.encode("utf-8"),
            hashlib.sha256,
        ).digest()
        k_region = hmac.new(k_date, self.region.encode("utf-8"), hashlib.sha256).digest()
        k_service = hmac.new(k_region, b"s3", hashlib.sha256).digest()
        k_signing = hmac.new(k_service, b"aws4_request", hashlib.sha256).digest()
        signature = hmac.new(
            k_signing, string_to_sign.encode("utf-8"), hashlib.sha256
        ).hexdigest()

        authorization = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key_id}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )

        final_headers = dict(sorted_items)
        final_headers["authorization"] = authorization
        return final_headers

    def _build_url(self, canonical_uri: str, canonical_query: str) -> str:
        if canonical_query:
            return f"{self._base_origin}{canonical_uri}?{canonical_query}"
        return f"{self._base_origin}{canonical_uri}"

    def _make_client(self) -> tuple[httpx.AsyncClient, bool]:
        if self._external_client is not None:
            return self._external_client, False
        return httpx.AsyncClient(timeout=self._timeout), True

    async def _request(
        self,
        *,
        method: str,
        key: str | None = None,
        query_params: list[tuple[str, str]] | None = None,
        data: bytes | bytearray | memoryview | AsyncIterable[bytes] = b"",
        extra_headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        canonical_uri = self._build_canonical_uri(key)
        canonical_query = self._build_canonical_query(query_params)
        url = self._build_url(canonical_uri, canonical_query)

        if isinstance(data, (bytes, bytearray, memoryview)):
            raw = bytes(data)
            payload_hash = hashlib.sha256(raw).hexdigest()
            content: bytes | AsyncIterable[bytes] = raw
        else:
            payload_hash = "UNSIGNED-PAYLOAD"
            content = data

        headers = self._sign_headers(
            method=method,
            canonical_uri=canonical_uri,
            canonical_query=canonical_query,
            payload_hash=payload_hash,
            extra_headers=extra_headers,
        )

        client, owned = self._make_client()
        try:
            return await client.request(
                method,
                url,
                headers=headers,
                content=content if content != b"" else None,
            )
        except httpx.HTTPError as exc:
            raise S3Error(f"S3 {method} {url} transport error: {exc}") from exc
        finally:
            if owned:
                await client.aclose()

    async def put_object(
        self,
        key: str,
        data: bytes | bytearray | memoryview | AsyncIterable[bytes],
        content_type: str = "application/octet-stream",
    ) -> None:
        resp = await self._request(
            method="PUT",
            key=key,
            data=data,
            extra_headers={"content-type": content_type},
        )
        if resp.status_code not in (200, 201, 204):
            detail = resp.text[:300]
            raise S3Error(
                f"S3 PUT {key} failed with status {resp.status_code}: {detail}",
                status_code=resp.status_code,
            )

    async def open_get_object_stream(self, key: str) -> S3ObjectStream:
        canonical_uri = self._build_canonical_uri(key)
        url = self._build_url(canonical_uri, "")
        payload_hash = hashlib.sha256(b"").hexdigest()
        headers = self._sign_headers(
            method="GET",
            canonical_uri=canonical_uri,
            canonical_query="",
            payload_hash=payload_hash,
        )

        client, owned = self._make_client()
        try:
            request = client.build_request("GET", url, headers=headers)
            response = await client.send(request, stream=True)
        except httpx.HTTPError as exc:
            if owned:
                await client.aclose()
            raise S3Error(f"S3 GET {key} transport error: {exc}") from exc

        if response.status_code != 200:
            try:
                body_preview = (await response.aread())[:300].decode("utf-8", errors="replace")
            except httpx.HTTPError:
                body_preview = ""
            finally:
                await response.aclose()
                if owned:
                    await client.aclose()
            raise S3Error(
                f"S3 GET {key} failed with status {response.status_code}: {body_preview}",
                status_code=response.status_code,
            )

        return S3ObjectStream(
            response=response,
            _owned_client=client if owned else None,
        )

    async def open_object_stream(self, key: str) -> S3ObjectStream:
        return await self.open_get_object_stream(key)

    async def delete_object(self, key: str) -> None:
        resp = await self._request(method="DELETE", key=key)
        if resp.status_code not in (200, 204):
            detail = resp.text[:300]
            raise S3Error(
                f"S3 DELETE {key} failed with status {resp.status_code}: {detail}",
                status_code=resp.status_code,
            )

    async def list_keys(self, prefix: str = "", *, max_keys: int | None = None) -> list[str]:
        keys: list[str] = []
        continuation_token: str | None = None

        while True:
            query_params: list[tuple[str, str]] = [("list-type", "2"), ("prefix", prefix)]
            if max_keys is not None:
                query_params.append(("max-keys", str(max_keys)))
            if continuation_token is not None:
                query_params.append(("continuation-token", continuation_token))

            resp = await self._request(method="GET", query_params=query_params)
            if resp.status_code != 200:
                raise S3Error(
                    f"S3 ListObjectsV2 failed with status {resp.status_code}: {resp.text[:300]}",
                    status_code=resp.status_code,
                )

            try:
                root = ElementTree.fromstring(resp.content)
            except ElementTree.ParseError as exc:
                raise S3Error(f"Invalid S3 ListObjectsV2 XML response: {exc}") from exc

            if _local_name(root.tag) == "Error":
                code = _find_child_text(root, "Code") or "Error"
                msg = _find_child_text(root, "Message") or ""
                raise S3Error(f"S3 ListObjectsV2 error {code}: {msg}")

            for child in root:
                if _local_name(child.tag) == "Contents":
                    key_text = _find_child_text(child, "Key")
                    if key_text is not None:
                        keys.append(key_text)

            is_truncated_raw = _find_child_text(root, "IsTruncated") or "false"
            if is_truncated_raw.strip().lower() != "true":
                break

            continuation_token = _find_child_text(root, "NextContinuationToken")
            if not continuation_token:
                raise S3Error("Truncated ListObjectsV2 response missing NextContinuationToken")

        return keys

    async def list_objects_v2(self, prefix: str = "", *, max_keys: int | None = None) -> list[str]:
        return await self.list_keys(prefix, max_keys=max_keys)

    async def _delete_batch(self, keys: list[str]) -> None:
        root = ElementTree.Element("Delete")
        quiet = ElementTree.SubElement(root, "Quiet")
        quiet.text = "true"
        for key in keys:
            obj = ElementTree.SubElement(root, "Object")
            key_el = ElementTree.SubElement(obj, "Key")
            key_el.text = key
        body = ElementTree.tostring(root, encoding="utf-8", xml_declaration=True)
        content_md5 = base64.b64encode(hashlib.md5(body).digest()).decode("ascii")

        resp = await self._request(
            method="POST",
            query_params=[("delete", "")],
            data=body,
            extra_headers={
                "content-md5": content_md5,
                "content-type": "application/xml",
            },
        )
        if resp.status_code != 200:
            raise S3Error(
                f"S3 DeleteObjects failed with status {resp.status_code}: {resp.text[:300]}",
                status_code=resp.status_code,
            )

        if not resp.content.strip():
            return

        try:
            resp_root = ElementTree.fromstring(resp.content)
        except ElementTree.ParseError as exc:
            raise S3Error(f"Invalid S3 DeleteObjects XML response: {exc}") from exc

        if _local_name(resp_root.tag) == "Error":
            code = _find_child_text(resp_root, "Code") or "Error"
            msg = _find_child_text(resp_root, "Message") or ""
            raise S3Error(f"S3 DeleteObjects error {code}: {msg}")

        errors: list[str] = []
        for child in resp_root:
            if _local_name(child.tag) == "Error":
                err_key = _find_child_text(child, "Key") or ""
                err_code = _find_child_text(child, "Code") or "Error"
                err_msg = _find_child_text(child, "Message") or ""
                errors.append(f"{err_key}: {err_code} {err_msg}".strip())
        if errors:
            raise S3Error(f"S3 DeleteObjects reported errors: {'; '.join(errors)}")

    async def delete_objects(self, keys: list[str]) -> int:
        if not keys:
            return 0
        for i in range(0, len(keys), _DELETE_BATCH_SIZE):
            await self._delete_batch(keys[i : i + _DELETE_BATCH_SIZE])
        return len(keys)

    async def delete_prefix(self, prefix: str) -> int:
        keys = await self.list_keys(prefix)
        return await self.delete_objects(keys)


S3Client = GarageS3Client


def get_s3_client() -> GarageS3Client:
    return GarageS3Client(
        endpoint_url=settings.s3_endpoint_url,
        region=settings.s3_region,
        bucket=settings.s3_bucket,
        access_key_id=settings.s3_access_key_id,
        secret_access_key=settings.s3_secret_access_key,
    )
