# Gonka test 2.10 / 2.11

Скрипты запускают только запросы из сценариев 2.10 и 2.11 из `services/room-service/testplan.md`.

Комнату скрипты **не создают**. Тестовых участников создают сами через `POST /rooms/join` по `invite_code` и после прогона делают им `leave`.

## Настройка

Заполни `integration-tests/gonka-test/config.json`:

```json
{
  "room_service_url": "http://localhost:8000",
  "invite_code": "INVITE_CODE_СУЩЕСТВУЮЩЕЙ_КОМНАТЫ",
  "host_token": "ТОКЕН_ВЕДУЩЕГО_ЭТОЙ_КОМНАТЫ"
}
```

- `room_service_url` — адрес room-service.
- `invite_code` — код приглашения комнаты; по нему скрипт создаёт временных участников. `room_id` скрипт берёт из ответа `join`, отдельно его писать не нужно.
- `host_token` — нужен **только для 2.11**: `set_settings` разрешён только текущему ведущему. Команда `join` всегда создаёт ordinary участника (`member`), поэтому «своего» host через `join` сделать нельзя. Для 2.10 это поле можно оставить пустым.

Оба теста требуют, чтобы комната была в режиме `all` до запуска (как в testplan).

## Запуск

Из корня репозитория:

```powershell
python integration-tests/gonka-test/run_2_10.py
python integration-tests/gonka-test/run_2_11.py
```

Адрес можно переопределить переменной окружения:

```powershell
$env:ROOM_SERVICE_URL="http://192.168.0.11:8000"
python integration-tests/gonka-test/run_2_10.py
python integration-tests/gonka-test/run_2_11.py
```

## Что делает 2.10

- Создаёт 2 новых участника (Bob, Carol) по `invite_code`.
- Проверяет, что комната в режиме `all`.
- Читает состояние комнаты (`state_version` до теста).
- Одновременно отправляет два `add_video` от Bob и Carol с разными URL (`BOB-<id>` от Bob и `CAROL-<id>` от Carol) и разными `command_id` (общий `asyncio.Event` + `asyncio.gather`; первый ответ не ждётся). В интерфейсе они отображаются как `Rutube BOB-...` и `Rutube CAROL-...`.
- Печатает оба ответа и итоговый state.
- После теста делает `leave` для Bob и Carol.

Ожидаемо: обе команды приняты, версия выросла на 2, в очереди оба видео по одному разу.

## Что делает 2.11

- Создаёт 1 нового участника (member) по `invite_code`.
- Проверяет, что комната в режиме `all` (иначе делает `leave` созданному участнику и завершается).
- Одновременно отправляет:
  - от реального host (`host_token` из конфига): `set_settings {"mode":"host_only"}`
  - от созданного member: `add_video` (`CHARLIE-<id>`, в интерфейсе — `Rutube CHARLIE-...`)
- У команд разные `command_id`, первый ответ не ждётся.
- Печатает оба ответа и итоговый state.
- После теста делает `leave` только созданному member; реального host не трогает.

Оба порядка валидны:
- `add_video` обработан первым: видео добавлено, версия +2.
- `set_settings` обработан первым: `403 host_only_mode`, версия +1, итоговый режим `host_only`.

## Как смотреть журнал room-service

Все строки логируются без токенов. Теперь видны не только выполненные команды, но и приход команды, отказ, вход/выход участника:

```text
INFO:room_service.api:create room_id=... participant_id=... role=host
INFO:room_service.api:join room_id=... participant_id=... role=member
INFO:room_service.api:command_request room_id=... command_id=... type=... participant_id=...
INFO:room_service.commands:command room_id=... command_id=... type=... participant_id=... duplicate=false state_version=...
INFO:room_service.api:command_rejected room_id=... command_id=... type=... participant_id=... code=host_only_command
INFO:room_service.api:leave room_id=... participant_id=...
```

`command_request` печатается для каждой попытки, `command` — только для принятой команды, `command_rejected` — для отклонённой (например, `403 host_only_mode` в 2.11).

Docker compose (из `services/room-service`):

```powershell
cd services/room-service
docker compose logs --follow --tail 0 --timestamps room-service
```

Команда показывает только новые строки с момента запуска, без истории. Оставь её открытой в отдельном терминале, затем запусти тест или сделай действие в интерфейсе. Временные метки с суффиксом `Z` указаны в UTC, а не в местном часовом поясе.

Только нужные строки:

```powershell
docker compose logs -f room-service | findstr /C:"command_request" /C:"command " /C:"command_rejected" /C:"join " /C:"leave "
```

Если знаешь имя контейнера:

```powershell
docker ps
docker logs -f <имя_контейнера> | findstr /C:"command_request" /C:"command " /C:"command_rejected" /C:"join " /C:"leave "
```

Смотри `command_id` из вывода скрипта (`2.10-...` / `2.11-...`), порядок строк = реальный порядок обработки на сервере, `duplicate=false`, `state_version` до/после.
