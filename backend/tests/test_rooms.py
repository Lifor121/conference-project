import tomllib
from pathlib import Path

import pytest


def test_app_version_matches_pyproject():
    from app.main import app

    pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
    expected = tomllib.loads(pyproject.read_text(encoding="utf-8"))["project"]["version"]
    assert app.version
    assert app.version == expected


async def test_health(client):
    res = await client.get("/health")
    assert res.status_code == 200


async def test_docs_disabled_by_default(client):
    for path in ("/docs", "/redoc", "/openapi.json"):
        res = await client.get(path)
        assert res.status_code == 404


async def test_list_rooms(client):
    res = await client.get("/api/rooms")
    assert res.status_code == 200
    assert res.json() == []

    first = (await client.post("/api/rooms", json={"name": "room-1"})).json()
    second = (await client.post("/api/rooms", json={"name": "room-2"})).json()

    res = await client.get("/api/rooms")
    assert res.status_code == 200
    items = res.json()
    assert len(items) == 2
    assert {item["id"] for item in items} == {first["id"], second["id"]}


@pytest.mark.parametrize("payload", [{}, {"name": ""}, {"name": "a" * 201}])
async def test_create_room_validation(client, payload):
    res = await client.post("/api/rooms", json=payload)
    assert res.status_code == 422


async def test_room_lifecycle(client):
    res = await client.post("/api/rooms", json={"name": "ci"})
    assert res.status_code == 201
    room_id = res.json()["id"]

    res = await client.get(f"/api/rooms/{room_id}")
    assert res.status_code == 200
    assert res.json()["is_active"] is True

    res = await client.delete(f"/api/rooms/{room_id}")
    assert res.status_code == 204

    # повторное закрытие комнаты должно быть идемпотентным
    res = await client.delete(f"/api/rooms/{room_id}")
    assert res.status_code == 204

    res = await client.get(f"/api/rooms/{room_id}")
    assert res.status_code == 200
    assert res.json()["is_active"] is False


async def test_room_not_found(client):
    res = await client.get("/api/rooms/00000000-0000-0000-0000-000000000000")
    assert res.status_code == 404

    res = await client.delete("/api/rooms/00000000-0000-0000-0000-000000000000")
    assert res.status_code == 404
