from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_session
from app.models.chat import ChatFile, ChatMessage
from app.models.room import Room
from app.schemas.room import RoomCreate, RoomRead
from app.services.media_notify import notify_room_closed
from app.services.s3 import S3Error, get_s3_client

router = APIRouter(prefix="/api/rooms", tags=["rooms"])


@router.post("", response_model=RoomRead, status_code=status.HTTP_201_CREATED)
async def create_room(payload: RoomCreate, session: AsyncSession = Depends(get_session)):
    room = Room(name=payload.name)
    session.add(room)
    await session.commit()
    await session.refresh(room)
    return room


@router.get("", response_model=list[RoomRead])
async def list_rooms(session: AsyncSession = Depends(get_session)):
    result = await session.execute(select(Room).order_by(Room.created_at.desc()))
    return result.scalars().all()


@router.get("/{room_id}", response_model=RoomRead)
async def get_room(room_id: str, session: AsyncSession = Depends(get_session)):
    room = await session.get(Room, room_id)
    if room is None:
        raise HTTPException(status_code=404, detail="Room not found")
    return room


@router.delete("/{room_id}", status_code=status.HTTP_204_NO_CONTENT)
async def close_room(room_id: str, session: AsyncSession = Depends(get_session)):
    """Закрытие комнаты с удалением истории чата и файлов из S3."""
    room = (
        await session.execute(select(Room).where(Room.id == room_id).with_for_update())
    ).scalar_one_or_none()
    if room is None:
        raise HTTPException(status_code=404, detail="Room not found")

    room.is_active = False
    await session.execute(delete(ChatFile).where(ChatFile.room_id == room_id))
    await session.execute(delete(ChatMessage).where(ChatMessage.room_id == room_id))
    await session.commit()

    s3 = get_s3_client()
    try:
        await s3.delete_prefix(f"rooms/{room_id}/")
    except S3Error as exc:
        raise HTTPException(
            status_code=503,
            detail="Failed to delete room files from storage",
        ) from exc

    await notify_room_closed(room_id)
