import os
from pathlib import Path

import httpx
import pytest

from tests.conftest import (
    TEST_S3_ACCESS_KEY,
    TEST_S3_BUCKET,
    TEST_S3_REGION,
    TEST_S3_SECRET_KEY,
    _sync_settings,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
GARAGE_TOML = REPO_ROOT / "garage" / "garage.toml"
PLACEHOLDER_ENDPOINT = "http://127.0.0.1:19999"

pytestmark = pytest.mark.garage_integration


def _is_http_reachable(url: str) -> bool:
    try:
        httpx.get(url, timeout=1.5)
        return True
    except Exception:
        return False


def _is_docker_available() -> bool:
    try:
        import docker

        client = docker.from_env()
        client.ping()
        client.close()
        return True
    except Exception:
        return False


async def _run_init_garage(
    *,
    admin_url: str,
    admin_token: str,
    bucket: str,
    access_key: str,
    secret_key: str,
):
    from app.scripts import init_garage

    for fn_name in ("main", "init_garage", "run"):
        fn = getattr(init_garage, fn_name, None)
        if callable(fn):
            os.environ["GARAGE_ADMIN_URL"] = admin_url
            os.environ["GARAGE_ADMIN_TOKEN"] = admin_token
            os.environ["S3_BUCKET"] = bucket
            os.environ["S3_ACCESS_KEY_ID"] = access_key
            os.environ["S3_SECRET_ACCESS_KEY"] = secret_key
            import inspect

            res = fn()
            if inspect.isawaitable(res):
                await res
            return
    raise AssertionError("app.scripts.init_garage must expose main/init_garage/run")


@pytest.fixture(scope="session")
def garage_env():
    configured = os.environ.get("GARAGE_ENDPOINT_URL") or os.environ.get("S3_ENDPOINT_URL")
    if configured == PLACEHOLDER_ENDPOINT:
        configured = ""

    if configured and _is_http_reachable(configured):
        region = os.environ.get("S3_REGION", TEST_S3_REGION)
        bucket = os.environ.get("S3_BUCKET", TEST_S3_BUCKET)
        access_key = os.environ.get("S3_ACCESS_KEY_ID", TEST_S3_ACCESS_KEY)
        secret_key = os.environ.get("S3_SECRET_ACCESS_KEY", TEST_S3_SECRET_KEY)
        admin_url = os.environ.get("GARAGE_ADMIN_URL", "http://127.0.0.1:3903")
        admin_token = os.environ.get("GARAGE_ADMIN_TOKEN", "dev_garage_admin_token_change_me")

        _sync_settings(
            s3_endpoint_url=configured,
            s3_region=region,
            s3_bucket=bucket,
            s3_access_key_id=access_key,
            s3_secret_access_key=secret_key,
            media_server_url="",
        )
        yield {
            "endpoint_url": configured,
            "region": region,
            "bucket": bucket,
            "access_key": access_key,
            "secret_key": secret_key,
            "admin_url": admin_url if _is_http_reachable(admin_url) else None,
            "admin_token": admin_token,
        }
        return

    if not _is_docker_available():
        pytest.skip("Garage S3 endpoint is not reachable and Docker daemon is not accessible")

    if not GARAGE_TOML.exists():
        pytest.skip(f"Garage config not found at {GARAGE_TOML}")

    from testcontainers.core.container import DockerContainer

    rpc_secret = "0123456789abcdef" * 4
    admin_token = os.environ.get("GARAGE_ADMIN_TOKEN", "dev_garage_admin_token_change_me")
    container = (
        DockerContainer("dxflrs/garage:v1.0.1")
        .with_volume_mapping(str(GARAGE_TOML), "/etc/garage.toml", mode="ro")
        .with_env("GARAGE_RPC_SECRET", rpc_secret)
        .with_env("GARAGE_ADMIN_TOKEN", admin_token)
        .with_exposed_ports(3900, 3903)
    )
    container.start()
    try:
        host = container.get_container_host_ip()
        s3_port = container.get_exposed_port(3900)
        admin_port = container.get_exposed_port(3903)
        endpoint_url = f"http://{host}:{s3_port}"
        admin_url = f"http://{host}:{admin_port}"

        os.environ["S3_ENDPOINT_URL"] = endpoint_url
        os.environ["S3_REGION"] = TEST_S3_REGION
        os.environ["S3_BUCKET"] = TEST_S3_BUCKET
        os.environ["S3_ACCESS_KEY_ID"] = TEST_S3_ACCESS_KEY
        os.environ["S3_SECRET_ACCESS_KEY"] = TEST_S3_SECRET_KEY
        os.environ["GARAGE_ADMIN_URL"] = admin_url
        os.environ["GARAGE_ADMIN_TOKEN"] = admin_token
        os.environ["MEDIA_SERVER_URL"] = ""

        _sync_settings(
            s3_endpoint_url=endpoint_url,
            s3_region=TEST_S3_REGION,
            s3_bucket=TEST_S3_BUCKET,
            s3_access_key_id=TEST_S3_ACCESS_KEY,
            s3_secret_access_key=TEST_S3_SECRET_KEY,
            media_server_url="",
        )
        yield {
            "endpoint_url": endpoint_url,
            "region": TEST_S3_REGION,
            "bucket": TEST_S3_BUCKET,
            "access_key": TEST_S3_ACCESS_KEY,
            "secret_key": TEST_S3_SECRET_KEY,
            "admin_url": admin_url,
            "admin_token": admin_token,
        }
    finally:
        container.stop()


async def test_garage_real_s3_lifecycle(garage_env, client):
    from app.services.s3 import S3Client

    if garage_env["admin_url"]:
        await _run_init_garage(
            admin_url=garage_env["admin_url"],
            admin_token=garage_env["admin_token"],
            bucket=garage_env["bucket"],
            access_key=garage_env["access_key"],
            secret_key=garage_env["secret_key"],
        )

    s3 = S3Client(
        endpoint_url=garage_env["endpoint_url"],
        region=garage_env["region"],
        bucket=garage_env["bucket"],
        access_key_id=garage_env["access_key"],
        secret_access_key=garage_env["secret_key"],
    )

    room_res = await client.post("/api/rooms", json={"name": "garage-live"})
    assert room_res.status_code == 201
    room_id = room_res.json()["id"]

    payload = b"garage-real-s3-binary-\x00\x01\xfe\xff-payload" * 32
    upload_res = await client.post(
        f"/api/rooms/{room_id}/files",
        data={"peer_id": "peer_garage_01"},
        files={"file": ("report.bin", payload, "application/octet-stream")},
    )
    assert upload_res.status_code == 201
    file_meta = upload_res.json()

    keys_before_close = await s3.list_objects_v2(prefix=f"rooms/{room_id}/")
    assert keys_before_close == [f"rooms/{room_id}/{file_meta['id']}"]

    msg_res = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={
            "peer_id": "peer_garage_01",
            "sender_name": "Алиса",
            "text": "Файл в реальном Garage",
            "file_ids": [file_meta["id"]],
        },
    )
    assert msg_res.status_code == 201

    # Поздний участник получает историю и скачивает точные байты из Garage
    hist_res = await client.get(f"/api/rooms/{room_id}/messages")
    assert hist_res.status_code == 200
    history = hist_res.json()
    assert len(history) == 1
    assert history[0]["attachments"][0]["id"] == file_meta["id"]

    dl_res = await client.get(file_meta["download_url"])
    assert dl_res.status_code == 200
    assert dl_res.content == payload

    # Закрытие комнаты полностью удаляет историю и все объекты из Garage
    close_res = await client.delete(f"/api/rooms/{room_id}")
    assert close_res.status_code == 204

    assert (await client.get(f"/api/rooms/{room_id}/messages")).status_code == 410
    assert (await client.get(file_meta["download_url"])).status_code == 410

    keys_after_close = await s3.list_objects_v2(prefix=f"rooms/{room_id}/")
    assert keys_after_close == []
