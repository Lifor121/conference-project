from fastapi import FastAPI

from app.api import rooms
from app.core.config import settings

app = FastAPI(
    title=settings.app_name,
    docs_url="/docs" if settings.debug else None,
    redoc_url="/redoc" if settings.debug else None,
    openapi_url="/openapi.json" if settings.debug else None,
)
app.include_router(rooms.router)


@app.get("/health")
async def health():
    return {"status": "ok", "service": "backend"}
