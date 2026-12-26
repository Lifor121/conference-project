import asyncio
import uuid

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from tests.conftest import _sync_settings

PEER_A = "peer_alpha_001"
PEER_B = "peer_bravo_002"
PEER_C = "peer_charlie_3"


async def _create_room(client, name="chat-room") -> str:
    res = await client.post("/api/rooms", json={"name": name})
    assert res.status_code == 201
    return res.json()["id"]


async def _upload_file(client, room_id: str, peer_id: str, filename: str, content: bytes, ctype: str):
    return await client.post(
        f"/api/rooms/{room_id}/files",
        data={"peer_id": peer_id},
        files={"file": (filename, content, ctype)},
    )


async def test_chat_flow_and_late_joiner_history_and_downloads(client, mock_s3_server):
    room_id = await _create_room(client, "sync-room")

    # peer_a отправляет текстовое сообщение
    msg1_res = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={"peer_id": PEER_A, "sender_name": "Алиса", "text": "Привет всем!", "file_ids": []},
    )
    assert msg1_res.status_code == 201
    msg1 = msg1_res.json()
    assert msg1["room_id"] == room_id
    assert msg1["peer_id"] == PEER_A
    assert msg1["sender_name"] == "Алиса"
    assert msg1["text"] == "Привет всем!"
    assert msg1["attachments"] == []

    # peer_b загружает два файла и отправляет сообщение с вложениями без текста
    pdf_bytes = b"%PDF-1.4\nhello world\n"
    png_bytes = b"\x89PNG\r\n\x1a\nfake-png-data"
    up1 = await _upload_file(client, room_id, PEER_B, "отчёт 2026.pdf", pdf_bytes, "application/pdf")
    up2 = await _upload_file(client, room_id, PEER_B, "shot.png", png_bytes, "image/png")
    assert up1.status_code == 201
    assert up2.status_code == 201
    file1 = up1.json()
    file2 = up2.json()
    assert file1["download_url"] == f"/api/rooms/{room_id}/files/{file1['id']}"
    assert file1["size_bytes"] == len(pdf_bytes)

    # Проверяем, что оба объекта реально лежат в S3 под префиксом комнаты
    s3_keys = mock_s3_server.keys_for_prefix(f"rooms/{room_id}/")
    assert set(s3_keys) == {
        f"rooms/{room_id}/{file1['id']}",
        f"rooms/{room_id}/{file2['id']}",
    }

    msg2_res = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={
            "peer_id": PEER_B,
            "sender_name": "Боб",
            "text": "",
            "file_ids": [file1["id"], file2["id"]],
        },
    )
    assert msg2_res.status_code == 201
    msg2 = msg2_res.json()
    assert msg2["seq"] > msg1["seq"]
    assert [a["id"] for a in msg2["attachments"]] == [file1["id"], file2["id"]]

    # Поздний участник (peer_c) запрашивает полную историю и скачивает ранее отправленные файлы
    hist_res = await client.get(f"/api/rooms/{room_id}/messages")
    assert hist_res.status_code == 200
    history = hist_res.json()
    assert [m["id"] for m in history] == [msg1["id"], msg2["id"]]
    assert history[0]["seq"] < history[1]["seq"]
    assert len(history[1]["attachments"]) == 2

    dl1 = await client.get(file1["download_url"])
    assert dl1.status_code == 200
    assert dl1.content == pdf_bytes
    assert dl1.headers["x-content-type-options"] == "nosniff"
    assert dl1.headers["content-disposition"].startswith("attachment;")
    assert "filename*=" in dl1.headers["content-disposition"]
    assert dl1.headers["cache-control"] == "private, no-store"
    assert dl1.headers["content-type"].startswith("application/pdf")
    assert int(dl1.headers["content-length"]) == len(pdf_bytes)

    dl2 = await client.get(file2["download_url"])
    assert dl2.status_code == 200
    assert dl2.content == png_bytes


async def test_chat_validation_and_sanitization_edge_cases(client, monkeypatch):
    room_id = await _create_room(client, "val-room")
    other_room_id = await _create_room(client, "other-room")

    # Пустое сообщение без текста и без файлов -> 422
    res = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={"peer_id": PEER_A, "sender_name": "Alice", "text": "   ", "file_ids": []},
    )
    assert res.status_code == 422

    # Невалидный peer_id -> 422
    for bad_peer in ("short", "bad$peer!", "a" * 65):
        r_msg = await client.post(
            f"/api/rooms/{room_id}/messages",
            json={"peer_id": bad_peer, "sender_name": "Alice", "text": "hi"},
        )
        assert r_msg.status_code == 422

        r_file = await _upload_file(client, room_id, bad_peer, "a.txt", b"hi", "text/plain")
        assert r_file.status_code == 422

    # Нулевой байт \x00 в тексте или имени отправителя -> 422; в имени файла -> 400
    r_null_text = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={"peer_id": PEER_A, "sender_name": "Alice", "text": "bad\x00text"},
    )
    assert r_null_text.status_code == 422

    r_null_name = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={"peer_id": PEER_A, "sender_name": "Al\x00ice", "text": "ok"},
    )
    assert r_null_name.status_code == 422

    # httpx экранирует \x00 в %00, поэтому для проверки валидации шлём сырой multipart
    null_boundary = "----NullByteFilename123"
    null_body = (
        f"--{null_boundary}\r\n"
        f'Content-Disposition: form-data; name="peer_id"\r\n\r\n'
        f"{PEER_A}\r\n"
        f"--{null_boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="bad\x00.txt"\r\n'
        f"Content-Type: text/plain\r\n\r\n"
        f"123\r\n"
        f"--{null_boundary}--\r\n"
    ).encode()
    r_null_file = await client.post(
        f"/api/rooms/{room_id}/files",
        content=null_body,
        headers={"Content-Type": f"multipart/form-data; boundary={null_boundary}"},
    )
    assert r_null_file.status_code == 400

    # Пустой файл (0 байт) -> 400
    r_empty_file = await _upload_file(client, room_id, PEER_A, "empty.txt", b"", "text/plain")
    assert r_empty_file.status_code == 400

    # Файл > лимита -> 413 (проверяем точную границу через CHAT_MAX_FILE_SIZE_BYTES)
    monkeypatch.setenv("CHAT_MAX_FILE_SIZE_BYTES", "1024")
    _sync_settings(chat_max_file_size_bytes=1024)
    r_ok_bound = await _upload_file(client, room_id, PEER_A, "fit.bin", b"x" * 1024, "application/octet-stream")
    assert r_ok_bound.status_code == 201
    r_too_big = await _upload_file(client, room_id, PEER_A, "big.bin", b"x" * 1025, "application/octet-stream")
    assert r_too_big.status_code == 413

    # Восстанавливаем 25 MiB и проверяем path traversal + fallback MIME type
    monkeypatch.setenv("CHAT_MAX_FILE_SIZE_BYTES", str(25 * 1024 * 1024))
    _sync_settings(chat_max_file_size_bytes=25 * 1024 * 1024)

    r_trav1 = await _upload_file(
        client, room_id, PEER_A, "../../etc/passwd", b"root:x:0:0", "text/plain"
    )
    assert r_trav1.status_code == 201
    assert r_trav1.json()["filename"] == "passwd"

    r_trav2 = await _upload_file(
        client, room_id, PEER_A, r"C:\evil\..\secret.txt", b"sec", "bad mime/type!!"
    )
    assert r_trav2.status_code == 201
    assert r_trav2.json()["filename"] == "secret.txt"
    assert r_trav2.json()["content_type"] == "application/octet-stream"

    # Чужой file_id (загружен peer_a, пытается прикрепить peer_b) -> 400
    owned_id = r_trav1.json()["id"]
    r_unowned = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={"peer_id": PEER_B, "sender_name": "Bob", "text": "steal", "file_ids": [owned_id]},
    )
    assert r_unowned.status_code == 400

    # Файл из другой комнаты -> 400
    other_file = await _upload_file(client, other_room_id, PEER_A, "x.txt", b"1", "text/plain")
    assert other_file.status_code == 201
    r_cross_room = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={
            "peer_id": PEER_A,
            "sender_name": "Alice",
            "text": "cross",
            "file_ids": [other_file.json()["id"]],
        },
    )
    assert r_cross_room.status_code == 400

    # Повторное прикрепление уже использованного file_id -> 400
    r_attach_once = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={"peer_id": PEER_A, "sender_name": "Alice", "text": "ok", "file_ids": [owned_id]},
    )
    assert r_attach_once.status_code == 201
    r_attach_twice = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={"peer_id": PEER_A, "sender_name": "Alice", "text": "dup", "file_ids": [owned_id]},
    )
    assert r_attach_twice.status_code == 400

    # Несуществующая комната -> 404
    missing = str(uuid.uuid4())
    assert (await client.get(f"/api/rooms/{missing}/messages")).status_code == 404
    assert (
        await client.post(
            f"/api/rooms/{missing}/messages",
            json={"peer_id": PEER_A, "sender_name": "Alice", "text": "hi"},
        )
    ).status_code == 404
    assert (await _upload_file(client, missing, PEER_A, "a.txt", b"1", "text/plain")).status_code == 404
    assert (await client.get(f"/api/rooms/{missing}/files/{owned_id}")).status_code == 404


async def test_room_close_deletes_db_and_s3_only_for_target_room(client, mock_s3_server):
    room_a = await _create_room(client, "room-a")
    room_b = await _create_room(client, "room-b")

    # В room_a есть прикреплённый файл, неприкреплённый (staged) файл и сообщение
    up_a = await _upload_file(client, room_a, PEER_A, "a.txt", b"aaa", "text/plain")
    up_a_staged = await _upload_file(client, room_a, PEER_A, "staged.txt", b"staged", "text/plain")
    assert up_a.status_code == 201 and up_a_staged.status_code == 201
    file_a_id = up_a.json()["id"]

    msg_a = await client.post(
        f"/api/rooms/{room_a}/messages",
        json={"peer_id": PEER_A, "sender_name": "Alice", "text": "bye", "file_ids": [file_a_id]},
    )
    assert msg_a.status_code == 201

    # В room_b тоже есть сообщение и файл
    up_b = await _upload_file(client, room_b, PEER_B, "b.txt", b"bbb", "text/plain")
    assert up_b.status_code == 201
    file_b_id = up_b.json()["id"]
    msg_b = await client.post(
        f"/api/rooms/{room_b}/messages",
        json={"peer_id": PEER_B, "sender_name": "Bob", "text": "stay", "file_ids": [file_b_id]},
    )
    assert msg_b.status_code == 201

    # Если S3 падает при DeleteObjects, DELETE возвращает 503, но комната уже закрыта и ретрай 204 дочищает
    mock_s3_server.fail_next("POST", status=500)
    failed_close = await client.delete(f"/api/rooms/{room_a}")
    assert failed_close.status_code == 503

    ok_close = await client.delete(f"/api/rooms/{room_a}")
    assert ok_close.status_code == 204

    # Все S3-объекты room_a удалены, а объекты room_b полностью сохранены
    assert mock_s3_server.keys_for_prefix(f"rooms/{room_a}/") == []
    assert mock_s3_server.keys_for_prefix(f"rooms/{room_b}/") == [f"rooms/{room_b}/{file_b_id}"]

    # Закрытая комната возвращает 200 is_active=false, но все чат/файл-эндпоинты -> 410 Gone
    room_meta = await client.get(f"/api/rooms/{room_a}")
    assert room_meta.status_code == 200
    assert room_meta.json()["is_active"] is False

    assert (await client.get(f"/api/rooms/{room_a}/messages")).status_code == 410
    assert (
        await client.post(
            f"/api/rooms/{room_a}/messages",
            json={"peer_id": PEER_A, "sender_name": "Alice", "text": "late"},
        )
    ).status_code == 410
    assert (await _upload_file(client, room_a, PEER_A, "late.txt", b"1", "text/plain")).status_code == 410
    assert (await client.get(f"/api/rooms/{room_a}/files/{file_a_id}")).status_code == 410

    # Идемпотентный повторный DELETE -> 204
    assert (await client.delete(f"/api/rooms/{room_a}")).status_code == 204

    # Активная room_b полностью нетронута
    hist_b = await client.get(f"/api/rooms/{room_b}/messages")
    assert hist_b.status_code == 200
    assert len(hist_b.json()) == 1
    assert (await client.get(up_b.json()["download_url"])).content == b"bbb"


async def test_upload_vs_room_close_race_compensates_s3_and_returns_410(client, mock_s3_server, db_url):
    room_id = await _create_room(client, "race-room")
    hook_ran = False

    def close_room_mid_upload(_bucket, _key, _body):
        nonlocal hook_ran
        if hook_ran:
            return
        hook_ran = True

        async def _mark_closed():
            eng = create_async_engine(db_url)
            try:
                async with eng.begin() as conn:
                    await conn.execute(
                        text("UPDATE rooms SET is_active = false WHERE id = :rid"),
                        {"rid": room_id},
                    )
            finally:
                await eng.dispose()

        asyncio.run(_mark_closed())

    mock_s3_server.state.on_put = close_room_mid_upload
    res = await _upload_file(client, room_id, PEER_A, "race.bin", b"race-payload", "application/octet-stream")
    assert hook_ran is True
    assert res.status_code == 410

    # Компенсационное удаление должно убрать объект из S3, чтобы не осталось сирот
    assert mock_s3_server.keys_for_prefix(f"rooms/{room_id}/") == []


async def test_upload_rejects_missing_closing_boundary(client, mock_s3_server):
    room_id = await _create_room(client, "unclosed-multipart-room")
    boundary = "----TruncatedBoundary123"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="peer_id"\r\n\r\n'
        f"{PEER_A}\r\n"
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="partial.txt"\r\n'
        f"Content-Type: text/plain\r\n\r\n"
        f"partial-content"
    ).encode()

    res = await client.post(
        f"/api/rooms/{room_id}/files",
        content=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert res.status_code == 400
    assert mock_s3_server.keys_for_prefix(f"rooms/{room_id}/") == []


async def test_delete_message_ownership_s3_cleanup_and_errors(client, mock_s3_server):
    room_id = await _create_room(client, "delete-msg-room")

    up = await _upload_file(client, room_id, PEER_A, "to-delete.png", b"\x89PNGdata", "image/png")
    assert up.status_code == 201
    file_id = up.json()["id"]

    msg_res = await client.post(
        f"/api/rooms/{room_id}/messages",
        json={
            "peer_id": PEER_A,
            "sender_name": "Alice",
            "text": "Удали меня",
            "file_ids": [file_id],
        },
    )
    assert msg_res.status_code == 201
    msg_id = msg_res.json()["id"]
    assert mock_s3_server.keys_for_prefix(f"rooms/{room_id}/") == [f"rooms/{room_id}/{file_id}"]

    # Невалидный peer_id -> 422
    bad_peer_res = await client.delete(f"/api/rooms/{room_id}/messages/{msg_id}?peer_id=short")
    assert bad_peer_res.status_code == 422

    # Чужой участник не может удалить сообщение -> 403
    forbidden_res = await client.delete(f"/api/rooms/{room_id}/messages/{msg_id}?peer_id={PEER_B}")
    assert forbidden_res.status_code == 403

    # Несуществующее сообщение -> 404
    missing_res = await client.delete(
        f"/api/rooms/{room_id}/messages/{uuid.uuid4()}?peer_id={PEER_A}"
    )
    assert missing_res.status_code == 404

    # Сбой S3 при удалении вложений -> 503, сообщение и файл остаются доступными для повтора
    mock_s3_server.fail_next("POST", status=500)
    s3_fail_res = await client.delete(f"/api/rooms/{room_id}/messages/{msg_id}?peer_id={PEER_A}")
    assert s3_fail_res.status_code == 503
    assert len((await client.get(f"/api/rooms/{room_id}/messages")).json()) == 1
    assert mock_s3_server.keys_for_prefix(f"rooms/{room_id}/") == [f"rooms/{room_id}/{file_id}"]

    # Владелец успешно удаляет сообщение -> 204, удалено из БД и из S3
    ok_res = await client.delete(f"/api/rooms/{room_id}/messages/{msg_id}?peer_id={PEER_A}")
    assert ok_res.status_code == 204
    assert (await client.get(f"/api/rooms/{room_id}/messages")).json() == []
    assert mock_s3_server.keys_for_prefix(f"rooms/{room_id}/") == []
    assert (await client.get(f"/api/rooms/{room_id}/files/{file_id}")).status_code == 404

    # Закрытая комната -> 410
    assert (await client.delete(f"/api/rooms/{room_id}")).status_code == 204
    closed_res = await client.delete(f"/api/rooms/{room_id}/messages/{msg_id}?peer_id={PEER_A}")
    assert closed_res.status_code == 410
