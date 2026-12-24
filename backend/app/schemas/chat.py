import re
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core.config import settings
from app.models.chat import ChatFile, ChatMessage

PEER_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}\Z")


class ChatFileRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    filename: str
    content_type: str
    size_bytes: int
    download_url: str
    created_at: datetime


class ChatMessageCreate(BaseModel):
    peer_id: str
    sender_name: str
    text: str = ""
    file_ids: list[str] = Field(default_factory=list)

    @field_validator("peer_id")
    @classmethod
    def validate_peer_id(cls, value: str) -> str:
        if not PEER_ID_RE.fullmatch(value):
            raise ValueError("Invalid peer_id format")
        return value

    @field_validator("sender_name")
    @classmethod
    def validate_sender_name(cls, value: str) -> str:
        if "\x00" in value:
            raise ValueError("sender_name must not contain null bytes")
        cleaned = value.strip()
        if not 1 <= len(cleaned) <= 64:
            raise ValueError("sender_name must be 1..64 characters")
        return cleaned

    @field_validator("text")
    @classmethod
    def validate_text(cls, value: str) -> str:
        if "\x00" in value:
            raise ValueError("text must not contain null bytes")
        cleaned = value.strip()
        if len(cleaned) > 4000:
            raise ValueError("text must be at most 4000 characters")
        return cleaned

    @field_validator("file_ids")
    @classmethod
    def validate_file_ids(cls, value: list[str]) -> list[str]:
        if len(value) > settings.chat_max_files_per_message:
            raise ValueError(
                f"At most {settings.chat_max_files_per_message} files allowed per message"
            )
        seen: set[str] = set()
        for file_id in value:
            if not file_id or len(file_id) > 36 or "\x00" in file_id:
                raise ValueError("Invalid file_id")
            if file_id in seen:
                raise ValueError("file_ids must be unique")
            seen.add(file_id)
        return value

    @model_validator(mode="after")
    def validate_non_empty_message(self) -> ChatMessageCreate:
        if not self.text and not self.file_ids:
            raise ValueError("Message must contain text or at least one file")
        return self


class ChatMessageRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    room_id: str
    seq: int
    peer_id: str
    sender_name: str
    text: str
    attachments: list[ChatFileRead]
    created_at: datetime


def chat_file_to_read(file: ChatFile, room_id: str | None = None) -> ChatFileRead:
    target_room_id = room_id or file.room_id
    return ChatFileRead(
        id=file.id,
        filename=file.filename,
        content_type=file.content_type,
        size_bytes=file.size_bytes,
        download_url=f"/api/rooms/{target_room_id}/files/{file.id}",
        created_at=file.created_at,
    )


def chat_message_to_read(
    message: ChatMessage,
    attachments: list[ChatFile] | None = None,
) -> ChatMessageRead:
    files = message.attachments if attachments is None else attachments
    return ChatMessageRead(
        id=message.id,
        room_id=message.room_id,
        seq=message.seq,
        peer_id=message.peer_id,
        sender_name=message.sender_name,
        text=message.text,
        attachments=[chat_file_to_read(f, room_id=message.room_id) for f in files],
        created_at=message.created_at,
    )
