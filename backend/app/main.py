import tomllib
from pathlib import Path

from fastapi import FastAPI

from app.api import chat, rooms
from app.core.config import settings

_PYPROJECT_PATH = Path(__file__).resolve().parents[1] / "pyproject.toml"
APP_VERSION: str = tomllib.loads(_PYPROJECT_PATH.read_text(encoding="utf-8"))["project"]["version"]

app = FastAPI(
    title=settings.app_name,
    version=APP_VERSION,
    docs_url="/docs" if settings.debug else None,
    redoc_url="/redoc" if settings.debug else None,
    openapi_url="/openapi.json" if settings.debug else None,
)
app.include_router(rooms.router)
app.include_router(chat.router)


@app.get("/health")
async def health():
    return {"status": "ok", "service": "backend"}
