import asyncio
import logging
import os
import time
from urllib.parse import quote

import httpx

logger = logging.getLogger(__name__)

_DEFAULT_CAPACITY_BYTES = 1024 * 1024 * 1024  # 1 GiB nominal capacity


async def _wait_for_garage_status(
    client: httpx.AsyncClient,
    admin_url: str,
    headers: dict[str, str],
    *,
    timeout_seconds: float,
    poll_interval: float,
) -> dict:
    deadline = time.monotonic() + timeout_seconds
    last_error: Exception | str = "unknown error"
    status_url = f"{admin_url}/v1/status"

    while True:
        try:
            resp = await client.get(status_url, headers=headers)
            if resp.status_code == 200:
                data = resp.json()
                node_id = data.get("node") or (data.get("nodes") or [{}])[0].get("id")
                if node_id:
                    return data
                last_error = f"missing node id in /v1/status: {data}"
            else:
                last_error = f"HTTP {resp.status_code}: {resp.text[:200]}"
        except (httpx.HTTPError, ValueError) as exc:
            last_error = exc

        if time.monotonic() >= deadline:
            raise TimeoutError(
                f"Garage Admin API at {status_url} not ready after {timeout_seconds}s: {last_error}"
            )
        await asyncio.sleep(poll_interval)


async def ensure_garage_initialized(
    *,
    admin_url: str | None = None,
    admin_token: str | None = None,
    bucket: str | None = None,
    access_key_id: str | None = None,
    secret_access_key: str | None = None,
    timeout_seconds: float = 30.0,
    poll_interval: float = 1.0,
) -> None:
    resolved_admin_url = (
        admin_url or os.environ.get("GARAGE_ADMIN_URL", "http://garage:3903")
    ).rstrip("/")
    resolved_token = (
        admin_token if admin_token is not None else os.environ.get("GARAGE_ADMIN_TOKEN", "")
    )
    resolved_bucket = bucket or os.environ.get("S3_BUCKET", "pettyconf-chat")
    resolved_key_id = access_key_id or os.environ.get(
        "S3_ACCESS_KEY_ID", "GK000000000000000000000001"
    )
    resolved_secret = secret_access_key or os.environ.get(
        "S3_SECRET_ACCESS_KEY",
        "0000000000000000000000000000000000000000000000000000000000000001",
    )

    headers: dict[str, str] = {}
    if resolved_token:
        headers["Authorization"] = f"Bearer {resolved_token}"

    async with httpx.AsyncClient(timeout=httpx.Timeout(10.0)) as client:
        status_data = await _wait_for_garage_status(
            client,
            resolved_admin_url,
            headers,
            timeout_seconds=timeout_seconds,
            poll_interval=poll_interval,
        )
        node_id = status_data.get("node") or status_data["nodes"][0]["id"]
        logger.info("Garage node ready: %s", node_id)

        # 1. Идемпотентная настройка layout для single-node кластера
        layout_resp = await client.get(f"{resolved_admin_url}/v1/layout", headers=headers)
        layout_resp.raise_for_status()
        layout = layout_resp.json()

        has_role = any(
            role.get("id") == node_id and role.get("capacity") is not None
            for role in layout.get("roles", [])
        )
        if not has_role:
            staged = layout.get("stagedRoleChanges", [])
            already_staged = any(
                item.get("id") == node_id and not item.get("remove") for item in staged
            )
            if not already_staged:
                stage_resp = await client.post(
                    f"{resolved_admin_url}/v1/layout",
                    headers=headers,
                    json=[
                        {
                            "id": node_id,
                            "zone": "dc1",
                            "capacity": _DEFAULT_CAPACITY_BYTES,
                            "tags": [],
                        }
                    ],
                )
                stage_resp.raise_for_status()
                layout = stage_resp.json()

            next_version = int(layout.get("version", 0)) + 1
            apply_resp = await client.post(
                f"{resolved_admin_url}/v1/layout/apply",
                headers=headers,
                json={"version": next_version},
            )
            apply_resp.raise_for_status()
            logger.info("Applied Garage cluster layout version %s", next_version)

        # 2. Импорт S3 ключа доступа (идемпотентно; Garage v1.0.1 возвращает 400 при отсутствии ключа)
        key_resp = await client.get(
            f"{resolved_admin_url}/v1/key?id={quote(resolved_key_id, safe='')}",
            headers=headers,
        )
        key_missing = key_resp.status_code == 404 or (
            key_resp.status_code == 400 and "Access key not found" in key_resp.text
        )
        if key_missing:
            import_resp = await client.post(
                f"{resolved_admin_url}/v1/key/import",
                headers=headers,
                json={
                    "accessKeyId": resolved_key_id,
                    "secretAccessKey": resolved_secret,
                    "name": "pettyconf-chat",
                },
            )
            import_resp.raise_for_status()
            logger.info("Imported Garage access key %s", resolved_key_id)
        else:
            key_resp.raise_for_status()

        # 3. Создание бакета (идемпотентно)
        bucket_query = f"{resolved_admin_url}/v1/bucket?globalAlias={quote(resolved_bucket, safe='')}"
        bucket_resp = await client.get(bucket_query, headers=headers)
        if bucket_resp.status_code == 404:
            create_resp = await client.post(
                f"{resolved_admin_url}/v1/bucket",
                headers=headers,
                json={"globalAlias": resolved_bucket},
            )
            if create_resp.status_code == 409:
                bucket_resp = await client.get(bucket_query, headers=headers)
                bucket_resp.raise_for_status()
                bucket_info = bucket_resp.json()
            else:
                create_resp.raise_for_status()
                bucket_info = create_resp.json()
            logger.info("Created Garage bucket %s", resolved_bucket)
        else:
            bucket_resp.raise_for_status()
            bucket_info = bucket_resp.json()

        bucket_id = bucket_info["id"]

        # 4. Выдача прав read/write/owner ключу на бакет
        allow_resp = await client.post(
            f"{resolved_admin_url}/v1/bucket/allow",
            headers=headers,
            json={
                "bucketId": bucket_id,
                "accessKeyId": resolved_key_id,
                "permissions": {"read": True, "write": True, "owner": True},
            },
        )
        allow_resp.raise_for_status()
        logger.info("Granted read/write/owner on bucket %s to %s", resolved_bucket, resolved_key_id)


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    await ensure_garage_initialized()


if __name__ == "__main__":
    asyncio.run(main())
