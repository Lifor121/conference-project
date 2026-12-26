import logging
from typing import Any

import httpx

from app.core.config import settings

logger = logging.getLogger(__name__)

_NOTIFY_TIMEOUT = httpx.Timeout(2.0)


def _internal_headers() -> dict[str, str]:
    headers: dict[str, str] = {}
    if settings.internal_api_secret:
        headers["X-Internal-Token"] = settings.internal_api_secret
    return headers


async def notify_chat_message(room_id: str, message: dict[str, Any]) -> None:
    base_url = settings.media_server_url.strip().rstrip("/")
    if not base_url:
        return
    url = f"{base_url}/internal/rooms/{room_id}/chat"
    try:
        async with httpx.AsyncClient(timeout=_NOTIFY_TIMEOUT) as client:
            resp = await client.post(url, json=message, headers=_internal_headers())
            if resp.status_code >= 400:
                logger.warning(
                    "media-server chat notify failed: room=%s status=%s",
                    room_id,
                    resp.status_code,
                )
    except httpx.HTTPError as exc:
        logger.warning("media-server chat notify error: room=%s err=%s", room_id, exc)


async def notify_chat_message_deleted(room_id: str, message_id: str) -> None:
    base_url = settings.media_server_url.strip().rstrip("/")
    if not base_url:
        return
    url = f"{base_url}/internal/rooms/{room_id}/chat/delete"
    try:
        async with httpx.AsyncClient(timeout=_NOTIFY_TIMEOUT) as client:
            resp = await client.post(
                url,
                json={"messageId": message_id},
                headers=_internal_headers(),
            )
            if resp.status_code >= 400:
                logger.warning(
                    "media-server chat delete notify failed: room=%s status=%s",
                    room_id,
                    resp.status_code,
                )
    except httpx.HTTPError as exc:
        logger.warning("media-server chat delete notify error: room=%s err=%s", room_id, exc)


async def notify_room_closed(room_id: str) -> None:
    base_url = settings.media_server_url.strip().rstrip("/")
    if not base_url:
        return
    url = f"{base_url}/internal/rooms/{room_id}/close"
    try:
        async with httpx.AsyncClient(timeout=_NOTIFY_TIMEOUT) as client:
            resp = await client.post(url, headers=_internal_headers())
            if resp.status_code >= 400:
                logger.warning(
                    "media-server close notify failed: room=%s status=%s",
                    room_id,
                    resp.status_code,
                )
    except httpx.HTTPError as exc:
        logger.warning("media-server close notify error: room=%s err=%s", room_id, exc)
