import email.policy
import logging
import re
import uuid
from email.parser import BytesParser
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.config import settings
from app.core.database import get_session
from app.models.chat import ChatFile, ChatMessage
from app.models.room import Room
from app.schemas.chat import (
    PEER_ID_RE,
    ChatFileRead,
    ChatMessageCreate,
    ChatMessageRead,
    chat_file_to_read,
    chat_message_to_read,
)
from app.services.media_notify import notify_chat_message, notify_chat_message_deleted
from app.services.s3 import S3Error, get_s3_client

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/rooms", tags=["chat"])

_CONTENT_TYPE_RE = re.compile(r"^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$")
_MULTIPART_OVERHEAD_BYTES = 65_536


def sanitize_filename(raw_name: str) -> str:
    if "\x00" in raw_name:
        raise HTTPException(status_code=400, detail="Invalid filename")

    parts = [p for p in re.split(r"[/\\]+", raw_name) if p and p not in {".", ".."}]
    candidate = parts[-1] if parts else ""
    cleaned = "".join(ch for ch in candidate if ord(ch) >= 32 and ord(ch) != 127).strip()

    if not cleaned or cleaned in {".", ".."}:
        return "file"

    if len(cleaned) > 255:
        stem, dot, ext = cleaned.rpartition(".")
        if dot and stem and len(ext) < 255:
            max_stem = 255 - len(ext) - 1
            cleaned = f"{stem[:max_stem]}.{ext}" if max_stem > 0 else cleaned[:255]
        else:
            cleaned = cleaned[:255]

    if not cleaned or cleaned in {".", ".."}:
        return "file"
    return cleaned


def sanitize_content_type(raw_content_type: str | None) -> str:
    if not raw_content_type:
        return "application/octet-stream"
    media_type = raw_content_type.split(";", 1)[0].strip().lower()
    if _CONTENT_TYPE_RE.match(media_type):
        return media_type
    return "application/octet-stream"


def build_content_disposition(filename: str) -> str:
    ascii_fallback = (
        "".join(
            ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_"
            for ch in filename
        ).strip()
        or "file"
    )
    utf8_encoded = quote(filename, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{utf8_encoded}'


async def _get_active_room_or_error(session: AsyncSession, room_id: str) -> Room:
    room = await session.get(Room, room_id)
    if room is None:
        raise HTTPException(status_code=404, detail="Room not found")
    if not room.is_active:
        raise HTTPException(status_code=410, detail="Room is closed")
    return room


@router.get("/{room_id}/messages", response_model=list[ChatMessageRead])
async def list_room_messages(room_id: str, session: AsyncSession = Depends(get_session)):
    await _get_active_room_or_error(session, room_id)
    result = await session.execute(
        select(ChatMessage)
        .options(selectinload(ChatMessage.attachments))
        .where(ChatMessage.room_id == room_id)
        .order_by(ChatMessage.seq.asc())
    )
    messages = result.scalars().all()
    return [chat_message_to_read(msg) for msg in messages]


@router.post(
    "/{room_id}/files",
    response_model=ChatFileRead,
    status_code=status.HTTP_201_CREATED,
)
async def upload_room_file(
    room_id: str,
    request: Request,
    session: AsyncSession = Depends(get_session),
):
    await _get_active_room_or_error(session, room_id)

    content_type_header = request.headers.get("content-type", "")
    if not content_type_header.lower().startswith("multipart/form-data"):
        raise HTTPException(status_code=400, detail="Expected multipart/form-data")

    max_file_bytes = settings.chat_max_file_size_bytes
    max_body_bytes = max_file_bytes + _MULTIPART_OVERHEAD_BYTES

    raw_content_length = request.headers.get("content-length")
    if raw_content_length is not None:
        try:
            content_length = int(raw_content_length)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header") from exc
        if content_length < 0:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header")
        if content_length > max_body_bytes:
            raise HTTPException(status_code=413, detail="File too large")

    chunks: list[bytes] = []
    total_read = 0
    async for chunk in request.stream():
        total_read += len(chunk)
        if total_read > max_body_bytes:
            raise HTTPException(status_code=413, detail="File too large")
        chunks.append(chunk)
    body = b"".join(chunks)

    raw_mime = (
        f"Content-Type: {content_type_header}\r\nMIME-Version: 1.0\r\n\r\n".encode(
            "utf-8", errors="replace"
        )
        + body
    )
    parsed = BytesParser(policy=email.policy.HTTP).parsebytes(raw_mime)
    if not parsed.is_multipart() or not parsed.get_boundary() or parsed.defects:
        raise HTTPException(status_code=400, detail="Invalid multipart payload")

    peer_id: str | None = None
    file_part = None
    for part in parsed.get_payload():
        field_name = part.get_param("name", header="content-disposition")
        if field_name == "peer_id":
            raw_peer = part.get_payload(decode=True)
            if isinstance(raw_peer, (bytes, bytearray)):
                try:
                    peer_id = bytes(raw_peer).decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise HTTPException(status_code=422, detail="Invalid peer_id") from exc
            elif isinstance(raw_peer, str):
                peer_id = raw_peer
        elif field_name == "file" and file_part is None:
            file_part = part

    if not peer_id or not PEER_ID_RE.fullmatch(peer_id):
        raise HTTPException(status_code=422, detail="Invalid peer_id")

    if file_part is None:
        raise HTTPException(status_code=400, detail="Missing file field")

    raw_filename = file_part.get_filename()
    filename = sanitize_filename(raw_filename or "")

    file_payload = file_part.get_payload(decode=True)
    if not isinstance(file_payload, (bytes, bytearray)):
        raise HTTPException(status_code=400, detail="Invalid file payload")

    file_bytes = bytes(file_payload)
    size_bytes = len(file_bytes)
    if size_bytes == 0:
        raise HTTPException(status_code=400, detail="File must not be empty")
    if size_bytes > max_file_bytes:
        raise HTTPException(status_code=413, detail="File too large")

    content_type = sanitize_content_type(file_part.get("Content-Type"))

    file_id = str(uuid.uuid4())
    s3_key = f"rooms/{room_id}/{file_id}"
    s3 = get_s3_client()

    try:
        await s3.put_object(s3_key, file_bytes, content_type=content_type)
    except S3Error as exc:
        logger.warning("S3 upload failed for room=%s key=%s: %s", room_id, s3_key, exc)
        raise HTTPException(status_code=502, detail="Failed to upload file to storage") from exc

    locked_room = (
        await session.execute(select(Room).where(Room.id == room_id).with_for_update())
    ).scalar_one_or_none()
    if locked_room is None or not locked_room.is_active:
        await session.rollback()
        try:
            await s3.delete_object(s3_key)
        except S3Error as exc:
            logger.warning("Compensation S3 delete failed for key=%s: %s", s3_key, exc)
        if locked_room is None:
            raise HTTPException(status_code=404, detail="Room not found")
        raise HTTPException(status_code=410, detail="Room is closed")

    chat_file = ChatFile(
        id=file_id,
        room_id=room_id,
        message_id=None,
        peer_id=peer_id,
        filename=filename,
        content_type=content_type,
        size_bytes=size_bytes,
        s3_key=s3_key,
    )
    session.add(chat_file)
    try:
        await session.commit()
    except Exception:
        await session.rollback()
        try:
            await s3.delete_object(s3_key)
        except S3Error as exc:
            logger.warning("Compensation S3 delete failed for key=%s: %s", s3_key, exc)
        raise

    await session.refresh(chat_file)
    return chat_file_to_read(chat_file, room_id=room_id)


@router.post(
    "/{room_id}/messages",
    response_model=ChatMessageRead,
    status_code=status.HTTP_201_CREATED,
)
async def create_room_message(
    room_id: str,
    payload: ChatMessageCreate,
    session: AsyncSession = Depends(get_session),
):
    locked_room = (
        await session.execute(select(Room).where(Room.id == room_id).with_for_update())
    ).scalar_one_or_none()
    if locked_room is None:
        raise HTTPException(status_code=404, detail="Room not found")
    if not locked_room.is_active:
        raise HTTPException(status_code=410, detail="Room is closed")

    files: list[ChatFile] = []
    if payload.file_ids:
        files_result = await session.execute(
            select(ChatFile)
            .where(
                ChatFile.id.in_(payload.file_ids),
                ChatFile.room_id == room_id,
                ChatFile.peer_id == payload.peer_id,
                ChatFile.message_id.is_(None),
            )
            .order_by(ChatFile.id.asc())
            .with_for_update()
        )
        files = list(files_result.scalars().all())
        if len(files) != len(payload.file_ids):
            await session.rollback()
            raise HTTPException(status_code=400, detail="Invalid or unavailable file_ids")

    message = ChatMessage(
        room_id=room_id,
        peer_id=payload.peer_id,
        sender_name=payload.sender_name,
        text=payload.text,
    )
    session.add(message)
    await session.flush()

    for f in files:
        f.message_id = message.id

    await session.commit()
    await session.refresh(message)

    files.sort(key=lambda f: (f.created_at, f.id))
    response_payload = chat_message_to_read(message, attachments=files)

    await notify_chat_message(room_id, response_payload.model_dump(mode="json"))
    return response_payload


@router.delete("/{room_id}/messages/{message_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_room_message(
    room_id: str,
    message_id: str,
    peer_id: str = Query(...),
    session: AsyncSession = Depends(get_session),
):
    if not PEER_ID_RE.fullmatch(peer_id):
        raise HTTPException(status_code=422, detail="Invalid peer_id")

    locked_room = (
        await session.execute(select(Room).where(Room.id == room_id).with_for_update())
    ).scalar_one_or_none()
    if locked_room is None:
        raise HTTPException(status_code=404, detail="Room not found")
    if not locked_room.is_active:
        raise HTTPException(status_code=410, detail="Room is closed")

    message = (
        await session.execute(
            select(ChatMessage)
            .options(selectinload(ChatMessage.attachments))
            .where(ChatMessage.id == message_id, ChatMessage.room_id == room_id)
        )
    ).scalar_one_or_none()
    if message is None:
        raise HTTPException(status_code=404, detail="Message not found")
    if message.peer_id != peer_id:
        raise HTTPException(status_code=403, detail="Forbidden")

    s3_keys = [att.s3_key for att in message.attachments if att.s3_key]
    if s3_keys:
        s3 = get_s3_client()
        try:
            await s3.delete_objects(s3_keys)
        except S3Error as exc:
            await session.rollback()
            logger.warning(
                "S3 delete failed for room=%s message=%s: %s",
                room_id,
                message_id,
                exc,
            )
            raise HTTPException(
                status_code=503,
                detail="Failed to delete message files from storage",
            ) from exc

    await session.execute(delete(ChatFile).where(ChatFile.message_id == message_id))
    await session.execute(delete(ChatMessage).where(ChatMessage.id == message_id))
    await session.commit()

    await notify_chat_message_deleted(room_id, message_id)


@router.get("/{room_id}/files/{file_id}")
async def download_room_file(
    room_id: str,
    file_id: str,
    session: AsyncSession = Depends(get_session),
):
    await _get_active_room_or_error(session, room_id)

    chat_file = (
        await session.execute(
            select(ChatFile).where(ChatFile.id == file_id, ChatFile.room_id == room_id)
        )
    ).scalar_one_or_none()
    if chat_file is None:
        raise HTTPException(status_code=404, detail="File not found")

    s3 = get_s3_client()
    try:
        stream = await s3.open_get_object_stream(chat_file.s3_key)
    except S3Error as exc:
        logger.warning(
            "S3 download failed for room=%s file=%s key=%s: %s",
            room_id,
            file_id,
            chat_file.s3_key,
            exc,
        )
        raise HTTPException(status_code=502, detail="Failed to fetch file from storage") from exc

    async def iter_file():
        try:
            async for chunk in stream.iter_bytes():
                yield chunk
        finally:
            await stream.aclose()

    headers = {
        "Content-Length": str(chat_file.size_bytes),
        "Content-Disposition": build_content_disposition(chat_file.filename),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
    }
    return StreamingResponse(
        iter_file(),
        status_code=200,
        media_type=chat_file.content_type or "application/octet-stream",
        headers=headers,
    )
