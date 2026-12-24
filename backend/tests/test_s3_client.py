import base64
import hashlib

import pytest

from tests.conftest import (
    TEST_S3_ACCESS_KEY,
    TEST_S3_BUCKET,
    TEST_S3_REGION,
    TEST_S3_SECRET_KEY,
)


def _make_client(mock_s3_server, **overrides):
    from app.services.s3 import S3Client

    params = {
        "endpoint_url": mock_s3_server.endpoint_url,
        "region": TEST_S3_REGION,
        "bucket": TEST_S3_BUCKET,
        "access_key_id": TEST_S3_ACCESS_KEY,
        "secret_access_key": TEST_S3_SECRET_KEY,
    }
    params.update(overrides)
    return S3Client(**params)


async def test_sigv4_signing_accepts_valid_and_rejects_invalid_secret(mock_s3_server):
    from app.services.s3 import S3Error

    good = _make_client(mock_s3_server)
    await good.put_object("rooms/sig/hello.txt", b"hello-sigv4", "text/plain")

    put_req = mock_s3_server.state.requests[-1]
    assert put_req.method == "PUT"
    assert put_req.headers["authorization"].startswith("AWS4-HMAC-SHA256 ")
    assert "x-amz-date" in put_req.headers
    assert put_req.headers["x-amz-content-sha256"] == hashlib.sha256(b"hello-sigv4").hexdigest()

    bad = _make_client(mock_s3_server, secret_access_key="0" * 64)
    with pytest.raises(S3Error) as exc_info:
        await bad.put_object("rooms/sig/fail.txt", b"nope", "text/plain")
    assert exc_info.value.status_code == 403


async def test_put_get_stream_and_finally_cleanup(mock_s3_server, monkeypatch):
    from app.services.s3 import S3Error

    s3 = _make_client(mock_s3_server)
    payload = b"binary-\x00\x01\xff-" * 4096
    await s3.put_object("rooms/r1/file-1", payload, "application/octet-stream")

    # Полное чтение стрима
    stream = await s3.open_object_stream("rooms/r1/file-1")
    chunks = []
    async with stream as resp:
        assert resp.status_code == 200
        async for chunk in resp.aiter_bytes(chunk_size=1024):
            chunks.append(chunk)
    assert b"".join(chunks) == payload

    # Проверка закрытия стрима даже при раннем выходе/исключении
    closed_called = False
    stream2 = await s3.open_object_stream("rooms/r1/file-1")
    orig_aclose = stream2.aclose

    async def tracked_aclose():
        nonlocal closed_called
        closed_called = True
        await orig_aclose()

    monkeypatch.setattr(stream2, "aclose", tracked_aclose)
    with pytest.raises(RuntimeError, match="abort stream"):
        async with stream2 as resp:
            async for _chunk in resp.aiter_bytes(chunk_size=512):
                raise RuntimeError("abort stream")
    assert closed_called is True

    # Отсутствующий ключ -> S3Error(404)
    with pytest.raises(S3Error) as exc_info:
        await s3.open_object_stream("rooms/r1/missing")
    assert exc_info.value.status_code == 404


async def test_delete_object_is_idempotent(mock_s3_server):
    s3 = _make_client(mock_s3_server)
    await s3.put_object("rooms/r2/a.txt", b"abc", "text/plain")
    assert mock_s3_server.keys_for_prefix("rooms/r2/") == ["rooms/r2/a.txt"]

    await s3.delete_object("rooms/r2/a.txt")
    assert mock_s3_server.keys_for_prefix("rooms/r2/") == []

    # Повторное удаление несуществующего ключа не падает
    await s3.delete_object("rooms/r2/a.txt")


async def test_list_objects_v2_pagination(mock_s3_server):
    s3 = _make_client(mock_s3_server)
    expected = [f"rooms/pag/f{i}" for i in range(5)]
    for key in expected:
        await s3.put_object(key, b"x", "application/octet-stream")
    await s3.put_object("rooms/other/keep", b"y", "application/octet-stream")

    mock_s3_server.state.requests.clear()
    keys = await s3.list_objects_v2(prefix="rooms/pag/", max_keys=2)
    assert keys == expected

    list_reqs = [r for r in mock_s3_server.state.requests if r.method == "GET" and "list-type=2" in r.query]
    assert len(list_reqs) == 3


async def test_delete_objects_batching_content_md5_and_xml_errors(mock_s3_server):
    from app.services.s3 import S3Error

    s3 = _make_client(mock_s3_server)

    # Наполняем 1005 объектов напрямую в state, чтобы проверить батчинг <= 1000 в delete_prefix
    with mock_s3_server.state.lock:
        from tests.conftest import S3StoredObject

        for i in range(1005):
            mock_s3_server.state.objects[(TEST_S3_BUCKET, f"rooms/bulk/{i:04d}")] = S3StoredObject(
                data=b"1",
                content_type="application/octet-stream",
            )
        mock_s3_server.state.objects[(TEST_S3_BUCKET, "rooms/keep/alive")] = S3StoredObject(
            data=b"stay",
            content_type="application/octet-stream",
        )

    mock_s3_server.state.requests.clear()
    deleted_count = await s3.delete_prefix("rooms/bulk/")
    assert deleted_count == 1005
    assert mock_s3_server.keys_for_prefix("rooms/bulk/") == []
    assert mock_s3_server.keys_for_prefix("rooms/keep/") == ["rooms/keep/alive"]

    batch_reqs = [r for r in mock_s3_server.state.requests if r.method == "POST" and "delete" in r.query]
    assert len(batch_reqs) == 2
    for req in batch_reqs:
        expected_md5 = base64.b64encode(hashlib.md5(req.body).digest()).decode("ascii")
        assert req.headers["content-md5"] == expected_md5

    # <Error> в 200 OK XML от DeleteObjects должен вызывать S3Error
    await s3.put_object("rooms/err/locked.txt", b"data", "text/plain")
    mock_s3_server.state.delete_error_keys.add("rooms/err/locked.txt")
    with pytest.raises(S3Error):
        await s3.delete_objects(["rooms/err/locked.txt"])


@pytest.mark.parametrize("status_code", [400, 403, 500, 503])
async def test_s3_error_raised_on_4xx_5xx(mock_s3_server, status_code):
    from app.services.s3 import S3Error

    s3 = _make_client(mock_s3_server)
    mock_s3_server.fail_next("PUT", status=status_code)
    with pytest.raises(S3Error) as exc_info:
        await s3.put_object("rooms/fail/obj", b"boom", "text/plain")
    assert exc_info.value.status_code == status_code
