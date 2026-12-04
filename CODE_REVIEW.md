# Code Review — PettyConf

> Живой документ аудита кодовой базы. Пополняется по мере последовательного изучения каждого модуля проекта.
>
> **Статус прохождения модулей:**
> - [x] Модуль 1: Инфраструктура, топология, точки входа и Backend (`docker-compose*`, `nginx/`, `coturn/`, `.github/`, `backend/`) — исправлено и актуализировано (AI-SLOP очищен)
> - [x] Модуль 2: Углублённый разбор Backend & тестов — объединён с пунктом Модуль 1 №7 (отдельного раздела в тексте нет)
> - [x] Модуль 3: `media-server` — SFU-ядро (`workers.js`, `codecs.js`, `rooms.js`, `Room.js`, `Peer.js`, транспорт и produce/consume в `handlers.js`) — исправлено, AI-SLOP очищен
> - [x] Модуль 4: `media-server` & Signaling (`index.js`, `config.js`, `handlers.js`, `SignalingClient.js`, `docs/PROTOCOL.md`) — исправлено, AI-SLOP очищен
> - [x] Модуль 5: `frontend` WebRTC-оркестратор (`useRoom.js`) — исправлено, AI-SLOP очищен
> - [x] Модуль 6: `frontend` Аудиопайплайн (`deepFilterNet.js`, `useAudioActivity.js`) — исправлено, AI-SLOP очищен
> - [x] Модуль 7: `frontend` UI-компоненты и стили (`RoomView.jsx`, `PreJoinScreen.jsx`, `SettingsModal.jsx`, `theme.js`, `main.jsx`, `styles.css`) — исправлено, AI-SLOP очищен, **полный аудит и фикс-раунд завершены**

---

## Итоги аудита и верификации

| Категория | Количество / статус | Детали |
| --- | --- | --- |
| **Устранено** | **32 из 34** номерных пунктов + **24 / 24** `AI-SLOP` | Модуль 1 (#1, #3, #4, #5, #7, #8), Модуль 3 (#1–#8), Модуль 4 (#1–#3), Модуль 5 (#1–#6), Модуль 6 (#1–#5), Модуль 7 (#1–#4) |
| **Пропущено по ТЗ** | **1** пункт | Модуль 1 №2 — авторизация и пагинация `GET/DELETE /api/rooms` отложены до внедрения аутентификации |
| **Частично устранено / зависит от окружения** | **1** пункт (+ оговорка по М3 №5) | Модуль 1 №6 (исправлены `--reload` и `npm ci`; локальный untracked `.env` не под версионным контролем, диапазон `coturn` зависит от правил firewall VPS) и Модуль 3 №5 (`MEDIASOUP_ENABLE_TCP` выключен по умолчанию, т.к. открыты только `40000-40100/udp`) |
| **Не воспроизвелось (фактическая поправка)** | **1** подпункт | Утечка `displayName` в `/stats` (Модуль 1 №8): `roomStats()` в `media-server/src/rooms.js` возвращает только `{ id, peers }`, при этом доступ к `/stats` дополнительно ограничен `LOOPBACK_IPS` |

### Результаты верификации и ограничения среды на текущем хосте

- **Пройденные проверки (актуально на `779a796`, без коммита gitignored-файла `CODE_REVIEW.md`):**
  - `backend`: `.venv/bin/ruff check .` — `All checks passed!` (exit `0`).
  - `media-server`: `npm --prefix media-server run lint` — без ошибок (exit `0`); `npm --prefix media-server test` — `21/21` в `6` наборах на моках SFU/WS (exit `0`); `node media-server/tools/test-media-health.js` — `7/7` сценариев пройдено (exit `0`).
  - `frontend`: `npm --prefix frontend run ci` (`eslint src` + `vite build`, `146` модулей) — без ошибок (exit `0`); `npm --prefix frontend test` — `72/72` в `7` наборах (exit `0`).
  - `docker compose`: `docker compose --env-file .env.example -f docker-compose.yml config -q` и `-f docker-compose.prod.yml config -q` — валидация прошла без ошибок (exit `0`).
  - **Внешний Node HTTP+WS прогон** (временный single-origin стенд поверх собранного `frontend/dist` и настоящего `SignalingClient.js` без изменений репозитория): подтверждены `HEAD /?netprobe=`, `POST /api/rooms`, inline-скрипт темы (`pettyconf:theme` / `vc:theme`) в `dist/index.html`, `Content-Type: application/wasm` для `df_bg-*.wasm` и `application/gzip` для `DeepFilterNet3_onnx.tar-*.gz`, терминальное закрытие `4002` без повторных реконнектов (`1` попытка), а также последовательность ленивого стрима (`join` → `consume` аудио/камеры → `consume` + `resumeConsumer` → `pauseConsumer` → повторный `resumeConsumer` для `screen:video`).
- **Проверки, заблокированные ограничениями текущего хоста:**
  - `backend/.venv/bin/pytest -v` — не запускается (exit `4`: `tests/conftest.py` использует `testcontainers` с `PostgresContainer`, а Docker daemon / `/var/run/docker.sock` отсутствует).
  - `nginx -t` для `nginx/nginx.prod.conf` — бинарник `nginx` не установлен на хосте.
  - Живой runtime `mediasoup-worker` (UDP/ICE/DTLS/SRTP и `WebRtcServer`) — C++-бинарник `media-server/node_modules/mediasoup/worker/out/Release/mediasoup-worker` не собран (`ENOENT`).
  - Живой браузерный E2E через `agent-browser` / Chromium — `agent-browser` и Chromium/Chrome отсутствуют на хосте, попытка временной установки в `/tmp/ab_tool` заблокирована офлайн-песочницей (`npm http fetch GET https://registry.npmjs.org/agent-browser ... EAI_AGAIN` / `--offline` `ENOTCACHED`), а системный `firefox --headless` падает с `CanCreateUserNamespace() clone() failure: ENOSYS`.

---

## Легенда приоритетов
- **CRITICAL** — ломает прод/сборку или создаёт серьёзную уязвимость.
- **HIGH** — существенный баг, гонка состояний, дыра безопасности или риск потери стабильности.
- **MEDIUM** — архитектурный долг, несоответствие dev/prod, слабая валидация или дублирование.
- **LOW / STYLE** — мелкие недочёты, неиспользуемый код, типизация.
- **AI-SLOP** — «нейрослопные» комментарии: многословные пересказы очевидного кода, устаревшие или обрывающиеся комментарии, шаблонные вставки ИИ.

---

## Модуль 1: Инфраструктура, Nginx, Coturn, CI/CD и Backend

### 🔴 CRITICAL

1. **Конфликт переменных окружения TURN (`TURN_STATIC_AUTH_SECRET` vs `TURN_CREDENTIAL`) и неработающая подстановка в `coturn/turnserver.conf` — [УСТРАНЕНО]**
   - **Где:** `.env.example:22`, `.env:17-18`, `docker-compose.yml:50-53,80-85`, `docker-compose.prod.yml:31-36`, `coturn/turnserver.conf:7-9`, `media-server/src/handlers.js:51`.
   - **Проблема:**
     - В `.env.example` секрет называется `TURN_STATIC_AUTH_SECRET`, а в `docker-compose.prod.yml:35` передаётся `--static-auth-secret=${TURN_CREDENTIAL}`. При деплое по `.env.example` у `coturn` будет пустой секрет, тогда как `media-server` подпишет HMAC с `TURN_STATIC_AUTH_SECRET` — авторизация на TURN в проде полностью сломается.
     - В dev-конфиге `coturn/turnserver.conf:9` написано `static-auth-secret=${TURN_STATIC_AUTH_SECRET}`, но `coturn` не раскрывает `${VAR}` внутри `.conf`-файлов, а `docker-compose.yml` даже не передаёт переменные окружения в контейнер `coturn`. В результате в dev `coturn` использует буквальную строку `"${TURN_STATIC_AUTH_SECRET}"` как ключ.
     - `coturn/turnserver.conf` не включает директиву `use-auth-secret` (так же как `docker-compose.prod.yml` не передаёт `--use-auth-secret`). В зависимости от версии `coturn` для работы REST API с эфемерными кредами требуется `use-auth-secret` (а одновременное присутствие `lt-cred-mech` может вызывать предупреждение при старте).
     - В `.github/workflows/deploy.yml:31` файл `coturn/turnserver.conf` копируется на VPS, хотя `docker-compose.prod.yml` его вообще не монтирует (всё задаётся флагами `command`).
   - **Как исправить:** Унифицировать имя переменной везде (оставить `TURN_STATIC_AUTH_SECRET`, убрать устаревшие `TURN_USERNAME`/`TURN_CREDENTIAL`), в проде передавать `--use-auth-secret --static-auth-secret=${TURN_STATIC_AUTH_SECRET}`, а в dev либо передавать те же CLI-флаги через `command` в `docker-compose.yml`, либо генерировать `turnserver.conf` через `envsubst`/entrypoint.
   - **Статус:** Исправлено в `849dbc3` (`docker-compose.yml`, `docker-compose.prod.yml`, `coturn/turnserver.conf`, `.github/workflows/deploy.yml`, `media-server/src/handlers.js`; позже вынесено в `media-server/src/config.js` в `999b70d`). *Оговорка:* локальный untracked-файл `.env` (в `.gitignore`) на текущем хосте по-прежнему содержит устаревшие `TURN_USERNAME` / `TURN_CREDENTIAL`.

### 🟠 HIGH

2. **Отсутствие аутентификации и авторизации на REST API комнат (IDOR / DoS) — [ПРОПУЩЕНО по ТЗ]**
   - **Где:** `backend/app/api/rooms.py:14-44`, `nginx/nginx.prod.conf:42-47`.
   - **Проблема:**
     - `GET /api/rooms` публично отдаёт список всех комнат и их `id`. Любой посторонний пользователь может перечислить активные встречи и зайти в них без приглашения.
     - `DELETE /api/rooms/{room_id}` может вызвать любой анонимный пользователь (даже просто зная ссылку на встречу `/room/<uuid>`), тем самым принудительно закрыв комнату для новых подключений/реконнектов.
     - В `GET /api/rooms` нет пагинации (`limit`/`offset`) — при росте таблицы запрос выгрузит все строки в память.
   - **Как исправить:** Либо убрать/закрыть `GET /api/rooms` и `DELETE /api/rooms/{room_id}` (если управление не требуется анонимным клиентам), либо ввести токен создателя / авторизацию. Для списка обязательно добавить пагинацию.
   - **Статус:** Пропущено намеренно по требованиям задачи (аутентификация и пагинация `GET /api/rooms` / `DELETE /api/rooms/{room_id}` отложены на следующий этап).

3. **Хардкод дефолтных кредов БД и `DEBUG=True` в продакшн-конфигурации `backend` — [УСТРАНЕНО]**
   - **Где:** `backend/app/core/config.py:8-9`, `backend/app/core/database.py:6`, `docker-compose.prod.yml:2-6`, `.env.example`.
   - **Проблема:**
     - В `docker-compose.prod.yml` сервису `backend` передаётся только `env_file: .env`, где нет переменной `DATABASE_URL` (в `docker-compose.yml:6` она собиралась из `POSTGRES_*`, а в прод-файле — нет). В итоге `backend` берёт строку подключения по умолчанию из `config.py:9` с захардкоженным паролем `pettyconf_secret_change_me`. Смена `POSTGRES_PASSWORD` в `.env` без ручного добавления `DATABASE_URL` уронит прод.
     - `debug: bool = True` в `config.py:8` включает `echo=True` в SQLAlchemy — в проде все SQL-запросы будут лететь в stdout, если явно не задать `DEBUG=false` (которого нет в `.env.example`).
   - **Как исправить:** Собирать `DATABASE_URL` в `docker-compose.prod.yml` так же, как в dev, убрать пароли по умолчанию из `config.py` (или требовать `DATABASE_URL` явно) и поставить `debug: bool = False` по умолчанию.
   - **Статус:** Исправлено в `436c671` (`database_url: str` и `debug: bool = False` в `backend/app/core/config.py`, сборка `DATABASE_URL` в `docker-compose.prod.yml`, `DEBUG: "true"` в dev `docker-compose.yml`, дефолт `DEBUG=false` в `.env.example`).

4. **Публичный доступ к Swagger/OpenAPI в продакшене и слишком агрессивное кэширование нехэшированной статики — [УСТРАНЕНО]**
   - **Где:** `nginx/nginx.prod.conf:49-57`.
   - **Проблема:**
     - Блок `location ~ ^/(docs|openapi.json|redoc)` перекочевал из dev-конфига в `nginx.prod.conf`, раскрывая структуру API на проде.
     - `location ~* \.(js|css|svg|woff2?)$` навешивает `Cache-Control: public, max-age=31536000, immutable` даже на нехэшированные файлы из `public/` (`favicon.svg`, `logo.svg`, шрифты и т. д.). Если такие файлы обновятся, клиенты год будут видеть старую версию.
     - В `location /api/` отсутствуют стандартные заголовки `X-Forwarded-For` и `X-Forwarded-Proto`.
   - **Как исправить:** Удалить проксирование `/docs|openapi.json|redoc` из `nginx.prod.conf`; применять `immutable` только к `/assets/` (где Vite добавляет content-hash в имена файлов).
   - **Статус:** Исправлено в `ce925ab` (`nginx/nginx.prod.conf` и `backend/app/main.py`: Swagger/OpenAPI/Redoc отключены при `DEBUG=false`, `immutable` ограничен `location /assets/`, добавлены `X-Real-IP`/`X-Forwarded-For`/`X-Forwarded-Proto`). *Примечание:* живой `nginx -t` на текущем хосте не выполнен (бинарник `nginx` не установлен).

### 🟡 MEDIUM

5. **Мёртвый контейнер и зависимость `redis` — [УСТРАНЕНО]**
   - **Где:** `docker-compose.yml:32-34`, `docker-compose.prod.yml:51-54`, `backend/app/core/config.py:10`.
   - **Проблема:** `redis:7-alpine` запускается и в dev, и в prod, прописан в `Settings.redis_url`, но нигде в коде (`backend/`, `media-server/`) не используется. Это лишнее потребление ресурсов и потенциальный повод для вопроса на защите ВКР («где именно используется Redis?»).
   - **Как исправить:** Либо задействовать Redis (например, для rate limiting / кэширования статуса комнат), либо честно удалить из compose и конфига до появления реальной задачи.
   - **Статус:** Исправлено в `917f47a` — сервис и настройки `redis` удалены по принципу YAGNI из `docker-compose.yml`, `docker-compose.prod.yml`, `backend/app/core/config.py` и `README.md`.

6. **Несоответствие dev-окружения, локального `.env` и CI/CD-сборки — [ЧАСТИЧНО / ОГРАНИЧЕНИЕ СРЕДЫ]**
   - **Где:** `docker-compose.yml:11`, `backend/Dockerfile:15`, `.env:12-13`, `docker-compose.prod.yml:37-38`, `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, `Makefile:41`.
   - **Проблема:**
     - В `docker-compose.yml:11` комментарий обещает `uvicorn --reload`, но `command` не переопределён — `backend` крутится без автоперезапуска.
     - В локальном `.env:12-13` дважды записан `HOST_UID=1000`, а `HOST_GID` пропущен.
     - В `docker-compose.prod.yml:37-38` для `coturn` открыт диапазон только из 41 релей-порта (`49160–49200`), что ограничивает число одновременных TURN-сессий при массовом отказе прямого UDP.
     - В CI и Dockerfile (`media-server/Dockerfile:16`, `frontend/Dockerfile:6`, `ci.yml`) используется `npm install` вместо `npm ci` (риск дрейфа зависимостей при наличии `package-lock.json`). Также в `deploy.yml:27` указан `--ignore-scripts`, а в `ci.yml:38` — нет.
   - **Как исправить:** Добавить `--reload` в dev, исправить локальный `.env`, перевести CI/Dockerfile на `npm ci`.
   - **Статус:** Частично устранено в `a33ec48`: в `docker-compose.yml` включён `uvicorn ... --reload`, а `frontend/Dockerfile`, `media-server/Dockerfile`, `.github/workflows/ci.yml`, `.github/workflows/deploy.yml` и `Makefile` переведены на `npm ci` (из `deploy.yml` убран `--ignore-scripts`; в `Makefile` `ci-check-media` осознанно оставлен `npm ci --ignore-scripts` для линта без компиляции C++ `mediasoup`). *Ограничения среды:* (1) локальный untracked-файл `.env` (в `.gitignore`) на хосте по-прежнему дублирует `HOST_UID=1000` без `HOST_GID` (`.env.example` актуален); (2) prod-диапазон `coturn` `49160–49200` в `docker-compose.prod.yml` и `coturn/turnserver.conf` зависит от правил внешнего firewall VPS (`network_mode: host`) и остаётся конфигурационным параметром деплоя.

7. **Недостатки моделей и тестов Backend — [УСТРАНЕНО]**
   - **Где:** `backend/app/models/room.py:17`, `backend/app/api/rooms.py:16`, `backend/tests/conftest.py:22-45`, `backend/tests/test_rooms.py:7-37`.
   - **Проблема:**
     - В `Room.created_at` указана аннотация `Mapped[object]` вместо `Mapped[datetime]`.
     - В `create_room` `id=str(uuid.uuid4())` передаётся вручную, дублируя `default` на колонке `Room.id`.
     - В `test_rooms.py:7-11` переопределяется локальная фикстура `client`, полностью дублирующая и затеняющая `client` из `conftest.py`.
     - В `conftest.py:45` `await engine.dispose()` вызывается после каждого теста (при глобальном `engine` модуля `database.py`), а тесты проверяют только happy-path (нет проверки валидации `RoomCreate`, `DELETE` на несуществующую комнату, повторного `DELETE`, `GET /api/rooms`).
   - **Статус:** Исправлено в `3a2c23e` (`Mapped[datetime]` в `backend/app/models/room.py`, убран лишний `uuid.uuid4()` в `backend/app/api/rooms.py`, документирован `engine.dispose()` в `backend/tests/conftest.py`, удалена дублирующая фикстура и добавлены edge-кейсы в `backend/tests/test_rooms.py`). *Ограничение среды:* `ruff check .` проходит (`exit 0`), но живой `pytest` через `testcontainers` заблокирован на хосте из-за отсутствия `/var/run/docker.sock` (`exit 4`).

8. **Незащищённый endpoint `/stats` в `media-server` и поведение при ошибке query-параметров — [УСТРАНЕНО]**
   - **Где:** `media-server/src/index.js:16-18,66-78`.
   - **Проблема:**
     - `/stats` открыт на порту 4443 без проверки доступа (внешний `nginx` его не проксирует, но внутри Docker-сети / при прямом доступе к порту утекают id комнат и имена участников — проверим подробнее при разборе `rooms.js`).
     - При отсутствии `roomId` или невалидном `peerId` (`index.js:67-77`) отправляется уведомление `error` и вызывается `socket.close()` без указания кода закрытия и без проверки, успел ли фрейм уйти.
   - **Статус:** Исправлено в `4ec8e51` (`media-server/src/index.js`, проверено в `media-server/tests/index-ws.test.js`): `/stats` ограничен адресами `LOOPBACK_IPS` (`403` для прочих адресов независимо от `X-Forwarded-For`), а при невалидных `roomId`/`peerId` сервер отправляет `{ notification: 'error' }` и закрывает сокет кодом `4002` в колбэке `socket.send`. *Фактическая поправка:* предположение об утечке имён участников не воспроизвелось — `roomStats()` в `media-server/src/rooms.js` всегда возвращал только `{ id, peers: r.peers.size }` без `displayName`.

---

### 🤖 AI-SLOP (Модуль 1 — уже очищено в коде)

| Файл и строки | Что было не так | Что сделано |
| --- | --- | --- |
| `docker-compose.yml` | Болтливые комментарии со стрелками (`# ← вместо CMD из Dockerfile`, `# ← воркер умер → exit → docker поднимет`, `# тот же, что у media`) | Очищено в `b284c98`; оставлено короткое пояснение про анонимный volume `/app/node_modules`. |
| `coturn/turnserver.conf` | Очевидные подписи к директивам и неверный комментарий о `long-term credentials` | Очищено в `b284c98` и `849dbc3`; оставлено краткое описание `use-auth-secret` и TURN REST API. |
| `nginx/nginx.conf:9` | Комментарий противоречил значению `client_max_body_size 10m;` | Удалено в `b284c98`. |
| `media-server/src/config.js` | Дублирующий имя опции комментарий `// пустая комната живёт ещё 15с` | Удалено в `b284c98`. |
| `media-server/src/index.js` | Очевидный комментарий `// битый JSON игнорируем` над `catch { return; }` | Удалено в `b284c98`. |
| `frontend/vite.config.js` | Обрыв предложения с тире на конце строки | Исправлено в `b284c98` на законченное пояснение прокси `/api` и `/ws`. |
| `frontend/src/pages/RoomPage.jsx` | Очевидные пересказы `useState(null)` и возврата на pre-join | Удалено в `b284c98`. |
| `frontend/src/main.jsx` и `frontend/index.html` | Тема применялась только после парсинга JS-бандла (риск FOUC) | Очищено в `b284c98` и решено в `779a796`: инициализация темы вынесена в синхронный inline `<script>` в `frontend/index.html`. |

---

## Модуль 3: `media-server` — SFU-ядро (`workers.js`, `codecs.js`, `rooms.js`, `Room.js`, `Peer.js`, транспорт в `handlers.js`)

### 🟠 HIGH

1. **Перезаход существующего участника (`resume`) ломается в полностью заполненной комнате (`isFull` после `adoptSameIdPeer`) — [УСТРАНЕНО]**
   - **Где:** `media-server/src/handlers.js:90-97`, `media-server/src/Room.js:63-116`.
   - **Проблема:** Сначала вызывается `const resumed = room.adoptSameIdPeer(peer)`, который подменяет пира в `this.peers` (размер `this.peers.size` не уменьшается), переносит на него медиа-сессию и **закрывает старый сокет кодом `4000`**. И только *после* этого выполняется `if (room.isFull())` (`this.peers.size >= this.maxPeers`). Если в комнате было ровно `50/50` участников и один из них переподключается, `room.isFull()` вернёт `true` и выкинет ошибку `Room is full`, уже разрушив старое соединение участника.
   - **Как исправить:** Проверять `if (!resumed && room.isFull())`.
   - **Статус:** Исправлено в `c73d718` (`media-server/src/handlers.js`: `if (!resumed && room.isFull())`, тест в `media-server/tests/handlers.test.js`).

2. **Недоступность `backend` блокирует переподключение (`resume`) уже идущей медиа-сессии — [УСТРАНЕНО]**
   - **Где:** `media-server/src/handlers.js:82-90`.
   - **Проблема:** `await validateRoomForJoin(roomId)` выполняется до проверки существования комнаты в памяти и вызова `adoptSameIdPeer(peer)`. Если FastAPI кратковременно упал или перезагружается во время встречи, новый участник справедливо не войдёт, но и **уже участвующий** пир при смене Wi-Fi → LTE и открытии нового WS-сокета с тем же `peerId` получит `backend_unavailable`, хотя его транспорты живы в RAM `media-server`.
   - **Статус:** Исправлено в `93224a5` и `c73d718` (`media-server/src/rooms.js`, `media-server/src/handlers.js`: `validateRoomForJoin` пропускается, когда `getRoom(roomId)?.peers.has(peer.id)`, тест в `media-server/tests/handlers.test.js`).

3. **Отсутствует проверка совместимости кодеков `router.canConsume()` и валидация параметров перед mediasoup-вызовами — [УСТРАНЕНО]**
   - **Где:** `media-server/src/handlers.js:188-194, 263-281`.
   - **Проблема:**
     - В `consume()` вызывается `transport.consume(...)` без предварительного `peer.room.router.canConsume({ producerId, rtpCapabilities })`. При несовместимости кодеков или битых `rtpCapabilities` mediasoup выбросит необработанное `UnsupportedError` вместо понятного отказа.
     - В `connectWebRtcTransport()` не проверяется наличие `data.dtlsParameters` до передачи в `transport.connect()`.
   - **Статус:** Исправлено в `c73d718` (`media-server/src/handlers.js`: валидация `dtlsParameters` и `fingerprints`, проверка `rtpCapabilities` и `router.canConsume()`, покрыто в `media-server/tests/handlers.test.js`).

### 🟡 MEDIUM

4. **«Отравление» комнаты при сбое `worker.createRouter` и гонка `scheduleClose` — [УСТРАНЕНО]**
   - **Где:** `media-server/src/Room.js:18-29`, `media-server/src/rooms.js:7-22`.
   - **Проблема:**
     - `rooms.set(roomId, room)` делается **до** `await room.init()`. Если `this.worker.createRouter(...)` упадёт с ошибкой, в `Room._routerPromise` навсегда останется отклонённый промис, `room.closed` останется `false`, и комната в `rooms` навсегда «отравится» (все последующие `join` будут падать на `await room.init()`).
     - `room.scheduleClose()` в `rooms.js:15` вызывается после `await room.init()`, тогда как второй параллельный участник может успеть завершить `init()` и вызвать `addPeer()` раньше, чем первый вызовет `scheduleClose()`.
   - **Статус:** Исправлено в `93224a5` (`media-server/src/rooms.js`, `media-server/src/Room.js`: очистка карты `rooms` при ошибке `init()`, сброс `_routerPromise`, проверки `this.closed` и `peers.size > 0` в `scheduleClose()`, покрыто в `media-server/tests/rooms-lifecycle.test.js`).

5. **Устаревший API `listenIps` в `mediasoup ^3.19`, отключённый `ICE-TCP` и отсутствие лимита входящего битрейта — [УСТРАНЕНО]**
   - **Где:** `media-server/src/config.js:51-61`, `media-server/src/handlers.js:152-160`.
   - **Проблема:**
     - В `mediasoup` v3.13+ опция `listenIps` и `announcedIp` устарели (заменены на `listenInfos: [{ protocol: 'udp', ip, announcedAddress }]`), а при пустом `MEDIASOUP_ANNOUNCED_IP` в конфиге передаётся `null` вместо `undefined`.
     - `enableTcp: false` отключает прямой ICE-TCP к медиасерверу (если корпоративный файрвол режет весь UDP, остаётся надежда только на TCP-подключение к TURN, если клиент туда достучится).
     - Задан только `initialAvailableOutgoingBitrate = 1_000_000` на `recv`, но отсутствует `maxIncomingBitrate` / `minimumAvailableOutgoingBitrate` — один участник с тяжёлым видеопотоком может перегружать канал.
   - **Статус:** Исправлено в `999b70d` и `c73d718` (`media-server/src/config.js`, `media-server/src/handlers.js`: переход на `listenInfos`, нормализация пустого `MEDIASOUP_ANNOUNCED_IP` в `undefined`, настройка `maxIncomingBitrate` и `minimumAvailableOutgoingBitrate`). *Примечание по окружению:* `MEDIASOUP_ENABLE_TCP` по умолчанию `false` — при включении `'true'` в проде требуется дополнительно открыть `40000-40100/tcp` в `docker-compose*.yml`, `media-server/Dockerfile` и firewall VPS.

6. **Общий узкий пул UDP-портов для всех воркеров `mediasoup` — [УСТРАНЕНО]**
   - **Где:** `media-server/src/workers.js:13-20`, `media-server/src/config.js:45-46`.
   - **Проблема:** Запускается до 4 C++-воркеров, и каждому передаётся один и тот же диапазон `40000–40100` (101 порт суммарно). По одному UDP-порту расходуется на каждый `WebRtcTransport` (по 2 транспорта `send` + `recv` на участника), что ограничивает суммарную ёмкость всего сервера ~50 участниками.
   - **Статус:** Исправлено в `e48d1e4` и `c73d718` (`media-server/src/workers.js`, `media-server/src/handlers.js`, проверено в `media-server/tests/workers.test.js` и `handlers.test.js`): убраны `rtcMinPort`/`rtcMaxPort`, на каждом воркере создаётся `WebRtcServer` (мультиплексирование по ICE ufrag, до 4 портов суммарно). *Ограничение среды:* живой запуск C++ `mediasoup-worker` с `WebRtcServer` на текущем хосте не проверен (`worker/out/Release/mediasoup-worker` не собран).

7. **H.264 без fallback-профиля Baseline и спам в логах `score` — [УСТРАНЕНО]**
   - **Где:** `media-server/src/codecs.js:23-32`, `media-server/src/handlers.js:247-249, 289-293`.
   - **Проблема:**
     - В `codecs.js` объявлен только H.264 Main Profile (`4d0032`), без Constrained Baseline (`42e01f`), который поддерживается практически всеми аппаратными/браузерными кодерами.
     - События `producer.on('score')` и `consumer.on('score')` логируются через `console.log` в продакшене каждые несколько секунд — в комнате на 20 человек это сотни записей в минуту.
   - **Статус:** Исправлено в `e48d1e4` и `c73d718` (`media-server/src/codecs.js` — добавлен H.264 Constrained Baseline `42e01f`; `media-server/src/handlers.js` — удалён спам `score` в `console.log`; проверено в `config-codecs.test.js` и `handlers.test.js`).

8. **Лишнее уведомление `peerResumed` при быстром переподключении — [УСТРАНЕНО]**
   - **Где:** `media-server/src/Room.js:100-102`.
   - **Проблема:** `adoptSameIdPeer` рассылает `peerResumed` всем остальным участникам даже тогда, когда `peerDetached` им ещё не отправлялся (обрыв был короче `peerDetachNotifyMs = 5000` мс).
   - **Статус:** Исправлено в `93224a5` и `c73d718` (`media-server/src/Peer.js`, `Room.js`, `handlers.js`, проверено в `rooms-lifecycle.test.js` и `handlers.test.js`): добавлен флаг `detachNotified`, `peerResumed` и `peerInfo.detached` отражают реальную отправку `peerDetached`.

### 🤖 AI-SLOP (Модуль 3 — уже очищено в коде)

| Файл и строки | Что было не так | Что сделано |
| --- | --- | --- |
| `media-server/src/workers.js:12` | Упоминание «для фазы 1» — утечка формулировки из плана генерации ИИ | Заменено на объяснение экономии памяти и портов. |
| `media-server/src/rooms.js:4,28` | Пересказ имён `const rooms` и `checkAllRoomsMediaHealth` | Удалено. |
| `media-server/src/Peer.js:4-29` | Пересказ полей `room`/`displayName` и дублирование многословных эссе из `Room.js` | Сокращено до лаконичных 1-строчных пояснений неочевидного. |
| `media-server/src/Room.js:14,47,56-62,118-125,146-166` | Огромные копипаст-эссе, дословно повторяющие `docs/PROTOCOL.md` и пересказывающие `findProducer` | Заменено на короткие комментарии «почему», удалён очевидный пересказ. |

---

## Модуль 4: Signaling и машина состояний переподключения (`SignalingClient.js`, `index.js`, `config.js`, `handlers.js`)

### 🟠 HIGH

1. **Гонка при `forceReconnect()` и стартапе в офлайне в `SignalingClient.js` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/signaling/SignalingClient.js:56, 109-116, 185-209, 312-317`.
   - **Проблема:**
     - При вызове `forceReconnect()` (смена сети, line `312`) со статусом `'open'` запускается `_connect()` → `_teardown()` (line `118`), где `this.ws = null` ставится **до** `ws.close(4001)` (line `204`). Поэтому `ws.onclose` старого сокета игнорируется, статус в `_connect()` в `'connecting'` **не переводится** и остаётся `'open'`, пока новый сокет не откроется или не упадёт. UI при этом врёт, что связь открыта.
     - Из-за раннего `this.ws = null` в `_teardown()` (line `204`), если старая вкладка запустила реконнект в ту же миллисекунду, когда сервер прислал ей close-фрейм `4000 ("replaced")`, обработчик `ws.onclose` сработает по ветке `if (ws !== this.ws) return` (line `175`) и **проигнорирует `4000`**, продолжая воевать за сессию.
     - Если при первом создании `SignalingClient` браузер уже в офлайне (`isOffline() === true`), `_connect()` делает ранний `return` (line `115`), оставляя `this.ready = Promise.resolve()` (line `56`) и `this.ws = null`. Внешний `await client.request(...)` сразу проходит `await this.ready` и падает с `'Соединение не открыто'`, вместо ожидания подключения.
   - **Статус:** Исправлено в `05d7737` (`frontend/src/signaling/SignalingClient.js`, проверено в `frontend/tests/SignalingClient.test.js`): `_connect()` сразу переводит статус в `connecting`/`reconnecting`, `_ignoredCloseSockets` отслеживает закрытые нами сокеты без потери серверного `4000`, `this.ready` при офлайне остаётся в ожидании до открытия сокета.

2. **Бесконечные ретраи при фатальной ошибке handshake (`roomId` / `peerId`) — [УСТРАНЕНО]**
   - **Где:** `media-server/src/index.js:61-73`, `frontend/src/signaling/SignalingClient.js:181-192`.
   - **Проблема:** При отсутствии `roomId` или невалидном `peerId` сервер отправляет `{ notification: 'error' }` и закрывает сокет пустым `socket.close()` (браузер видит `1005`). `SignalingClient` останавливает ретраи только при `closedByUs` или коде `4000`, поэтому будет бесконечно (раз в 1–10с) долбиться на неверный URL. Серверу стоит закрывать соединение явным терминальным кодом (например, `4002` / `1008`).
   - **Статус:** Исправлено в `4ec8e51` (`media-server/src/index.js`, `docs/PROTOCOL.md`), `05d7737` (`SignalingClient.js`) и `47a7a67` (`frontend/src/room/useRoom.js`): сервер закрывает соединение с кодом `4002` после доставки `error`, клиент переходит в терминальное состояние `'closed'` и переводит UI комнаты в `phase = 'error'` с текстом ошибки сервера.

### 🟡 MEDIUM

3. **Разрыв логики `_checkSilence` для состояния `CLOSING` и неконсистентная конфигурация — [УСТРАНЕНО]**
   - **Где:** `frontend/src/signaling/SignalingClient.js:212-231`, `media-server/src/handlers.js:46-55`, `media-server/src/index.js:37-43`.
   - **Проблема:**
     - В `_checkSilence` при `silentFor >= pingSilenceMs` проверяется `status === 'open'` или `ws.readyState === WebSocket.CONNECTING` (line `227`). Если сокет застрял в `WebSocket.CLOSING` (бывает при зависшем TLS/TCP teardown), `_checkSilence` ничего не сделает до срабатывания ОС.
     - В `handlers.js:48-51` переменные `STUN_URL`, `TURN_URL`, `TURN_STATIC_AUTH_SECRET` читаются из `process.env` напрямую, минуя `config.js`.
     - В `index.js:39-43` `JSON.stringify({ notification: 'ping', data: {} })` вычисляется заново на каждого клиента каждые 5 секунд вместо переиспользования одной строки; вдобавок пинги уходят и в неприсоединившиеся сокеты.
     - HTTP-проба в `SignalingClient.js:246` бьёт в `HEAD /?netprobe=...` (потому что `nginx` не проксирует наружу `/health`), что при наличии кэширующего прокси/Service Worker может вести себя не так чисто, как выделенный API-путь.
   - **Статус:** Исправлено в `05d7737` (`_checkSilence` обрабатывает `WebSocket.CLOSING`), `999b70d` + `c73d718` (`config.ice` в `config.js`/`handlers.js`) и `4ec8e51` (`PING_PAYLOAD` кэшируется в `media-server/src/index.js`). *Осознанные решения:* отправка `ping` всем открытым сокетам в `wss.clients` сохранена намеренно (чтобы watchdog на клиенте не срабатывал при долгом `join`), а проба `HEAD /?netprobe=` (`cache: 'no-store'`) оставлена без изменений, т. к. `nginx` не проксирует `/health` наружу и Service Worker в проекте отсутствует.

### 🤖 AI-SLOP (Модуль 4 — уже очищено в коде)

| Файл | Что было не так | Что сделано |
| --- | --- | --- |
| `media-server/src/index.js` | Устаревший комментарий `terminate -> removePeer` (фактически вызывается `onPeerSocketClose`), пересказ `catch { return; }`, повторение эссе из `Room.js` | Сокращено до точных 1-строчных комментариев «почему». |
| `media-server/src/config.js` | Врущий комментарий про `15с`, многословные копипасты из `PROTOCOL.md` («переассоциация радиомодуля…») | Ужато в лаконичные описания параметров. |
| `media-server/src/handlers.js` | Пошаговая нумерация ИИ (`// 1)`, `// 5) входим`, `// 6)`), затяжные эссе перед `join`/`leave`/`restartIce`, куцый `// переподключение` | Удалена «вода», коротко зафиксировано «почему». |
| `frontend/src/signaling/SignalingClient.js` | 28-строчный пересказ `PROTOCOL.md` в шапке, очевидные подписи к полям и `catch`, дублирование объяснений | Оставлен компактный заголовок + только реальные инженерные причины (`4000`/`4001`, `effectiveType` без `type`, `HEAD` probe, таймаут `request`). |

---

## Модуль 5: Клиентский WebRTC-оркестратор (`frontend/src/room/useRoom.js`)

### 🔴 CRITICAL

1. **`iceServers` (STUN и TURN `coturn`) передаются вторым аргументом и полностью игнорируются `mediasoup-client` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/room/useRoom.js:499-502` (`createRecvTransport`) и `789-792` (`createSendTransport`).
   - **Проблема:** Оба метода `Device` принимают **один** объект `TransportOptions` (`{ id, iceParameters, iceCandidates, dtlsParameters, iceServers, ... }`, проверено в `node_modules/mediasoup-client/lib/Device.d.ts:125,132`). В `useRoom.js` сделано:
     ```js
     refs.device.createSendTransport(
       await refs.signaling.request('createWebRtcTransport', { direction: 'send' }),
       { iceServers: refs.iceServers },
     )
     ```
     Второй аргумент `{ iceServers: refs.iceServers }` просто отбрасывается JavaScript! В результате браузерный `RTCPeerConnection` вообще никогда не получает адреса STUN и `coturn` TURN — за любым строгим NAT/файрволом медиа работать не будет.
   - **Как исправить:** Объединить в один объект: `{ ...(await ...), iceServers: refs.iceServers }`.
   - **Статус:** Исправлено в `1f3393f` (`frontend/src/room/useRoom.js`: `iceServers` передаётся внутри первого объекта `TransportOptions` для `createRecvTransport` и `createSendTransport`, проверено в `frontend/tests/useRoom.test.js`).

### 🟠 HIGH

2. **Остановка демонстрации экрана (`stopScreenShare`) оставляет «зомби-продюсера» на сервере — [УСТРАНЕНО]**
   - **Где:** `frontend/src/room/useRoom.js:396-411`, `media-server/src/handlers.js:349-360`.
   - **Проблема:** На сервере нет метода `closeProducer`. Поэтому `stopScreenShare()` посылает `pauseProducer`, а локальный `producer.close()` вызывает только на клиенте. На сервере в `peer.producers` остаётся живой `paused` producer с `source: 'screen'`: каждый новый участник после остановки скриншаринга всё равно получает его в `joined.peers` и создаёт лишний `Consumer`.
   - **Как исправить:** Добавить на `media-server` метод `closeProducer` (с удалением из `peer.producers`, `producer.close()` и рассылкой `producerClosed`), либо в `useRoom.js` вызывать его вместо `pauseProducer`.
   - **Статус:** Исправлено в `c73d718` (метод `closeProducer` в `media-server/src/handlers.js` и `docs/PROTOCOL.md`) и `1f3393f` (`stopScreenShare` в `frontend/src/room/useRoom.js`, включая отложенную отправку при офлайне).

3. **Полный re-join теряет демонстрацию экрана, оставляя `screenEnabled === true` в UI — [УСТРАНЕНО]**
   - **Где:** `frontend/src/room/useRoom.js:781-787, 813-848`.
   - **Проблема:** При полной пересборке (`joinAndPublish`) вызывается `refs.producers.clear()`, а заново публикуются только `audioTrack` и `videoTrack`. Состояние React `screenEnabled` и `localScreenTrack` при этом не сбрасывается (и экран не перепубликуется) — кнопка в интерфейсе показывает, что показ идёт, а собеседники его не видят.
   - **Статус:** Исправлено в `1f3393f` (`frontend/src/room/useRoom.js`: при полном re-join старый `screenProducer` закрывается и сбрасываются `screenEnabled` и `localScreenTrack`).

4. **Поломка микрофона/камеры после `trackended` (отключение устройства) — [УСТРАНЕНО]**
   - **Где:** `frontend/src/room/useRoom.js:177-196, 287-333, 353-387`.
   - **Проблема:** Когда срабатывает `producer.on('trackended')` (выдернули гарнитуру/камеру), старый `Producer` **не закрывается и не удаляется** из `refs.producers`. Когда пользователь затем жмёт кнопку микрофона (`toggleAudio`), ветка `if (!producer)` не срабатывает, и код пытается вызвать `producer.resume()` на уже мёртвом треке.
   - **Статус:** Исправлено в `1f3393f` и `47a7a67` (`frontend/src/room/useRoom.js`: обработчик `trackended` вызывает `cleanupAudioState` / `cleanupVideoState`, удаляя мёртвый продюсер, отправляя `closeProducer` и сбрасывая состояние; также обрабатывается `ended` на `rawAudioTrack` при DeepFilterNet).

5. **Инвертированная логика `pagehide` сносит сессию при F5 в браузерах без Navigation API — [УСТРАНЕНО]**
   - **Где:** `frontend/src/room/useRoom.js:926-938`.
   - **Проблема:** В удалённом комментарии утверждалось, что без `window.navigation` закрытие считается перезагрузкой («вернёмся»). На самом деле `pageReloading` остаётся `false`, поэтому в Firefox и Safari при обычном F5 `if (event.persisted || pageReloading) return` пропускается и вызывается `refs.signaling?.close()` (`leave` + `1000`) — сервер мгновенно выкидывает участника вместо сохранения сессии на 30 с.
   - **Статус:** Исправлено в `1f3393f` (`frontend/src/room/useRoom.js`: `onPageHide` закрывает сокет только при активном отслеживании навигации `!navTrackingActive` -> `return`, сохраняя 30с grace-период при F5 в Firefox/Safari).

### 🟡 MEDIUM

6. **Побочные гонки состояний и настроек в `useRoom.js` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/room/useRoom.js:109, 134-139, 195, 294, 520-550, 728-733, 833-858, 941-959`.
   - **Проблемы:**
     - `selectedDevicesRef.current = selectedDevices` (строка `109`) — мутация `ref.current` прямо в теле рендера (антипаттерн в React 19 Concurrent Mode).
     - `toggleDeepFilter()` (`134-139`) переключает нейросетевой фильтр на лету, но не снимает браузерный `noiseSuppression` с уже захваченного трека (двойное шумоподавление портит звук).
     - При входе с выключенным микрофоном (`853-863`) шлётся `pauseProducer` на сервер, но не вызывается локальный `producer.pause()`.
     - `withTimeout(sendTransport.produce(...))` (`833-848`): если таймаут 15 с сработал, а `produce()` всё-таки завершился позже, `.then((p) => watchProducer(...))` повесит бесхозный продюсер.
     - `consumeProducer()` (`520-550`) не проверяет `disposed` после `await`, а `reconcilePeers()` (`728-733`) повторно шлёт `resumeConsumer` для всех уже активных консюмеров при каждом ресинхронизировании.
     - В `watchProducer` (`195-196`) заглушено правило `eslint` (`react-hooks/exhaustive-deps`) ради вызова `stopScreenShare` из начального замыкания.
     - При `StrictMode` (двойной mount/unmount в dev), если до размонтирования меняли микрофон через `changeAudioDevice`, `refs.extraLocalTracks` остановит новый `rawAudioTrack`, и второй запуск эффекта получит уже мёртвый трек.
   - **Статус:** Все 7 подпунктов (плюс перенос мутации `sessionRef.current` в `useEffect` в `frontend/src/pages/RoomPage.jsx`) исправлены в `1f3393f` и `47a7a67`, покрыты тестами в `frontend/tests/useRoom.test.js` (`089197d`, `47a7a67`).

### 🤖 AI-SLOP (Модуль 5 — уже очищено в коде)

| Файл | Что было не так | Что сделано |
| --- | --- | --- |
| `frontend/src/room/useRoom.js` | Нумерованные шаги генерации (`// 1) вход` .. `// 6) потоки`), многословные повторы `PROTOCOL.md`, очевидные подписи в `catch {}`, **врущий комментарий** о Navigation API (`987`) | Сокращено до лаконичных комментариев «почему», убраны дубликаты и ошибочный комментарий. |

---

## Модуль 6: Браузерный аудиопайплайн (`deepFilterNet.js`, `useAudioActivity.js`)

### 🟠 HIGH

1. **Ползунок уровня шумоподавления (`setLevel`) не меняет уровень в WASM-ворклете из-за порядка `...options` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/audio/deepFilterNet.js:180-200`, `frontend/src/room/useRoom.js:126-129`.
   - **Проблема:** `useRoom.js` передаёт в `createDeepFilterPipeline(rawTrack, options)` начальный объект `{ enabled, speechAttenuationDb }`. Внутри `setLevel(newDb)` при пересоздании воркета вызывается:
     ```js
     await createDeepFilterNetAudioWorklet(audioContext, {
       speechAttenuationDb: db,
       pauseAttenuationDb: Math.min(db + 20, 60),
       ...
       ...options,
     })
     ```
     Поскольку `...options` стоит **после** `speechAttenuationDb: db`, исходное значение `options.speechAttenuationDb` перезаписывает новое `db`! UI и `localStorage` сохраняют новый уровень, но воркер пересоздаётся со старым порогом.
   - **Статус:** Исправлено в `c439306` (`frontend/src/audio/deepFilterNet.js`: `...options` перенесён перед `speechAttenuationDb`/`pauseAttenuationDb`, покрыто в `frontend/tests/deepFilterNet.test.js`).

2. **Гонка и утечка аудио-нод при быстром вызове `setLevel` или `cleanup()` во время `await` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/audio/deepFilterNet.js:180-214`.
   - **Проблема:**
     - `setLevel` асинхронный (`await createDeepFilterNetAudioWorklet`). Если пользователь двигает ползунок и срабатывают два вызова подряд, оба запоминают один и тот же `oldHandle`, но подключают к `wetGain` сразу две новые ноды — первая нода навсегда утекает в графе (двойной звук + лишняя нагрузка WASM), и `cleanup()` её уже не закроет.
     - Проверка `audioContext.state === 'closed'` делается **до** `await`, а не после: если `cleanup()` вызвали в момент ожидания воркета, `sourceNode.connect(...)` упадёт с `null`, а `newHandle` не освободится (`dispose()`).
   - **Статус:** Исправлено в `c439306` (`frontend/src/audio/deepFilterNet.js`: введён счётчик поколения `levelSeq` и проверка `disposed || seq !== levelSeq` после `await` с `dispose()` устаревшей/отменённой ноды).

### 🟡 MEDIUM

3. **Невозможность сохранить `0` дБ в `getSavedAttenuationDb` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/audio/deepFilterNet.js:35-43`.
   - **Проблема:** Проверка `num && !isNaN(num)` считает `0` ложным (falsy) и молча подставляет `DEFAULT_ATTENUATION_DB` (`25`). Правильно проверять `val !== null && val !== '' && !Number.isNaN(num)`.
   - **Статус:** Исправлено в `c439306` (`frontend/src/audio/deepFilterNet.js`: явная проверка `val === null || val === ''` и `Number.isFinite(num)`, покрыто в `frontend/tests/deepFilterNet.test.js`).

4. **Неполная очистка при `rawTrack.ended` и ложные ожидания от событий `mute`/`unmute` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/audio/deepFilterNet.js:164-173`.
   - **Проблема:**
     - При завершении `rawTrack` (`rawEnded`) останавливается `processedTrack`, но `audioContext` и WASM-ворклет не освобождаются до вызова `cleanup()`.
     - Слушатели `rawTrack.addEventListener('mute' | 'unmute', syncEnabled)` (с удалённым комментарием `Синхронизация mute/unmute`) на деле не реагируют на JS-переключение `rawTrack.enabled = false` (так как события `mute`/`unmute` в WebRTC браузер шлёт только при аппаратном/сетевом заглушении трека).
   - **Статус:** Исправлено в `c439306` (`frontend/src/audio/deepFilterNet.js`: `rawEnded` вызывает `cleanup()`, удалены вводящие в заблуждение слушатели `mute`/`unmute`).

5. **`sharedAudioContext` в `useAudioActivity.js` без восстановления по жесту и анализ всего спектра — [УСТРАНЕНО]**
   - **Где:** `frontend/src/room/useAudioActivity.js:5-19, 68-74`.
   - **Проблема:**
     - Если страница комнаты открыта по прямой ссылке без жеста пользователя и `AudioContext` оказался `suspended`, в отличие от `deepFilterNet.js`, в `useAudioActivity.js` нет слушателя `click`/`keydown` для `resume()`, поэтому индикатор речи может не работать до нового запуска эффекта.
     - `getByteFrequencyData` усредняет **все** 64 бина от 0 до половины частоты дискретизации (~24 кГц), хотя человеческая речь сосредоточена в нижней части спектра — широкополосный шум влияет на индикатор сильнее, чем нужно.
   - **Статус:** Исправлено в `c439306` (`frontend/src/room/useAudioActivity.js`, покрыто в `frontend/tests/useAudioActivity.test.js`): добавлен однократный слушатель `click`/`keydown` для `resume()` при `suspended` и усреднение ограничено речевым диапазоном ~300–3750 Гц.

### 🤖 AI-SLOP (Модуль 6 — уже очищено в коде)

| Файл | Что было не так | Что сделано |
| --- | --- | --- |
| `frontend/src/audio/deepFilterNet.js` | Неточный JSDoc (`ready` нет при раннем return), пересказы `createDeepFilterNetAudioWorklet` и `syncEnabled` | Поправлен JSDoc (`ready?`), удалены очевидные подписи. |
| `frontend/src/room/useAudioActivity.js` | Типичное ИИ-оправдание константы `// Проверяем каждые 90 мс — плавно и не грузит процессор`, `// no-op` в `catch` | Удалено лишнее пояснение к `setInterval`, `// no-op` заменён на фактический смысл. |

---

## Модуль 7: UI-компоненты и стили (`RoomView.jsx`, `PreJoinScreen.jsx`, `SettingsModal.jsx`, `theme.js`, `main.jsx`, `styles.css`)

### 🟠 HIGH

1. **Кнопка «Смотреть стрим» (`watchedStreams`) не экономит сетевой трафик — поток экрана качается заранее — [УСТРАНЕНО]**
   - **Где:** `frontend/src/components/RoomView.jsx:310-393, 749-782`, `frontend/src/room/useRoom.js:675-676, 900-905`.
   - **Проблема:** Пользователь видит плейсхолдер «Смотреть стрим» с ощущением, что видеопоток экрана не загружается до клика. На деле `useRoom.js` вызывает `requestConsume()` сразу при получении `newProducer` и снимает паузу (`resumeConsumer`), так что весь видеопоток экрана всё время качается по сети с SFU; `watchedStreams` лишь скрывает `<video>` в DOM.
   - **Как исправить:** Либо делать `consume` (или `resumeConsumer` / `pauseConsumer`) лениво по нажатию «Смотреть стрим», либо явно учитывать это в презентации/интерфейсе.
   - **Статус:** Исправлено в `c73d718` (`pauseConsumer` на `media-server` и в `docs/PROTOCOL.md`), `47a7a67` (ленивое потребление `screen:video` в `useRoom.js`, тесты в `frontend/tests/useRoom.test.js`) и `779a796` (`RoomView.jsx`, `frontend/tests/uiComponents.test.js`): `screen:video` не потребляется и не снимается с паузы до клика «Смотреть стрим» (`watchScreen`), а при остановке просмотра (`unwatchScreen`) консюмер ставится на паузу локально и на сервере.

2. **Отдельный `AudioContext` на каждого «усиленного» участника в `AudioSink` и немой fallback при блокировке autoplay — [УСТРАНЕНО]**
   - **Где:** `frontend/src/components/RoomView.jsx:187-257`.
   - **Проблема:**
     - Когда ползунок громкости собеседника сдвигают >100%, `AudioSink` создаёт отдельный `new AudioContext()` конкретно под этого участника (`line 233`). Браузеры имеют жёсткий лимит на число одновременных `AudioContext` на вкладку; при снижении громкости обратно `<= 100%` контекст уже не закрывается до закрытия трека (`line 223`).
     - Если браузер заблокировал `el.play()` (строки `197-200`), fallback ставит `el.muted = true` без уведомления пользователя и без последующего unmute по клику.
   - **Статус:** Исправлено в `f33683a` (`frontend/src/audio/audioSink.js`, `frontend/tests/audioSink.test.js`) и `779a796` (`RoomView.jsx`): вынесен общий `AudioContext` с подсчётом ссылок (`releaseAudioContext` при снижении `volume <= 100`) и добавлен баннер/обработчик разблокировки autoplay (`unlockAutoplayAudio`).

3. **Блокировка кнопок mute/камеры во время `reconnecting` и падение `PreJoinScreen` без `localStorage` — [УСТРАНЕНО]**
   - **Где:** `frontend/src/components/RoomView.jsx:941-967`, `frontend/src/components/PreJoinScreen.jsx:28-30, 138-139`.
   - **Проблема:**
     - В `RoomView.jsx` кнопки микрофона/камеры/экрана имеют `disabled={!joined}`. Если у участника оборвался сокет (`phase === 'reconnecting'`), он не сможет даже локально выключить свой микрофон или камеру, пока не восстановится соединение.
     - В `PreJoinScreen.jsx:28-30, 138-139` вызовы `localStorage.getItem`/`setItem` не обёрнуты в `try/catch` (в отличие от `theme.js`, `deepFilterNet.js` и `useRoom.js`) — при заблокированном storage компонент упадёт с `SecurityError`.
   - **Статус:** Исправлено в `779a796` (`RoomView.jsx`, `PreJoinScreen.jsx`, `frontend/tests/uiComponents.test.js`): кнопки микрофона и камеры (а также остановка активного скриншаринга) доступны при `reconnecting`, обращения к `localStorage` в `PreJoinScreen` обёрнуты в `try/catch`.

### 🟡 MEDIUM

4. **Мёртвый UI под `screen:audio` и мелкие недочёты модалки настроек / темы / фокуса — [УСТРАНЕНО]**
   - **Где:** `frontend/src/components/RoomView.jsx:914-927`, `frontend/src/components/SettingsModal.jsx:115-122, 151-192, 226`, `frontend/src/components/PreJoinScreen.jsx:22, 39`, `frontend/src/main.jsx:9-10`, `frontend/src/theme.js:37-45`.
   - **Проблемы:**
     - `RoomView.jsx:911-925` рендерит `<AudioSink track={p.tracks['screen:audio']} />`, хотя `useRoom.js:425` захватывает экран с `audio: false` — звук трансляции экрана нигде не публикуется.
     - В `SettingsModal.jsx` нет focus trap при `aria-modal="true"`, `(attenuationDb || 25)` не учитывает `0`, а `<select value={selectedMicId || ''}>` при отключённом сохранённом устройстве визуально показывает первый пункт при старом `selectedMicId`.
     - `PreJoinScreen.jsx:22, 39` мутируют `ref.current` в теле рендера (антипаттерн React 19).
     - `main.jsx:10` применяет тему после загрузки JS-модуля (риск FOUC до парсинга бандла; для идеального результата скрипт кладут inline в `index.html`), а `theme.js:44` + `useEffect` вызывают `applyTheme` дважды. Вдобавок `PreJoinScreen` продолжает писать устаревший ключ `vc:displayName`, тогда как `theme.js` и `useRoom.js` только читают старые `vc:*` ключи.
   - **Статус:** Все 4 подпункта исправлены в `779a796` (`RoomView.jsx`, `SettingsModal.jsx`, `PreJoinScreen.jsx`, `frontend/index.html`, `main.jsx`, `theme.js`, тесты в `frontend/tests/theme.test.js` и `uiComponents.test.js`): удалён `<AudioSink>` для `screen:audio`, добавлен focus trap в `SettingsModal`, использовано `(attenuationDb ?? 25)` и опция «Устройство отключено», мутации `ref.current` вынесены в `useEffect`/`useCallback`, тема перенесена в inline-скрипт `index.html` без двойного вызова, а `PreJoinScreen` пишет `pettyconf:displayName` с fallback-чтением `vc:displayName`.

### 🤖 AI-SLOP (Модуль 7 — уже очищено в коде)

| Файл | Что было не так | Что сделано |
| --- | --- | --- |
| `frontend/src/main.jsx` | Неточный комментарий о защите от FOUC до монтирования | Заменено на точное описание применения темы до первого рендера React. |
| `frontend/src/theme.js` | Английский `// localStorage unavailable` и очевидный `// system -> light -> dark -> system` | Заменено на русское пояснение, очевидная цепочка удалена. |
| `frontend/src/components/SettingsModal.jsx` | Очевидные комментарии над эффектами и JSX-секциями (`{/* Секция: Устройства ввода */}`) | Удалено. |
| `frontend/src/components/RoomView.jsx` | Повторяющие JSX-метки (`{/* Шапка звонка */}`, `{/* Фиксированная нижняя панель управления */}`, `/* ignore */`) | Удалено, `/* ignore */` заменено по смыслу; комментарий к `AudioSink` сжат до «почему». |
| `frontend/src/styles.css` | Стилистические ИИ-украшательства в заголовках секций (`(КАК В DISCORD)`, `Спокойный нейтральный аватар`, и т. п.) | Приведено к спокойным нейтральным названиям секций. |
